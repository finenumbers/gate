import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import type { Client } from "ssh2";

import { SshClient } from "./client";

class FakeSsh2Client extends EventEmitter {
  connectCalls = 0;
  ended = false;

  connect() {
    this.connectCalls += 1;
    return this;
  }

  end() {
    this.ended = true;
    return this;
  }
}

const baseConfig = {
  host: "198.51.100.10",
  port: 22,
  username: "root",
  password: "secret",
};

test("SshClient.connect rejects immediately when close fires before ready", async () => {
  const raw = new FakeSsh2Client();
  const client = new SshClient(raw as unknown as Client);

  const pending = client.connect(baseConfig);
  raw.emit("close");

  await assert.rejects(pending, /SSH-соединение закрыто до завершения рукопожатия/);
  assert.equal(client.isAlive(), false);
});

test("SshClient.connect preserves original error when error fires before close", async () => {
  const raw = new FakeSsh2Client();
  const client = new SshClient(raw as unknown as Client);

  const pending = client.connect(baseConfig);
  raw.emit("error", new Error("ECONNREFUSED"));
  raw.emit("close");

  await assert.rejects(pending, /ECONNREFUSED/);
  assert.equal(client.isAlive(), false);
});

test("SshClient.connect resolves on ready and marks dead on later close", async () => {
  const raw = new FakeSsh2Client();
  const client = new SshClient(raw as unknown as Client);

  const pending = client.connect(baseConfig);
  raw.emit("ready");

  const result = await pending;
  assert.deepEqual(result, { hostKeyFingerprint: null });
  assert.equal(client.isAlive(), true);

  raw.emit("close");
  assert.equal(client.isAlive(), false);
});
