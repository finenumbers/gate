import { Prisma, type AuthMethod } from "@prisma/client";

import { db } from "@/lib/db";
import {
  buildPeersTrafficMatrix,
  serializeDirection,
  trafficMapForWindow,
  type PeersMatrix,
} from "@/lib/peers-matrix";
import { alignedHourlySince, filterPointsSince } from "@/lib/traffic-points";
import { comparePeerInternalIp, compareServerName } from "@/lib/utils";
import { withSshConnection } from "@/lib/ssh/client";
import { getSshSessionRegistry } from "@/lib/ssh/session-registry";
import type { SshAuthInput } from "@/lib/validations/identity";
import type { LocalServerInput, ServerAccessInput, ServerInput } from "@/lib/validations/server";
import { presenceCutoff } from "@/server/poll-defaults";
import { releaseServerRuntime } from "@/server/poller-queues";
import { createAuditEvent } from "@/server/services/audit.service";
import { assertAwgTcp, syncAwgRoutes } from "@/server/services/awg-client.service";
import { CollectorError, onboardExistingServer } from "@/server/services/collector.service";
import { getServerSecret, writeServerCredential } from "@/server/services/identity.service";

function logAwgSyncFailure(error: unknown) {
  const message = error instanceof Error && error.message ? error.message : "ошибка AWG";
  console.error(`[server] awg sync failed: ${message}`);
}

export type TrafficWindowId = "30m" | "24h" | "30d";

export type TrafficWindowView = {
  totals: { rx: number; tx: number };
  points: { t: number; rx: number; tx: number }[];
};

export type TrafficWindowsView = Record<TrafficWindowId, TrafficWindowView>;

const MS_30M = 30 * 60 * 1000;
const MS_24H = 24 * 60 * 60 * 1000;
const MS_30D = 30 * 24 * 60 * 60 * 1000;
const MS_MINUTE = 60 * 1000;
const MS_HOUR = 60 * 60 * 1000;

function sumPoints(points: { rx: number; tx: number }[]) {
  return points.reduce(
    (acc, point) => ({ rx: acc.rx + point.rx, tx: acc.tx + point.tx }),
    { rx: 0, tx: 0 },
  );
}

function utcHour(ts: number) {
  const date = new Date(ts);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours());
}

function bucketMinutes(
  points: { t: number; rx: number; tx: number }[],
  sinceMs: number,
  untilMs: number,
) {
  const buckets = new Map<number, { rx: number; tx: number }>();
  for (const point of points) {
    const t = Math.floor(point.t / MS_MINUTE) * MS_MINUTE;
    const current = buckets.get(t) ?? { rx: 0, tx: 0 };
    current.rx += point.rx;
    current.tx += point.tx;
    buckets.set(t, current);
  }
  const start = Math.floor(sinceMs / MS_MINUTE) * MS_MINUTE;
  const end = Math.floor(untilMs / MS_MINUTE) * MS_MINUTE;
  const out: { t: number; rx: number; tx: number }[] = [];
  for (let t = start; t <= end; t += MS_MINUTE) {
    const value = buckets.get(t) ?? { rx: 0, tx: 0 };
    out.push({ t, rx: value.rx, tx: value.tx });
  }
  return out;
}

function fillHours(
  rows: { t: number; rx: number; tx: number }[],
  sinceMs: number,
  untilMs: number,
) {
  const buckets = new Map(rows.map((row) => [row.t, row]));
  const out: { t: number; rx: number; tx: number }[] = [];
  for (let t = utcHour(sinceMs); t <= untilMs; t += MS_HOUR) {
    const value = buckets.get(t);
    out.push({ t, rx: value?.rx ?? 0, tx: value?.tx ?? 0 });
  }
  return out;
}

function toPoint(capturedAt: Date, rxDelta: bigint, txDelta: bigint) {
  return { t: capturedAt.getTime(), rx: Number(rxDelta), tx: Number(txDelta) };
}

export async function listServers() {
  const servers = await db.server.findMany({
    include: {
      vpnInstance: {
        include: {
          peers: {
            where: { status: "ACTIVE" },
            select: { id: true, status: true },
          },
        },
      },
      serverSamples: {
        orderBy: { capturedAt: "desc" },
        take: 1,
        select: { capturedAt: true, onlineCount: true, peerCount: true },
      },
    },
  });
  return [...servers].sort((a, b) => compareServerName(a.name, b.name));
}

