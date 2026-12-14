import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { test } from "node:test";

import { negotiateAwgConnect } from "@/lib/awg/agent-client";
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
  assert.equal(parseConnectTarget(" 1.2.3.4:22"), null);
  assert.equal(parseConnectTarget("1.2.3.4 :22"), null);
  assert.equal(parseConnectTarget("1.2.3.4:22 "), null);
  assert.equal(parseConnectTarget("[ 2001:db8::1 ]:22"), null);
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

test("negotiateAwgConnect pauses stream so coalesced binary SSH bytes are preserved for later consumer", async () => {
  const written: Buffer[] = [];
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      written.push(Buffer.from(chunk));
      callback();
    },
  });
  const binary = Buffer.from([0x00, 0xff, 0xfe, 0x80]);
  const handshake = negotiateAwgConnect(stream, "[2001:db8::1]:22", "tok", { sendImmediately: true });
  stream.push(Buffer.concat([Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"), binary]));

  const ready = await handshake;
  // Simulate ssh2 attaching its data listener in a later microtask (cryptoInit.then)
  await Promise.resolve();
  assert.equal(ready.isPaused(), true);

  const received: Buffer[] = [];
  ready.on("data", (chunk: Buffer) => {
    received.push(Buffer.from(chunk));
  });
  ready.resume();
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(Buffer.concat(written).toString("utf8"), /^CONNECT \[2001:db8::1\]:22 HTTP\/1\.1\r\n/);
  assert.deepEqual(Buffer.concat(received), binary);
});
