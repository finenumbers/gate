import assert from "node:assert/strict";
import { test } from "node:test";

import { sshAuthSchema, sshAuthUpdateSchema, sshUpdateBlockReason, sshUpdateRequiresSecret } from "./identity";

test("local docker servers have no SSH settings", () => {
  assert.equal(sshUpdateBlockReason("LOCAL_DOCKER"), "У локального сервера нет SSH-доступа");
  assert.equal(sshUpdateBlockReason("SSH"), null);
});

test("username-only update keeps the stored SSH method", () => {
  assert.equal(sshUpdateRequiresSecret("PASSWORD", "PASSWORD", false), false);
  assert.equal(sshUpdateRequiresSecret("PRIVATE_KEY", "PRIVATE_KEY", false), false);
});

test("changing SSH method without a new secret is rejected", () => {
  assert.equal(sshUpdateRequiresSecret("PASSWORD", "PRIVATE_KEY", false), true);
  assert.equal(sshUpdateRequiresSecret("PRIVATE_KEY", "PASSWORD", false), true);
});

test("new secret may change the SSH method", () => {
  assert.equal(sshUpdateRequiresSecret("PASSWORD", "PRIVATE_KEY", true), false);
  assert.equal(sshUpdateRequiresSecret("PRIVATE_KEY", "PASSWORD", true), false);
});

test("trims SSH username and rejects whitespace-only username", () => {
  const blankCreate = sshAuthSchema.safeParse({
    username: "   ",
    authMethod: "PASSWORD",
    password: "secret",
  });
  assert.equal(blankCreate.success, false);

  const blankUpdate = sshAuthUpdateSchema.safeParse({
    username: "   ",
    authMethod: "PASSWORD",
  });
  assert.equal(blankUpdate.success, false);

  const trimmed = sshAuthUpdateSchema.safeParse({
    username: "  root  ",
    authMethod: "PASSWORD",
  });
  assert.equal(trimmed.success, true);
  if (trimmed.success) {
    assert.equal(trimmed.data.username, "root");
  }
});

test("rejects passphrase-only update without privateKey", () => {
  const parsed = sshAuthUpdateSchema.safeParse({
    username: "root",
    authMethod: "PRIVATE_KEY_WITH_PASSPHRASE",
    passphrase: "new-passphrase",
  });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    assert.equal(parsed.error.issues[0]?.message, "Укажите закрытый ключ вместе с новым паролем ключа");
  }
});
