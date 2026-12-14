import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

import { AWG_CONF_MAX_BYTES } from "@/lib/awg/conf";
import { parseConnectTarget } from "@/lib/awg/connect";
import { bearerMatches } from "@/lib/docker/bearer";
import { isSafeProbeHost } from "@/lib/net/probe-host";
import { AwgTunnel } from "@/awg-agent/tunnel";

const PORT = 8091;

function sendJson(response: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("too_large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function authorized(request: IncomingMessage, token: string): boolean {
  const proxy = request.headers["proxy-authorization"];
  const header = Array.isArray(proxy) ? proxy[0] : proxy;
  return bearerMatches(request.headers.authorization, token) || bearerMatches(header, token);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const raw = await readBody(request, AWG_CONF_MAX_BYTES + 1024);
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Некорректный запрос");
  }
}

function hostFromBody(body: unknown): string {
  const host = body && typeof body === "object" && "host" in body ? (body as { host?: unknown }).host : null;
  if (typeof host !== "string" || !isSafeProbeHost(host.trim())) {
    throw new Error("Некорректный адрес узла");
  }
  return host.trim();
}

function portFromBody(body: unknown): number {
  const port = body && typeof body === "object" && "port" in body ? (body as { port?: unknown }).port : null;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Некорректный порт");
  }
  return port;
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function handleConnect(request: IncomingMessage, socket: Duplex, head: Buffer, tunnel: AwgTunnel, token: string) {
  if (!authorized(request, token)) {
    socket.on("error", () => {});
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  const parsed = parseConnectTarget(request.url ?? "");
  if (!parsed || !tunnel.hasRoute(parsed.host)) {
    socket.on("error", () => {});
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  const upstream = connect({ host: parsed.host, port: parsed.port, timeout: 10_000 });
  let established = false;
  let closed = false;
  const teardown = () => {
    if (closed) {
      return;
    }
    closed = true;
    upstream.destroy();
    socket.destroy();
  };
  const failBeforeConnect = () => {
    if (established || closed) {
      return;
    }
    closed = true;
    upstream.destroy();
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  };
  socket.on("error", teardown);
  socket.on("close", teardown);
  upstream.on("timeout", failBeforeConnect);
  upstream.on("error", () => {
    if (!established) {
      failBeforeConnect();
      return;
    }
    teardown();
  });
  upstream.on("close", () => {
    if (!established) {
      failBeforeConnect();
      return;
    }
    teardown();
  });
  upstream.once("connect", () => {
    if (closed) {
      upstream.destroy();
      return;
    }
    established = true;
    upstream.setTimeout(0);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) {
      upstream.write(head);
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
}

async function versionLabel(): Promise<string> {
  const pinned = process.env.AWG_GO_VERSION?.trim();
  if (pinned) {
    return `amneziawg-go ${pinned}`;
  }
  return "amneziawg-go";
}

function main() {
  const token = process.env.GATE_AWG_TOKEN?.trim();
  if (!token) {
    console.error("[awg] GATE_AWG_TOKEN is required");
    process.exit(1);
  }

  void versionLabel().then((version) => {
    const tunnel = new AwgTunnel(version);
    const server = createServer((request, response) => {
      const url = request.url?.split("?")[0];
      if (request.method === "GET" && url === "/health") {
        sendJson(response, 200, { ok: true });
        return;
      }
      if (!authorized(request, token)) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      void (async () => {
        try {
          if (request.method === "GET" && url === "/v1/status") {
            sendJson(response, 200, await tunnel.exclusive(() => tunnel.status()));
            return;
          }
          if (request.method === "POST" && url === "/v1/config") {
            const body = (await readJson(request)) as { conf?: unknown };
            if (typeof body.conf !== "string") {
              sendJson(response, 400, { error: "Нужен текст конфига AmneziaWG" });
              return;
            }
            const status = await tunnel.exclusive(async () => {
              await tunnel.apply(body.conf as string);
              return tunnel.status();
            });
            sendJson(response, 200, status);
            return;
          }
          if (request.method === "DELETE" && url === "/v1/config") {
            await tunnel.exclusive(() => tunnel.clear());
            sendJson(response, 200, { ok: true });
            return;
          }
          if (request.method === "GET" && url === "/v1/routes") {
            sendJson(response, 200, await tunnel.exclusive(() => tunnel.listRoutes()));
            return;
          }
          if (request.method === "PUT" && url === "/v1/routes") {
            const body = (await readJson(request)) as { hosts?: unknown };
            const hosts = Array.isArray(body.hosts) ? body.hosts.filter((host): host is string => typeof host === "string") : null;
            if (!hosts || hosts.some((host) => !isSafeProbeHost(host.trim()))) {
              sendJson(response, 400, { error: "Некорректный список узлов" });
              return;
            }
            const result = await tunnel.exclusive(() => tunnel.replaceRoutes(hosts.map((host) => host.trim())));
            sendJson(response, 200, { hosts: result });
            return;
          }
          if (request.method === "POST" && url === "/v1/prepare") {
            const body = await readJson(request);
            const ip = await tunnel.exclusive(() => tunnel.prepare(hostFromBody(body)));
            sendJson(response, 200, { ip });
            return;
          }
          if (request.method === "POST" && url === "/v1/tcp-check") {
            const body = await readJson(request);
            const ip = await tunnel.exclusive(() => tunnel.tcpCheck(hostFromBody(body), portFromBody(body)));
            sendJson(response, 200, { ip });
            return;
          }
          if (request.method === "POST" && url === "/v1/icmp") {
            const body = await readJson(request);
            const ip = await tunnel.exclusive(() => tunnel.prepare(hostFromBody(body)));
            const rttMs = await tunnel.pingPrepared(ip);
            sendJson(response, 200, { rttMs });
            return;
          }
          sendJson(response, 404, { error: "not_found" });
        } catch (error) {
          const text = message(error, "Ошибка AmneziaWG");
          const status = text === "too_large" ? 413 : 422;
          sendJson(response, status, { error: text === "too_large" ? "Файл конфига больше 16 КБ" : text });
        }
      })();
    });

    server.on("connect", (request, socket, head) => {
      handleConnect(request, socket, head, tunnel, token);
    });
    server.listen(PORT, "0.0.0.0", () => {
      console.info(`[awg] listening on ${PORT}`);
    });

    let shuttingDown = false;
    const shutdown = (signal: string) => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      console.info(`[awg] stopping (${signal})`);
      const failsafe = setTimeout(() => process.exit(0), 5_000);
      failsafe.unref();
      server.close();
      server.closeAllConnections?.();
      void tunnel.shutdown().finally(() => {
        clearTimeout(failsafe);
        process.exit(0);
      });
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  });
}

main();
