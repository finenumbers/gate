import { displayPeerEndpoint } from "@/lib/utils";
import {
  cacheIsFresh,
  classifyParsedGeo,
  GEOIP_ENRICH_DEADLINE_MS,
  GEOIP_LOOKUP_CONCURRENCY,
  GEOIP_LOOKUP_TIMEOUT_MS,
  GEOIP_MAX_API_PER_TICK,
  geoipLookupUrl,
  hasUsefulGeo,
  isGeoipConfigured,
  isLookupableIp,
  parseLookupResponse,
  tryConsumeGeoipApiSlot,
  type EndpointGeo,
  type GeoipLookupResult,
} from "@/lib/geoip";
import { presenceCutoff } from "@/server/poll-defaults";
import { db } from "@/lib/db";

const inflight = new Map<string, Promise<{ geo: EndpointGeo | null; result: GeoipLookupResult }>>();
let startupLogged = false;

export function shouldWriteNegativeGeoCache(result: GeoipLookupResult): boolean {
  return result.kind === "empty";
}

export function shouldStopGeoipTick(result: GeoipLookupResult, consecutiveUnavailable: number): boolean {
  return (
    result.kind === "ratelimit" ||
    result.kind === "auth" ||
    (result.kind === "unavailable" && consecutiveUnavailable >= 3)
  );
}

export function warnIfGeoipDisabled(): void {
  if (startupLogged) {
    return;
  }
  startupLogged = true;
  const url = process.env["GEOIP_API_URL"]?.trim() ?? "";
  const key = process.env["GEOIP_API_KEY"]?.trim() ?? "";
  if (!isGeoipConfigured(url, key)) {
    console.warn("[geoip] disabled: GEOIP_API_URL / GEOIP_API_KEY are empty");
    return;
  }
  console.info(`[geoip] configured host=${url}`);
}

export function endpointMatchFilter(ip: string) {
  return {
    OR: [{ endpoint: { startsWith: `${ip}:` } }, { endpoint: ip }, { endpoint: { startsWith: `[${ip}]:` } }],
  };
}

export async function fetchGeoipLookup(
  ip: string,
  options?: {
    url?: string;
    key?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<GeoipLookupResult> {
  const url = options?.url ?? process.env["GEOIP_API_URL"];
  const key = options?.key ?? process.env["GEOIP_API_KEY"];
  if (!isGeoipConfigured(url, key) || !url || !key) {
    return { kind: "disabled" };
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEOIP_LOOKUP_TIMEOUT_MS);
  try {
    const response = await fetchImpl(geoipLookupUrl(url), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": key,
      },
      body: JSON.stringify({ ip, include: ["city", "country", "asn"] }),
      signal: controller.signal,
    });
    if (response.status === 401) {
      return { kind: "auth" };
    }
    if (response.status === 429) {
      return { kind: "ratelimit" };
    }
    if (!response.ok) {
      return { kind: "unavailable", reason: `HTTP ${response.status}` };
    }
    return classifyParsedGeo(parseLookupResponse(await response.json()));
  } catch (error) {
    const reason = error instanceof Error && error.name === "AbortError" ? "timeout" : "network";
    return { kind: "unavailable", reason };
  } finally {
    clearTimeout(timer);
  }
}

async function writeCache(ip: string, geo: EndpointGeo | null, ok: boolean): Promise<void> {
  const now = new Date();
  await db.ipGeoCache.upsert({
    where: { ip },
    create: {
      ip,
      countryName: geo?.countryName ?? null,
      cityName: geo?.cityName ?? null,
      organization: geo?.organization ?? null,
      ok,
      lookedUpAt: now,
    },
    update: {
      countryName: geo?.countryName ?? null,
      cityName: geo?.cityName ?? null,
      organization: geo?.organization ?? null,
      ok,
      lookedUpAt: now,
    },
  });
}

type CachedGeoRow = {
  ip: string;
  countryName: string | null;
  cityName: string | null;
  organization: string | null;
  ok: boolean;
  lookedUpAt: Date;
};

function cachedGeoValue(cached: CachedGeoRow | undefined): EndpointGeo | null {
  if (!cached?.ok) {
    return null;
  }
  return {
    countryName: cached.countryName,
    cityName: cached.cityName,
    organization: cached.organization,
  };
}

async function lookupAndCache(ip: string): Promise<{ geo: EndpointGeo | null; result: GeoipLookupResult }> {
  const pending = inflight.get(ip);
  if (pending) {
    return pending;
  }

  const work = (async () => {
    const result = await fetchGeoipLookup(ip);
    if (result.kind === "ok") {
      await writeCache(ip, result.geo, true);
      return { geo: result.geo, result };
    }
    if (shouldWriteNegativeGeoCache(result)) {
      await writeCache(ip, null, false);
      return { geo: null, result };
    }
    return { geo: null, result };
  })();

  inflight.set(ip, work);
  try {
    return await work;
  } finally {
    inflight.delete(ip);
  }
}

