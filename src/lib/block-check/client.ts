import {
  buildCheckUrl,
  buildProbeUrl,
  consumeSseBuffer,
  dedupeProbeVotes,
  votesFromSseEvents,
  type SseProbeVote,
} from "./probe-stream";
import { BLOCK_CHECK_PROBE_TIMEOUT_MS } from "./schedule";
import {
  formatDisplayedVoteSummary,
  reportedRepliesExceedParsed,
  resolveBadgeStatus,
  tspuVoteSample,
  type ProbeVote,
} from "./verdict";

const CHECK_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 4_000_000;
const MAX_ERROR_BODY_BYTES = 4_096;
const USER_AGENT = "gate";

export type CheckOutcome = {
  kind: "verdict" | "keep";
  status: "unrestricted" | "blocked" | null;
  statusCode: number | null;
  durationMs: number;
  summary: string;
  tspuVotes: number | null;
  probeVotes: number | null;
};

type CheckBody = {
  registryBlocked: boolean;
  isStaticCdn: boolean;
  id: string | null;
};

function parseCheckBody(body: string): CheckBody | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }

  const record = parsed as { blocked?: unknown; id?: unknown; cdn_providers?: unknown };
  if (typeof record.blocked !== "boolean") {
    return null;
  }

  const providers = record.cdn_providers;
  const isStaticCdn =
    providers != null &&
    typeof providers === "object" &&
    !Array.isArray(providers) &&
    Object.keys(providers).length > 0;

  return {
    registryBlocked: record.blocked,
    isStaticCdn,
    id: typeof record.id === "string" ? record.id : null,
  };
}

function requestSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) {
    return timeout;
  }
  return AbortSignal.any([timeout, external]);
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) {
    const text = await response.text();
    return text.length > maxBytes ? null : text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      received += value.byteLength;
      if (received > maxBytes) {
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  text += decoder.decode();
  return text;
}

type ProbeRead = {
  votes: SseProbeVote[];
  failed: boolean;
  done: boolean;
  truncated: boolean;
  statusCode: number | null;
  responseCount: number | null;
  errorBody: string | null;
};

function isProbeAuthDenied(statusCode: number | null, errorBody: string | null): boolean {
  if (statusCode === 401) {
    return true;
  }
  if (statusCode !== 403 || !errorBody) {
    return false;
  }
  try {
    const parsed = JSON.parse(errorBody) as { documentation_url?: unknown };
    return typeof parsed.documentation_url === "string" && parsed.documentation_url.length > 0;
  } catch {
    return false;
  }
}

async function readProbeVotes(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  token?: string,
): Promise<ProbeRead> {
  const votes: SseProbeVote[] = [];
  let statusCode: number | null = null;
  let truncated = false;
  const unfinished = (failed: boolean): ProbeRead => ({
    votes,
    failed,
    done: false,
    truncated,
    statusCode,
    responseCount: null,
    errorBody: null,
  });
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: requestSignal(BLOCK_CHECK_PROBE_TIMEOUT_MS, signal),
      headers: {
        Accept: "text/event-stream",
        "User-Agent": USER_AGENT,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    statusCode = response.status;
    if (response.status === 401 || response.status === 403) {
      return {
        votes,
        failed: true,
        done: false,
        truncated: false,
        statusCode,
        responseCount: null,
        errorBody: await readLimitedText(response, MAX_ERROR_BODY_BYTES),
      };
    }
    if (response.status !== 200 || !response.body) {
      return unfinished(true);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let received = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          return unfinished(votes.length === 0);
        }
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.length > 0) {
            const separator = buffer.endsWith("\n") ? "\n" : "\n\n";
            const consumed = consumeSseBuffer(`${buffer}${separator}`);
            buffer = consumed.rest;
            const parsed = votesFromSseEvents(consumed.events);
            votes.push(...parsed.votes);
            if (parsed.done) {
              return {
                votes,
                failed: false,
                done: true,
                truncated: false,
                statusCode,
                responseCount: parsed.responseCount,
                errorBody: null,
              };
            }
          }
          break;
        }
        received += value.byteLength;
        if (received > MAX_BODY_BYTES) {
          truncated = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const consumed = consumeSseBuffer(buffer);
        buffer = consumed.rest;
        const parsed = votesFromSseEvents(consumed.events);
        votes.push(...parsed.votes);
        if (parsed.done) {
          return {
            votes,
            failed: false,
            done: true,
            truncated: false,
            statusCode,
            responseCount: parsed.responseCount,
            errorBody: null,
          };
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    return unfinished(votes.length === 0);
  } catch {
    return unfinished(true);
  }
}

export async function queryCheburcheck(
  host: string,
  options: {
    fetchImpl?: typeof fetch;
    beforeProbe?: () => Promise<void>;
    signal?: AbortSignal;
    token?: string;
  } = {},
): Promise<CheckOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const started = Date.now();
  let statusCode: number | null = null;

  const finish = (
    kind: CheckOutcome["kind"],
    status: CheckOutcome["status"],
    sample: { summary?: string; tspuVotes?: number | null; probeVotes?: number | null } = {},
  ): CheckOutcome => ({
    kind,
    status,
    statusCode,
    durationMs: Date.now() - started,
    summary: sample.summary ?? "",
    tspuVotes: sample.tspuVotes ?? null,
    probeVotes: sample.probeVotes ?? null,
  });

  if (options.signal?.aborted) {
    return finish("keep", null);
  }

  try {
    const checkResponse = await fetchImpl(buildCheckUrl(host), {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: requestSignal(CHECK_TIMEOUT_MS, options.signal),
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
    });
    statusCode = checkResponse.status;
    if (checkResponse.status !== 200) {
      return finish("keep", null);
    }

    const body = await readLimitedText(checkResponse, MAX_BODY_BYTES);
    if (body == null) {
      return finish("keep", null);
    }
    const parsed = parseCheckBody(body);
    if (!parsed) {
      return finish("keep", null);
    }

    let votes: ProbeVote[] = [];
    let responseCount: number | null = null;
    const probeUrl = parsed.id ? buildProbeUrl(parsed.id) : null;
    if (parsed.id && !probeUrl) {
      return finish("keep", null, { summary: "probe-id-rejected" });
    }
    if (probeUrl) {
      if (options.signal?.aborted) {
        return finish("keep", null);
      }
      await options.beforeProbe?.();
      if (options.signal?.aborted) {
        return finish("keep", null);
      }
      const probe = await readProbeVotes(probeUrl, fetchImpl, options.signal, options.token);
      statusCode = probe.failed ? probe.statusCode : (probe.statusCode ?? statusCode);
      if (isProbeAuthDenied(probe.statusCode, probe.errorBody)) {
        return finish("keep", null, { summary: "probe-unauthorized" });
      }
      if (probe.statusCode === 403) {
        return finish("keep", null, { summary: "probe-forbidden" });
      }
      if (probe.truncated) {
        return finish("keep", null, { summary: "probe-truncated" });
      }
      if (!probe.done && probe.votes.length > 0) {
        return finish("keep", null, { summary: "probe-incomplete" });
      }
      if (probe.failed && probe.votes.length === 0 && !parsed.registryBlocked) {
        return finish("keep", null, { summary: "probe-error" });
      }
      votes = probe.done ? dedupeProbeVotes(probe.votes) : probe.votes;
      responseCount = probe.done ? probe.responseCount : null;
    }

    if (reportedRepliesExceedParsed(votes.length, responseCount)) {
      return finish("keep", null, {
        summary: `probe-short parsed=${votes.length} response_count=${responseCount}`,
      });
    }

    const status = resolveBadgeStatus({
      registryBlocked: parsed.registryBlocked,
      isStaticCdn: parsed.isStaticCdn,
      votes,
    });
    if (status === "unknown") {
      return finish("keep", null);
    }
    const sample = tspuVoteSample(votes, parsed.isStaticCdn);
    return finish("verdict", status, {
      summary: formatDisplayedVoteSummary(votes, parsed.isStaticCdn),
      tspuVotes: sample?.tspuVotes ?? null,
      probeVotes: sample?.probeVotes ?? null,
    });
  } catch {
    return finish("keep", null);
  }
}
