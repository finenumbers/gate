import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";

import { formatConnectTarget, splitHttpHead } from "@/lib/awg/connect";
import { parseAwgRoutePayload, type AwgListedRoute } from "@/lib/awg/routes";
import { isSafeProbeHost } from "@/lib/net/probe-host";

export type AwgStatus = {
  up: boolean;
  handshakeAt: number | null;
  endpoint: string | null;
  rx: number;
  tx: number;
  version: string;
  configHash: string | null;
  applyError: string | null;
};

export type AwgHostResult = { host: string; ip?: string; error?: string };

type AgentConfig = { url: string; token: string };

function agentConfig(): AgentConfig | null {
  const url = process.env.GATE_AWG_URL?.trim().replace(/\/$/, "");
  const token = process.env.GATE_AWG_TOKEN?.trim();
  if (!url || !token) {
    return null;
  }
  return { url, token };
}

export function awgAgentConfigured(): boolean {
  return agentConfig() !== null;
}

async function agentFetch(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const config = agentConfig();
  if (!config) {
    throw new Error("Клиент AmneziaWG не настроен в окружении");
  }
  const timeoutMs = init.timeoutMs ?? 10_000;
  const { timeoutMs: _timeout, ...request } = init;
  void _timeout;
  try {
    return await fetch(`${config.url}${path}`, {
      ...request,
      headers: {
        authorization: `Bearer ${config.token}`,
        ...(request.body ? { "content-type": "application/json" } : {}),
        ...request.headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error("Контейнер AmneziaWG недоступен");
  }
}

async function readError(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error.trim()) {
      return body.error;
    }
  } catch {
    return fallback;
  }
  return fallback;
}

export async function fetchAwgStatus(timeoutMs = 10_000): Promise<AwgStatus | null> {
  if (!awgAgentConfigured()) {
    return null;
  }
  try {
    const response = await agentFetch("/v1/status", { timeoutMs });
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as Partial<AwgStatus>;
    if (typeof body.up !== "boolean" || typeof body.version !== "string") {
      return null;
    }
    return {
      up: body.up,
      handshakeAt: typeof body.handshakeAt === "number" ? body.handshakeAt : null,
      endpoint: typeof body.endpoint === "string" ? body.endpoint : null,
      rx: typeof body.rx === "number" ? body.rx : 0,
      tx: typeof body.tx === "number" ? body.tx : 0,
      version: body.version,
      configHash: typeof body.configHash === "string" ? body.configHash : null,
      applyError: typeof body.applyError === "string" ? body.applyError : null,
    };
  } catch {
    return null;
  }
}

export async function applyAwgAgentConf(conf: string): Promise<void> {
  const response = await agentFetch("/v1/config", {
    method: "POST",
    body: JSON.stringify({ conf }),
    timeoutMs: 20_000,
  });
  if (!response.ok) {
    throw new Error(await readError(response, "Не удалось применить конфиг AmneziaWG"));
  }
}

export async function clearAwgAgent(): Promise<void> {
  if (!awgAgentConfigured()) {
    return;
  }
  const response = await agentFetch("/v1/config", { method: "DELETE", timeoutMs: 10_000 });
  if (!response.ok && response.status !== 404) {
    throw new Error(await readError(response, "Не удалось отключить AmneziaWG"));
  }
}

export async function fetchAwgRoutes(): Promise<{ up: boolean; routes: AwgListedRoute[] } | null> {
  if (!awgAgentConfigured()) {
    return null;
  }
  try {
    const response = await agentFetch("/v1/routes", { timeoutMs: 8_000 });
    if (!response.ok) {
      return null;
    }
    return parseAwgRoutePayload(await response.json());
  } catch {
    return null;
  }
}

export async function replaceAwgRoutes(hosts: string[]): Promise<AwgHostResult[]> {
  const response = await agentFetch("/v1/routes", {
    method: "PUT",
    body: JSON.stringify({ hosts }),
    timeoutMs: 15_000,
  });
  if (!response.ok) {
    throw new Error(await readError(response, "Не удалось обновить маршруты AmneziaWG"));
  }
  const body = (await response.json()) as { hosts?: AwgHostResult[] };
  return Array.isArray(body.hosts) ? body.hosts : [];
}

export async function checkAwgTcp(host: string, port: number): Promise<string> {
  const response = await agentFetch("/v1/tcp-check", {
    method: "POST",
    body: JSON.stringify({ host, port }),
    timeoutMs: 15_000,
  });
  if (!response.ok) {
    throw new Error(await readError(response, "Узел недоступен через AmneziaWG"));
  }
  const body = (await response.json()) as { ip?: unknown };
  if (typeof body.ip !== "string") {
    throw new Error("Узел недоступен через AmneziaWG");
  }
  return body.ip;
}

export async function probeAwgIcmp(host: string): Promise<{ rttMs: number | null }> {
  const response = await agentFetch("/v1/icmp", {
    method: "POST",
    body: JSON.stringify({ host }),
    timeoutMs: 20_000,
  });
  if (!response.ok) {
    throw new Error(await readError(response, "Проверка задержки через AmneziaWG не завершилась"));
  }
  const body = (await response.json()) as { rttMs?: unknown };
  return { rttMs: typeof body.rttMs === "number" ? body.rttMs : null };
}

export async function prepareAwgHost(host: string): Promise<string> {
  const response = await agentFetch("/v1/prepare", {
    method: "POST",
    body: JSON.stringify({ host }),
    timeoutMs: 10_000,
  });
  if (!response.ok) {
    throw new Error(await readError(response, "Нет маршрута до узла через AmneziaWG"));
  }
  const body = (await response.json()) as { ip?: unknown };
  if (typeof body.ip !== "string") {
    throw new Error("Нет маршрута до узла через AmneziaWG");
  }
  return body.ip;
}

export function negotiateAwgConnect<T extends Duplex>(
  socket: T,
  target: string,
  token: string,
  options?: { sendImmediately?: boolean; timeoutMs?: number },
): Promise<T> {
  const maxHeadBytes = 8192;
  const timeoutMs = options?.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("error", onError);
      socket.off("close", onClose);
      socket.off("end", onClose);
      socket.off("connect", onConnect);
      socket.off("data", onData);
    };
    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("Контейнер AmneziaWG недоступен")), timeoutMs);
    const onError = (error: unknown) => {
      fail(error instanceof Error ? error : new Error("Контейнер AmneziaWG недоступен"));
    };
    const onClose = () => {
      fail(new Error("Туннель AmneziaWG закрыл соединение"));
    };
    const onConnect = () => {
      socket.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nAuthorization: Bearer ${token}\r\n\r\n`,
      );
    };
    const onData = (chunk: Buffer) => {
      totalBytes += chunk.length;
      chunks.push(chunk);
      const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
      const split = splitHttpHead(merged);
      if (!split) {
        if (totalBytes > maxHeadBytes) {
          fail(new Error("Туннель AmneziaWG вернул некорректный ответ"));
        }
        return;
      }
      if (split.head.length > maxHeadBytes || !split.head.startsWith("HTTP/1.1 200")) {
        fail(new Error("Туннель AmneziaWG не принял соединение"));
        return;
      }
      settled = true;
      cleanup();
      socket.pause();
      if (split.rest.length > 0) {
        socket.unshift(split.rest);
      }
      resolve(socket);
    };
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("end", onClose);
    socket.on("data", onData);
    if (options?.sendImmediately) {
      onConnect();
    } else {
      socket.on("connect", onConnect);
    }
  });
}

export function openAwgTunnelSocket(ip: string, port: number): Promise<Socket> {
  const config = agentConfig();
  if (!config) {
    return Promise.reject(new Error("Клиент AmneziaWG не настроен в окружении"));
  }
  if (!isSafeProbeHost(ip)) {
    return Promise.reject(new Error("Некорректный адрес узла"));
  }
  const proxy = new URL(config.url);
  const proxyPort = Number(proxy.port || 80);
  const target = formatConnectTarget(ip, port);
  const socket = connect(proxyPort, proxy.hostname);
  return negotiateAwgConnect(socket, target, config.token);
}

