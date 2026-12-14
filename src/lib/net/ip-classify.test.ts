import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ipInCidr,
  ipv4ToInt,
  ipv6ToBigInt,
  isLoopbackIp,
  isPrivateOrReservedIp,
  isPublicIp,
  sameIp,
} from "@/lib/net/ip-classify";

test("isPublicIp rejects unspecified, loopback, link-local, mapped IPv4, CGNAT, and multicast", () => {
  assert.equal(isPublicIp("::"), false);
  assert.equal(isPublicIp("0:0:0:0:0:0:0:1"), false);
  assert.equal(isPublicIp("::1"), false);
  assert.equal(isPublicIp("fe80::1"), false);
  assert.equal(isPublicIp("fe81::1"), false);
  assert.equal(isPublicIp("febf::1"), false);
  assert.equal(isPublicIp("fc00::1"), false);
  assert.equal(isPublicIp("fd12::1"), false);
  assert.equal(isPublicIp("ff02::1"), false);
  assert.equal(isPublicIp("::ffff:7f00:1"), false);
  assert.equal(isPublicIp("::ffff:127.0.0.1"), false);
  assert.equal(isPublicIp("::ffff:a00:1"), false);
  assert.equal(isPublicIp("100.64.0.1"), false);
  assert.equal(isPublicIp("100.127.255.254"), false);
  assert.equal(isPublicIp("0.0.0.0"), false);
  assert.equal(isPublicIp("224.0.0.1"), false);
});

test("isPublicIp accepts global unicast including fc::1 (00fc::1) and mapped public IPv4", () => {
  assert.equal(isPublicIp("fc::1"), true);
  assert.equal(isPublicIp("2606:4700:4700::1111"), true);
  assert.equal(isPublicIp("2001:4860:4860::8888"), true);
  assert.equal(isPublicIp("8.8.8.8"), true);
  assert.equal(isPublicIp("::ffff:8.8.8.8"), true);
  assert.equal(isPublicIp("::ffff:0808:0808"), true);
});

test("isLoopbackIp matches all IPv4, IPv6, and IPv4-mapped loopback forms", () => {
  assert.equal(isLoopbackIp("127.0.0.1"), true);
  assert.equal(isLoopbackIp("127.255.255.254"), true);
  assert.equal(isLoopbackIp("::1"), true);
  assert.equal(isLoopbackIp("0:0:0:0:0:0:0:1"), true);
  assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackIp("::ffff:7f00:1"), true);
  assert.equal(isLoopbackIp("8.8.8.8"), false);
  assert.equal(isLoopbackIp("2606:4700:4700::1111"), false);
});

test("canonical helpers compare and match CIDRs accurately", () => {
  assert.equal(ipv4ToInt("1.2.3.4"), 0x01020304);
  assert.equal(ipv6ToBigInt("::1"), 1n);
  assert.equal(sameIp("2001:db8::1", "2001:0db8:0:0:0:0:0:1"), true);
  assert.equal(ipInCidr("100.64.0.1", "100.64.0.0/10"), true);
  assert.equal(isPrivateOrReservedIp("100.64.0.1"), true);
  assert.equal(isPrivateOrReservedIp("not-an-ip"), false);
});