export async function listServerNavItems() {
  const servers = await db.server.findMany({
    select: { id: true, name: true },
  });
  return [...servers].sort((a, b) => compareServerName(a.name, b.name));
}

export async function getServerDetail(id: string) {
  const server = await db.server.findUnique({
    where: { id },
    include: {
      vpnInstance: {
        include: {
          peers: { where: { status: "ACTIVE" } },
        },
      },
      serverSamples: {
        orderBy: { capturedAt: "desc" },
        take: 1,
        select: { capturedAt: true, onlineCount: true, peerCount: true },
      },
    },
  });
  if (!server?.vpnInstance) {
    return server;
  }
  return {
    ...server,
    vpnInstance: {
      ...server.vpnInstance,
      peers: [...server.vpnInstance.peers].sort(comparePeerInternalIp),
    },
  };
}

const PRESENCE_EVENTS_TAKE = 100;

export async function listPeerPresenceEvents(peerId: string) {
  const since = presenceCutoff();
  const where = { peerId, occurredAt: { gte: since } };
  const [items, total] = await Promise.all([
    db.peerPresenceEvent.findMany({
      where,
      orderBy: { occurredAt: "desc" },
      take: PRESENCE_EVENTS_TAKE,
    }),
    db.peerPresenceEvent.count({ where }),
  ]);
  return { items, total };
}

export async function getPeerDetail(serverId: string, peerId: string) {
  const peer = await db.peer.findFirst({
    where: { id: peerId, status: "ACTIVE", vpnInstance: { serverId } },
    include: {
      vpnInstance: { include: { server: true } },
    },
  });
  return peer;
}

export async function createAndOnboardServer(
  input: { kind: "ssh"; server: ServerInput; ssh: SshAuthInput } | { kind: "local"; server: LocalServerInput },
  userId: string,
) {
  if (input.kind === "ssh" && input.server.accessViaAwg) {
    try {
      await assertAwgTcp(input.server.host, input.server.port);
    } catch (error) {
      await syncAwgRoutes().catch(logAwgSyncFailure);
      throw error;
    }
  }
  const server = await db.$transaction(async (tx) => {
    if (input.kind === "local") {
      return tx.server.create({
        data: {
          name: input.server.name,
          host: input.server.host.trim(),
          port: 0,
          connection: "LOCAL_DOCKER",
        },
      });
    }
    const created = await tx.server.create({
      data: {
        name: input.server.name,
        host: input.server.host.trim(),
        port: input.server.port,
        connection: "SSH",
        sshUsername: input.ssh.username,
        sshAuthMethod: input.ssh.authMethod as AuthMethod,
        accessViaAwg: input.server.accessViaAwg,
      },
    });
    await writeServerCredential(created.id, input.ssh, tx);
    return created;
  });

  try {
    await onboardExistingServer(server.id, userId);
  } catch (error) {
    await db.server.delete({ where: { id: server.id } });
    await syncAwgRoutes().catch(logAwgSyncFailure);
    const message = error instanceof CollectorError ? error.message : "Не удалось подключиться к существующему AmneziaVPN";
    throw new Error(message);
  }
  if (input.kind === "ssh" && input.server.accessViaAwg) {
    await syncAwgRoutes().catch(logAwgSyncFailure);
  }

  await createAuditEvent({
    userId,
    action: "SERVER_CREATED",
    entityType: "server",
    entityId: server.id,
  });

  return server;
}

function isPrismaNotFound(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025";
}

const LEFTOVER_ERROR = "Не удалось полностью удалить данные сервера";

