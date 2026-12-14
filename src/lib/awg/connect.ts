import { isIP } from "node:net";

import { isSafeProbeHost } from "@/lib/net/probe-host";

const HTTP_HEAD_END = Buffer.from("\r\n\r\n");

export function parseConnectTarget(target: string): { host: string; port: number } | null {
  if (!target || target !== target.trim()) {
    return null;
  }
  let host: string;
  let portText: string;

  if (target.startsWith("[")) {
    const close = target.indexOf("]");
    if (close < 2 || target[close + 1] !== ":") {
      return null;
    }
    host = target.slice(1, close);
    portText = target.slice(close + 2);
    if (host !== host.trim() || isIP(host) !== 6) {
      return null;
    }
  } else {
    if (target.includes("[") || target.includes("]")) {
      return null;
    }
    const idx = target.lastIndexOf(":");
    if (idx <= 0) {
      return null;
    }
    host = target.slice(0, idx);
    portText = target.slice(idx + 1);
    if (host !== host.trim() || host.includes(":")) {
      return null;
    }
  }

  if (!/^\d+$/.test(portText)) {
    return null;
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !isSafeProbeHost(host)) {
    return null;
  }
  return { host, port };
}

export function formatConnectTarget(host: string, port: number): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

export function splitHttpHead(buffer: Buffer): { head: string; rest: Buffer } | null {
  const split = buffer.indexOf(HTTP_HEAD_END);
  if (split < 0) {
    return null;
  }
  return {
    head: buffer.subarray(0, split).toString("utf8"),
    rest: Buffer.from(buffer.subarray(split + HTTP_HEAD_END.length)),
  };
}