async function mapPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      await fn(current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

export async function resolveEndpointGeos(
  endpoints: Array<string | null | undefined>,
  options?: { deadlineAt?: number },
): Promise<Map<string, EndpointGeo>> {
  const resolved = new Map<string, EndpointGeo>();
  if (!isGeoipConfigured()) {
    return resolved;
  }

  const ips = [
    ...new Set(
      endpoints
        .map((endpoint) => displayPeerEndpoint(endpoint)?.host ?? null)
        .filter((ip): ip is string => ip !== null && isLookupableIp(ip)),
    ),
  ];
  if (ips.length === 0) {
    return resolved;
  }

  const cacheRows = await db.ipGeoCache.findMany({ where: { ip: { in: ips } } });
  const cacheMap = new Map<string, CachedGeoRow>(cacheRows.map((row) => [row.ip, row]));

  const deadlineAt = options?.deadlineAt ?? Date.now() + GEOIP_ENRICH_DEADLINE_MS;
  let tickCalls = 0;
  let stopApi = false;
  let consecutiveUnavailable = 0;
  let lookedUp = 0;
  let cached = 0;
  let failed = 0;
  let skipped = 0;

  const allowApi = () => {
    if (stopApi || Date.now() >= deadlineAt || tickCalls >= GEOIP_MAX_API_PER_TICK) {
      return false;
    }
    if (!tryConsumeGeoipApiSlot()) {
      return false;
    }
    tickCalls += 1;
    return true;
  };

  await mapPool(ips, GEOIP_LOOKUP_CONCURRENCY, async (ip) => {
    try {
      const existing = cacheMap.get(ip);
      if (existing && cacheIsFresh(existing)) {
        cached += 1;
        const geo = cachedGeoValue(existing);
        if (hasUsefulGeo(geo)) {
          resolved.set(ip, geo);
        }
        return;
      }
      if (!allowApi()) {
        skipped += 1;
        const staleGeo = cachedGeoValue(existing);
        if (hasUsefulGeo(staleGeo)) {
          resolved.set(ip, staleGeo);
        }
        return;
      }
      const { geo, result } = await lookupAndCache(ip);
      if (result.kind === "unavailable") {
        consecutiveUnavailable += 1;
      } else {
        consecutiveUnavailable = 0;
      }
      if (shouldStopGeoipTick(result, consecutiveUnavailable)) {
        stopApi = true;
      }
      if (hasUsefulGeo(geo)) {
        lookedUp += 1;
        resolved.set(ip, geo);
        return;
      }
      failed += 1;
      const staleGeo = cachedGeoValue(existing);
      if (hasUsefulGeo(staleGeo)) {
        resolved.set(ip, staleGeo);
      }
    } catch {
      failed += 1;
    }
  });

  console.info(
    `[geoip] tick lookedUp=${lookedUp} cached=${cached} failed=${failed} skipped=${skipped}`,
  );
  return resolved;
}

export async function applyResolvedGeos(
  geos: Map<string, EndpointGeo>,
  serverId?: string,
  options?: { canWrite?: () => boolean },
): Promise<void> {
  if (geos.size === 0) {
    return;
  }
  const canWrite = options?.canWrite ?? (() => true);
  for (const [ip, geo] of geos) {
    if (!canWrite()) {
      return;
    }
    if (!hasUsefulGeo(geo)) {
      continue;
    }
    const match = endpointMatchFilter(ip);
    await db.peer.updateMany({
      where: {
        ...(serverId ? { vpnInstance: { serverId } } : {}),
        status: "ACTIVE",
        endpointCountryName: null,
        endpointCityName: null,
        endpointOrganization: null,
        AND: [match],
      },
      data: {
        endpointCountryName: geo.countryName,
        endpointCityName: geo.cityName,
        endpointOrganization: geo.organization,
      },
    });
    if (!canWrite()) {
      return;
    }
    await db.peerPresenceEvent.updateMany({
      where: {
        peer: {
          ...(serverId ? { vpnInstance: { serverId } } : {}),
          status: "ACTIVE",
        },
        countryName: null,
        cityName: null,
        organization: null,
        AND: [match],
      },
      data: {
        countryName: geo.countryName,
        cityName: geo.cityName,
        organization: geo.organization,
      },
    });
  }
}

export async function enrichServerPeerEndpoints(
  serverId: string,
  options?: { canWrite?: () => boolean },
): Promise<void> {
  warnIfGeoipDisabled();
  if (!isGeoipConfigured()) {
    return;
  }

  try {
    const since = presenceCutoff();
    const [peers, events] = await Promise.all([
      db.peer.findMany({
        where: {
          vpnInstance: { serverId },
          status: "ACTIVE",
          endpoint: { not: null },
          endpointCountryName: null,
          endpointCityName: null,
          endpointOrganization: null,
        },
        select: { endpoint: true },
      }),
      db.peerPresenceEvent.findMany({
        where: {
          peer: { vpnInstance: { serverId }, status: "ACTIVE" },
          occurredAt: { gte: since },
          endpoint: { not: null },
          countryName: null,
          cityName: null,
          organization: null,
        },
        select: { endpoint: true },
        distinct: ["endpoint"],
      }),
    ]);
    if (peers.length === 0 && events.length === 0) {
      return;
    }
    const geos = await resolveEndpointGeos(
      [...peers.map((peer) => peer.endpoint), ...events.map((event) => event.endpoint)],
      { deadlineAt: Date.now() + GEOIP_ENRICH_DEADLINE_MS },
    );
    await applyResolvedGeos(geos, serverId, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : "enrich failed";
    console.error(`[geoip] enrich failed server=${serverId}: ${message}`);
  }
}