async function assertServerDataGone(
  tx: Prisma.TransactionClient,
  serverId: string,
  vpnInstanceId: string | null,
  peerIds: string[],
) {
  const peerWhere = peerIds.length > 0 ? { peerId: { in: peerIds } } : null;
  const [servers, credentials, instances, serverSamples, peers, peerSamples, hourly, hourlyByServer, presence] =
    await Promise.all([
      tx.server.count({ where: { id: serverId } }),
      tx.serverCredential.count({ where: { serverId } }),
      tx.vpnInstance.count({
        where: vpnInstanceId ? { OR: [{ serverId }, { id: vpnInstanceId }] } : { serverId },
      }),
      tx.serverSample.count({ where: { serverId } }),
      peerIds.length ? tx.peer.count({ where: { id: { in: peerIds } } }) : 0,
      peerWhere ? tx.peerSample.count({ where: peerWhere }) : 0,
      peerWhere ? tx.peerHourlySample.count({ where: peerWhere }) : 0,
      tx.peerHourlySample.count({ where: { serverId } }),
      peerWhere ? tx.peerPresenceEvent.count({ where: peerWhere }) : 0,
    ]);
  const leftover =
    servers + credentials + instances + serverSamples + peers + peerSamples + hourly + hourlyByServer + presence;
  if (leftover > 0) {
    console.error("[deleteServer] leftover rows", {
      serverId,
      servers,
      credentials,
      instances,
      serverSamples,
      peers,
      peerSamples,
      hourly,
      hourlyByServer,
      presence,
    });
    throw new Error(LEFTOVER_ERROR);
  }
}

export async function deleteServer(id: string, userId: string): Promise<{ name: string }> {
  releaseServerRuntime(id);

  const snapshot = await db.server.findUnique({
    where: { id },
    select: {
      name: true,
      accessViaAwg: true,
      vpnInstance: { select: { id: true, peers: { select: { id: true } } } },
    },
  });
  if (!snapshot) {
    return { name: "сервер" };
  }

  const vpnInstanceId = snapshot.vpnInstance?.id ?? null;
  const peerIds = snapshot.vpnInstance?.peers.map((peer) => peer.id) ?? [];

  await db.$transaction(async (tx) => {
    let removed = true;
    try {
      await tx.server.delete({ where: { id } });
    } catch (error) {
      if (!isPrismaNotFound(error)) {
        throw error;
      }
      removed = false;
    }
    await assertServerDataGone(tx, id, vpnInstanceId, peerIds);
    if (!removed) {
      return;
    }
    await tx.auditEvent.deleteMany({
      where: { entityType: "server", entityId: id },
    });
    await tx.auditEvent.create({
      data: {
        userId,
        action: "SERVER_DELETED",
        entityType: "server",
        entityId: id,
      },
    });
  }, { timeout: 30_000 });

  if (snapshot.accessViaAwg) {
    await syncAwgRoutes().catch(logAwgSyncFailure);
  }

  return { name: snapshot.name };
}

