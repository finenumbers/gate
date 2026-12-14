import { isIP } from "node:net";

import { isPublicIp } from "@/lib/net/ip-classify";

const BLOCKED_NAMES = new Set(["localhost", "localhost.localdomain", "metadata.google.internal"]);

/** Public hostnames and public IPs only. Private and CGNAT literals stay inside the app. */
export function canQueryBlockCheckHost(host: string): boolean {
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253 || /\s/.test(trimmed) || trimmed.includes("%")) {
    return false;
  }

  const normalized = trimmed.toLowerCase();
  if (BLOCKED_NAMES.has(normalized)) {
    return false;
  }

  if (isIP(trimmed) !== 0) {
    return isPublicIp(trimmed);
  }

  if (trimmed.includes(":")) {
    return false;
  }

  if (!/^[a-z0-9.-]+$/i.test(trimmed) || trimmed.startsWith("-") || trimmed.endsWith(".")) {
    return false;
  }

  if (normalized.endsWith(".local") || normalized.endsWith(".internal") || normalized.includes("..")) {
    return false;
  }

  return true;
}

export function blockCheckHostKey(host: string): string {
  return host.trim().toLowerCase();
}
