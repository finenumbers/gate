import assert from "node:assert/strict";
import { test } from "node:test";

import { shouldRunInProcessPoller } from "./poller-mode";

const env = process.env as Record<string, string | undefined>;

test("production stays silent unless GATE_RUN_POLLER=1", () => {
  const previousEnv = env.NODE_ENV;
  const previousFlag = env.GATE_RUN_POLLER;
  env.NODE_ENV = "production";
  delete env.GATE_RUN_POLLER;
  assert.equal(shouldRunInProcessPoller(), false);
  env.GATE_RUN_POLLER = "1";
  assert.equal(shouldRunInProcessPoller(), true);
  env.GATE_RUN_POLLER = "0";
  assert.equal(shouldRunInProcessPoller(), false);
  if (previousEnv === undefined) {
    delete env.NODE_ENV;
  } else {
    env.NODE_ENV = previousEnv;
  }
  if (previousFlag === undefined) {
    delete env.GATE_RUN_POLLER;
  } else {
    env.GATE_RUN_POLLER = previousFlag;
  }
});

test("development starts the in-process poller by default", () => {
  const previousEnv = env.NODE_ENV;
  const previousFlag = env.GATE_RUN_POLLER;
  env.NODE_ENV = "development";
  delete env.GATE_RUN_POLLER;
  assert.equal(shouldRunInProcessPoller(), true);
  if (previousEnv === undefined) {
    delete env.NODE_ENV;
  } else {
    env.NODE_ENV = previousEnv;
  }
  if (previousFlag === undefined) {
    delete env.GATE_RUN_POLLER;
  } else {
    env.GATE_RUN_POLLER = previousFlag;
  }
});
