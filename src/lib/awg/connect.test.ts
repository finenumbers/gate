import assert from "node:assert/strict";
import { test } from "node:test";

import { formatConnectTarget, parseConnectTarget, splitHttpHead } from "@/lib/awg/connect";

test("parseConnectTarget parses IPv4, bracketed IPv6, and hostnames", () => {
  assert.deepEqual(parseConnectTarget("1.2.3.4:22"), { host: "1.2.3.4", port: 22 });
  assert.deepEqual(parseConnectTarget("[2001:db8::1]:22"), { host: "2001:db8::1", port: 22 });
  assert.deepEqual(parseConnectTarget("vpn.example.com:443"), { host: "vpn.example.com", port: 443 });
});

test("parseConnectTarget rejects unbracketed IPv6, invalid ports, and unsafe hosts", () => {
  assert.equal(parseConnectTarget("2001:db8::1:22"), null);
  assert.equal(parseConnectTarget("[1.2.3.4]:22"), null);
  assert.equal(parseConnectTarget("[2001:db8::1]"), null);
  assert.equal(parseConnectTarget("1.2.3.4:0"), null);
  assert.equal(parseConnectTarget("1.2.3.4:65536"), null);
  assert.equal(parseConnectTarget("1.2.3.4:abc"), null);
  assert.equal(parseConnectTarget("-bad:22"), null);
  assert.equal(parseConnectTarget("host;rm:22"), null);
  assert.equal(parseConnectTarget(""), null);
});

test("formatConnectTarget brackets IPv6 literals only", () => {
  assert.equal(formatConnectTarget("2001:db8::1", 22), "[2001:db8::1]:22");
  assert.equal(formatConnectTarget("1.2.3.4", 22), "1.2.3.4:22");
  assert.equal(formatConnectTarget("vpn.example.com", 2222), "vpn.example.com:2222");
});

test("splitHttpHead preserves raw binary bytes after CRLFCRLF", () => {
  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
  const packet = Buffer.concat([Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"), binary]);
  const split = splitHttpHead(packet);
  assert.ok(split);
  assert.equal(split.head, "HTTP/1.1 200 Connection Established");
  assert.deepEqual(split.rest, binary);
  assert.equal(splitHttpHead(Buffer.from("HTTP/1.1 200 OK\r\n")), null);
});
