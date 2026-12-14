import { isIP } from "node:net";

const IPV4_MAPPED_PREFIX = 0xffffn << 32n;
const IPV4_MAPPED_MASK = ~0xffffffffn & ((1n << 128n) - 1n);

export function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function ipv6ToBigInt(ip: string): bigint {
  let value = ip.toLowerCase();
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    const [a, b, c, d] = value
      .slice(lastColon + 1)
      .split(".")
      .map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    value = `${value.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = value.split("::");
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  const parts = [...head, ...Array.from({ length: Math.max(missing, 0) }, () => "0"), ...tail];
  return parts.reduce((acc, part) => (acc << 16n) + BigInt(Number.parseInt(part || "0", 16)), 0n);
}

export function sameIp(a: string, b: string): boolean {
  const kind = isIP(a);
  if (kind === 0 || kind !== isIP(b)) {
    return false;
  }
  if (kind === 4) {
    return ipv4ToInt(a) === ipv4ToInt(b);
  }
  return ipv6ToBigInt(a) === ipv6ToBigInt(b);
}

export function ipInCidr(ip: string, cidr: string): boolean {
  const parts = cidr.split("/");
  if (parts.length !== 2) {
    return false;
  }
  const [network, prefixRaw] = parts;
  const kind = isIP(ip);
  const netKind = network ? isIP(network) : 0;
  const prefix = Number(prefixRaw);
  const max = kind === 4 ? 32 : 128;
  if (kind === 0 || kind !== netKind || !Number.isInteger(prefix) || prefix < 0 || prefix > max) {
    return false;
  }
  if (kind === 4) {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (ipv4ToInt(ip) & mask) === (ipv4ToInt(network) & mask);
  }
  if (prefix === 0) {
    return true;
  }
  const shift = 128n - BigInt(prefix);
  return (ipv6ToBigInt(ip) >> shift) === (ipv6ToBigInt(network) >> shift);
}

function isIpv4LoopbackInt(ipInt: number): boolean {
  return (ipInt >>> 24) === 127;
}

function isIpv4PrivateOrReservedInt(ipInt: number): boolean {
  const a = ipInt >>> 24;
  const b = (ipInt >>> 16) & 0xff;
  if (a === 0 || a === 10 || a === 127 || a >= 224) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  return false;
}

function mappedIpv4Int(v6: bigint): number | null {
  if ((v6 & IPV4_MAPPED_MASK) === IPV4_MAPPED_PREFIX) {
    return Number(v6 & 0xffffffffn) >>> 0;
  }
  return null;
}

export function isLoopbackIp(ip: string): boolean {
  const trimmed = ip.trim();
  const kind = isIP(trimmed);
  if (kind === 4) {
    return isIpv4LoopbackInt(ipv4ToInt(trimmed));
  }
  if (kind === 6) {
    const v6 = ipv6ToBigInt(trimmed);
    if (v6 === 1n) {
      return true;
    }
    const mapped = mappedIpv4Int(v6);
    return mapped !== null && isIpv4LoopbackInt(mapped);
  }
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim();
  const kind = isIP(trimmed);
  if (kind === 4) {
    return isIpv4PrivateOrReservedInt(ipv4ToInt(trimmed));
  }
  if (kind === 6) {
    const v6 = ipv6ToBigInt(trimmed);
    if (v6 === 0n || v6 === 1n) {
      return true;
    }
    const mapped = mappedIpv4Int(v6);
    if (mapped !== null) {
      return isIpv4PrivateOrReservedInt(mapped);
    }
    // fc00::/7 (ULA)
    if (v6 >> 121n === 0x7en) {
      return true;
    }
    // fe80::/10 (link-local)
    if (v6 >> 118n === 0x3fan) {
      return true;
    }
    // ff00::/8 (multicast)
    if (v6 >> 120n === 0xffn) {
      return true;
    }
    return false;
  }
  return false;
}

export function isPublicIp(ip: string): boolean {
  const trimmed = ip.trim();
  return isIP(trimmed) !== 0 && !isPrivateOrReservedIp(trimmed);
}
