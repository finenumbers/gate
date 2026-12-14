import assert from "node:assert/strict";
import { test } from "node:test";

import { ICMP_PING_ATTEMPTS } from "@/server/poll-defaults";

import { lowestRespondingRtt, mergeKernelRouteSnapshots, rttFromAgentPing } from "./tunnel";

test("mergeKernelRouteSnapshots merges IPv4 and IPv6 routes and checks truncation", () => {
  const merged = mergeKernelRouteSnapshots(
    { code: 0, stdout: "203.0.113.10 dev awg0 scope link\n", truncated: false },
    { code: 0, stdout: "2001:db8::5 dev awg0 metric 1024\n", truncated: false },
  );
  assert.equal(merged.ok, true);
  if (merged.ok) {
    assert.deepEqual(
      merged.routes.map((route) => route.ip),
      ["203.0.113.10", "2001:db8::5"],
    );
  }

  const v6Disabled = mergeKernelRouteSnapshots(
    { code: 0, stdout: "203.0.113.10 dev awg0 scope link\n", truncated: false },
    { code: 2, stdout: "", truncated: false },
    false,
  );
  assert.equal(v6Disabled.ok, true);

  const v6RequiredFailed = mergeKernelRouteSnapshots(
    { code: 0, stdout: "203.0.113.10 dev awg0 scope link\n", truncated: false },
    { code: 2, stdout: "", truncated: false },
    true,
  );
  assert.equal(v6RequiredFailed.ok, false);

  const v6Truncated = mergeKernelRouteSnapshots(
    { code: 0, stdout: "203.0.113.10 dev awg0 scope link\n", truncated: false },
    { code: 0, stdout: "2001:db8::5 dev awg0 metric 1024\n", truncated: true },
  );
  assert.equal(v6Truncated.ok, false);
});

test("agent ping keeps a successful echo and drops a failed exit", () => {
  assert.equal(rttFromAgentPing(0, "64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=12.4 ms"), 12);
  assert.equal(rttFromAgentPing(1, "64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=12.4 ms"), null);
  assert.equal(rttFromAgentPing(0, ""), null);
});

test("lowestRespondingRtt keeps the best of three and still sends every echo", async () => {
  const replies = [40, null, 18];
  let calls = 0;
  const best = await lowestRespondingRtt(ICMP_PING_ATTEMPTS, async () => {
    const reply = replies[calls];
    calls += 1;
    return reply ?? null;
  });
  assert.equal(best, 18);
  assert.equal(calls, ICMP_PING_ATTEMPTS);
});

test("lowestRespondingRtt is empty only when every echo is silent", async () => {
  let calls = 0;
  const best = await lowestRespondingRtt(ICMP_PING_ATTEMPTS, async () => {
    calls += 1;
    return null;
  });
  assert.equal(best, null);
  assert.equal(calls, ICMP_PING_ATTEMPTS);
});