export async function updateServerAccess(serverId: string, input: ServerAccessInput, userId: string) {
  const server = await db.server.findUnique({ where: { id: serverId } });
  if (!server || server.connection !== "SSH" || !server.sshUsername) {
    throw new Error("SSH-доступ этого сервера нельзя изменить");
  }
  try {
    if (input.accessViaAwg) {
      await assertAwgTcp(input.host, input.port);
    }
    const secret = await getServerSecret(server.id);
    const sameTarget = input.host === server.host && input.port === server.port;
    const awg = input.accessViaAwg
      ? await db.awgClientConfig.findUnique({ where: { id: "default" }, select: { configHash: true } })
      : null;
    const { hostKeyFingerprint } = await withSshConnection(
      {
        host: input.host,
        port: input.port,
        username: server.sshUsername,
        password: secret.password,
        privateKey: secret.privateKey,
        passphrase: secret.passphrase,
        viaAwg: input.accessViaAwg,
        awgConfigHash: awg?.configHash ?? null,
        expectedHostKeyFingerprint: sameTarget && server.sshHostKeyVerified ? server.sshHostKeyFingerprint : null,
      },
      async (client) => {
        await client.exec("true");
      },
    );
    try {
      await db.server.update({
        where: { id: serverId },
        data: {
          host: input.host,
          port: input.port,
          accessViaAwg: input.accessViaAwg,
          ...(input.host === server.host
            ? {}
            : {
                resolvedIps: null,
                lastBlockStatus: null,
                lastBlockCheckedAt: null,
                lastBlockTspuVotes: null,
                lastBlockProbeVotes: null,
                lastIcmpRttMs: null,
                lastIcmpAt: null,
              }),
          ...(sameTarget
            ? {}
            : {
                sshHostKeyFingerprint: hostKeyFingerprint,
                sshHostKeyVerified: Boolean(hostKeyFingerprint),
              }),
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new Error("Сервер с таким хостом и портом уже добавлен");
      }
      throw error;
    }
    getSshSessionRegistry().invalidate(serverId);
    await createAuditEvent({
      userId,
      action: "SERVER_UPDATED",
      entityType: "server",
      entityId: serverId,
      metadata: { host: input.host, port: input.port, accessViaAwg: input.accessViaAwg },
    });
  } finally {
    await syncAwgRoutes().catch(logAwgSyncFailure);
  }
}

export async function updateLocalServerHost(serverId: string, host: string, userId: string) {
  const server = await db.server.findUnique({ where: { id: serverId } });
  if (!server || server.connection !== "LOCAL_DOCKER") {
    throw new Error("Адрес этого сервера нельзя изменить здесь");
  }
  if (host === server.host) {
    return;
  }
  try {
    await db.server.update({
      where: { id: serverId },
      data: {
        host,
        resolvedIps: null,
        lastBlockStatus: null,
        lastBlockCheckedAt: null,
        lastBlockTspuVotes: null,
        lastBlockProbeVotes: null,
        lastIcmpRttMs: null,
        lastIcmpAt: null,
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new Error("Сервер с таким хостом и портом уже добавлен");
    }
    throw error;
  }
  await createAuditEvent({
    userId,
    action: "SERVER_UPDATED",
    entityType: "server",
    entityId: serverId,
    metadata: { host, connection: "LOCAL_DOCKER" },
  });
}

export type TrafficDirectionTotals = { rx: bigint; tx: bigint };

export type PeerTrafficTotals = {
  "30m": TrafficDirectionTotals;
  "24h": TrafficDirectionTotals;
  "30d": TrafficDirectionTotals;
};

function emptyDirectionTotals(): TrafficDirectionTotals {
  return { rx: 0n, tx: 0n };
}

export async function serversTrafficRecent(serverIds: string[], now = Date.now()) {
  const totals = new Map<string, { "30m": TrafficDirectionTotals; "24h": TrafficDirectionTotals }>();
  for (const serverId of serverIds) {
    totals.set(serverId, { "30m": emptyDirectionTotals(), "24h": emptyDirectionTotals() });
  }
  if (serverIds.length === 0) {
    return totals;
  }
  const since30m = new Date(now - MS_30M);
  const since24h = new Date(now - MS_24H);
  const rows = await db.$queryRaw<Array<{ serverId: string; rx30m: bigint; tx30m: bigint; rx24h: bigint; tx24h: bigint }>>`
    SELECT
      "serverId",
      COALESCE(SUM("rxDelta") FILTER (WHERE "capturedAt" >= ${since30m}), 0)::bigint AS "rx30m",
      COALESCE(SUM("txDelta") FILTER (WHERE "capturedAt" >= ${since30m}), 0)::bigint AS "tx30m",
      COALESCE(SUM("rxDelta"), 0)::bigint AS "rx24h",
      COALESCE(SUM("txDelta"), 0)::bigint AS "tx24h"
    FROM "server_sample"
    WHERE "serverId" IN (${Prisma.join(serverIds)})
      AND "capturedAt" >= ${since24h}
    GROUP BY "serverId"
  `;
  for (const row of rows) {
    totals.set(row.serverId, {
      "30m": { rx: row.rx30m, tx: row.tx30m },
      "24h": { rx: row.rx24h, tx: row.tx24h },
    });
  }
  return totals;
}

function peerHourlySince(now: number) {
  return new Date(alignedHourlySince(now, MS_30D));
}

export async function serversTraffic30d(serverIds: string[], now = Date.now()) {
  const totals = new Map<string, TrafficDirectionTotals>();
  for (const serverId of serverIds) {
    totals.set(serverId, emptyDirectionTotals());
  }
  if (serverIds.length === 0) {
    return totals;
  }

  const rows = await db.peerHourlySample.groupBy({
    by: ["serverId"],
    where: {
      serverId: { in: serverIds },
      hourStart: { gte: peerHourlySince(now) },
    },
    _sum: { rxDelta: true, txDelta: true },
  });
  for (const row of rows) {
    totals.set(row.serverId, {
      rx: row._sum.rxDelta ?? 0n,
      tx: row._sum.txDelta ?? 0n,
    });
  }
  return totals;
}

export async function listPeersTrafficMatrix(
  now = Date.now(),
): Promise<Record<TrafficWindowId, PeersMatrix>> {
  const [servers, peers] = await Promise.all([
    listServerNavItems(),
    db.peer.findMany({
      where: { status: "ACTIVE", vpnName: { not: null } },
      select: {
        id: true,
        vpnName: true,
        vpnInstance: { select: { serverId: true } },
      },
    }),
  ]);

  const mapped = peers.map((peer) => ({
    id: peer.id,
    name: peer.vpnName ?? "",
    serverId: peer.vpnInstance.serverId,
  }));
  const namedIds = mapped.filter((peer) => peer.name.trim()).map((peer) => peer.id);
  const totals = await peersTrafficTotals(namedIds, now);

  return {
    "30m": buildPeersTrafficMatrix(servers, mapped, trafficMapForWindow(totals, "30m")),
    "24h": buildPeersTrafficMatrix(servers, mapped, trafficMapForWindow(totals, "24h")),
    "30d": buildPeersTrafficMatrix(servers, mapped, trafficMapForWindow(totals, "30d")),
  };
}

export async function peersTrafficTotals(peerIds: string[], now = Date.now()) {
  const totals = new Map<string, PeerTrafficTotals>();
  for (const peerId of peerIds) {
    totals.set(peerId, {
      "30m": emptyDirectionTotals(),
      "24h": emptyDirectionTotals(),
      "30d": emptyDirectionTotals(),
    });
  }
  if (peerIds.length === 0) {
    return totals;
  }

  const since30m = new Date(now - MS_30M);
  const since24h = new Date(now - MS_24H);
  const [rawWindows, rows30d] = await Promise.all([
    db.$queryRaw<Array<{ peerId: string; rx30m: bigint; tx30m: bigint; rx24h: bigint; tx24h: bigint }>>`
      SELECT
        "peerId",
        COALESCE(SUM("rxDelta") FILTER (WHERE "capturedAt" >= ${since30m}), 0)::bigint AS "rx30m",
        COALESCE(SUM("txDelta") FILTER (WHERE "capturedAt" >= ${since30m}), 0)::bigint AS "tx30m",
        COALESCE(SUM("rxDelta"), 0)::bigint AS "rx24h",
        COALESCE(SUM("txDelta"), 0)::bigint AS "tx24h"
      FROM "peer_sample"
      WHERE "peerId" IN (${Prisma.join(peerIds)})
        AND "capturedAt" >= ${since24h}
      GROUP BY "peerId"
    `,
    db.peerHourlySample.groupBy({
      by: ["peerId"],
      where: { peerId: { in: peerIds }, hourStart: { gte: peerHourlySince(now) } },
      _sum: { rxDelta: true, txDelta: true },
    }),
  ]);

  for (const row of rawWindows) {
    const current = totals.get(row.peerId);
    if (current) {
      current["30m"] = { rx: row.rx30m, tx: row.tx30m };
      current["24h"] = { rx: row.rx24h, tx: row.tx24h };
    }
  }
  for (const row of rows30d) {
    if (!row.peerId) {
      continue;
    }
    const current = totals.get(row.peerId);
    if (current) {
      current["30d"] = {
        rx: row._sum.rxDelta ?? 0n,
        tx: row._sum.txDelta ?? 0n,
      };
    }
  }
  return totals;
}

export async function peerTrafficWindows(peerId: string): Promise<TrafficWindowsView> {
  const now = Date.now();
  const since30mMs = now - MS_30M;
  const since24 = new Date(now - MS_24H);
  const since30 = peerHourlySince(now);

  const [raw24, hourly] = await Promise.all([
    db.peerSample.findMany({
      where: { peerId, capturedAt: { gte: since24 } },
      orderBy: { capturedAt: "asc" },
      select: { capturedAt: true, rxDelta: true, txDelta: true },
    }),
    db.peerHourlySample.findMany({
      where: { peerId, hourStart: { gte: since30 } },
      orderBy: { hourStart: "asc" },
      select: { hourStart: true, rxDelta: true, txDelta: true },
    }),
  ]);

  let rx30m = 0n;
  let tx30m = 0n;
  let rx24h = 0n;
  let tx24h = 0n;
  for (const sample of raw24) {
    rx24h += sample.rxDelta;
    tx24h += sample.txDelta;
    if (sample.capturedAt.getTime() >= since30mMs) {
      rx30m += sample.rxDelta;
      tx30m += sample.txDelta;
    }
  }
  let rx30d = 0n;
  let tx30d = 0n;
  for (const row of hourly) {
    rx30d += row.rxDelta;
    tx30d += row.txDelta;
  }

  const points24raw = raw24.map((sample) => toPoint(sample.capturedAt, sample.rxDelta, sample.txDelta));
  const points30m = filterPointsSince(points24raw, since30mMs);
  const hourlyPoints = hourly.map((row) => ({
    t: row.hourStart.getTime(),
    rx: Number(row.rxDelta),
    tx: Number(row.txDelta),
  }));

  return {
    "30m": { totals: serializeDirection({ rx: rx30m, tx: tx30m }), points: points30m },
    "24h": { totals: serializeDirection({ rx: rx24h, tx: tx24h }), points: bucketMinutes(points24raw, now - MS_24H, now) },
    "30d": {
      totals: serializeDirection({ rx: rx30d, tx: tx30d }),
      points: fillHours(hourlyPoints, now - MS_30D, now),
    },
  };
}

export async function serverTrafficWindows(serverId: string): Promise<TrafficWindowsView> {
  const now = Date.now();
  const since30m = now - MS_30M;
  const since24 = new Date(now - MS_24H);
  const since30 = peerHourlySince(now);

  const [raw30m, minute24, hourly] = await Promise.all([
    db.serverSample.findMany({
      where: { serverId, capturedAt: { gte: new Date(since30m) } },
      orderBy: { capturedAt: "asc" },
      select: { capturedAt: true, rxDelta: true, txDelta: true },
    }),
    db.$queryRaw<Array<{ t: bigint; rx: bigint; tx: bigint }>>`
      SELECT
        (FLOOR(EXTRACT(EPOCH FROM "capturedAt") / 60) * 60)::bigint * 1000 AS t,
        COALESCE(SUM("rxDelta"), 0)::bigint AS rx,
        COALESCE(SUM("txDelta"), 0)::bigint AS tx
      FROM "server_sample"
      WHERE "serverId" = ${serverId} AND "capturedAt" >= ${since24}
      GROUP BY 1
      ORDER BY 1
    `,
    db.peerHourlySample.groupBy({
      by: ["hourStart"],
      where: {
        serverId,
        hourStart: { gte: since30 },
      },
      _sum: { rxDelta: true, txDelta: true },
      orderBy: { hourStart: "asc" },
    }),
  ]);

  const points30m = raw30m.map((sample) => toPoint(sample.capturedAt, sample.rxDelta, sample.txDelta));
  const minutePoints = minute24.map((row) => ({
    t: Number(row.t),
    rx: Number(row.rx),
    tx: Number(row.tx),
  }));
  const points24 = bucketMinutes(minutePoints, now - MS_24H, now);
  let rx30d = 0n;
  let tx30d = 0n;
  const hourlyPoints = hourly.map((row) => {
    const rx = row._sum.rxDelta ?? 0n;
    const tx = row._sum.txDelta ?? 0n;
    rx30d += rx;
    tx30d += tx;
    return {
      t: row.hourStart.getTime(),
      rx: Number(rx),
      tx: Number(tx),
    };
  });

  return {
    "30m": { totals: sumPoints(points30m), points: points30m },
    "24h": { totals: sumPoints(points24), points: points24 },
    "30d": {
      totals: serializeDirection({ rx: rx30d, tx: tx30d }),
      points: fillHours(hourlyPoints, now - MS_30D, now),
    },
  };
}
