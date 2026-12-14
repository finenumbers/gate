import assert from "node:assert/strict";
import { test } from "node:test";

import { isPruneDue, shouldEnqueueServerPoll } from "@/server/poller-runtime";

test("isPruneDue runs once per hour and never fires twice back-to-back", () => {
  const hour = 3_600_000;
  assert.equal(isPruneDue(0, hour), true);
  assert.equal(isPruneDue(hour, hour + 15_000), false);
  assert.equal(isPruneDue(hour, hour + hour - 1), false);
  assert.equal(isPruneDue(hour, hour + hour), true);
});

test("shouldEnqueueServerPoll skips servers with queued or running work", () => {
  assert.equal(shouldEnqueueServerPoll(0, 0), true);
  assert.equal(shouldEnqueueServerPoll(1, 0), false);
  assert.equal(shouldEnqueueServerPoll(0, 1), false);
  assert.equal(shouldEnqueueServerPoll(2, 1), false);
});
