import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { acquire } from "../src/hub/locks.js";
import { fixture } from "./local-fixture.js";
import { fileURLToPath } from "node:url";
import { Hub } from "../src/hub/store.js";
import { withAccount } from "../src/hub/context.js";
import { performJob } from "../src/hub/jobs.js";
import { tempDir } from "./helpers.js";

test("CLI accepts prior and current call IDs, publishes only current IDs and preserves stored references", async (t) => {
  const home = await tempDir(t, "call-id-cli-");
  const bin = fileURLToPath(new URL("../bin/ai-account-hub.js", import.meta.url));
  const run = (...args) => {
    const result = spawnSync(process.execPath, [bin, "--home", home, ...args], {
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
      input: "{}",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /private@example|alias/);
    return JSON.parse(result.stdout);
  };
  const hub = new Hub(home);
  try {
    const a = hub.add({ id: "local", provider: "codex", alias: "private@example.com" });
    hub.event(a.id, "analysis", "ok");
    await withAccount(hub, a, () => performJob("analysis", "test", "hash", 1000, () => ({})));
    hub.setNames(a.id, { callId: "previous" });
    hub.setNames(a.id, { callId: "active" });
    assert.equal(run("init").accounts[0].id, "active");
    assert.equal(run("accounts")[0].id, "active");
    assert.equal(run("disable", "previous").id, "active");
    assert.equal(hub.get(a.id).enabled, false);
    assert.equal(run("enable", "active").enabled, true);
    assert.equal(run("priority", "local", "7").id, "active");
    assert.equal(hub.get(a.id).priority, 7);
    assert.equal(run("add", "codex", "other").id, "other");
    assert.deepEqual(run("route", "codex", "analysis", "other", "previous").order, ["other", "active"]);
    assert.deepEqual(hub.routes()[0].order, ["other", "local"]);
    const status = run("status");
    assert.equal(status.accounts[0].id, "active");
    assert.deepEqual(status.routes[0].order, ["other", "active"]);
    for (const key of ["jobs", "stats", "recent"]) {
      assert.equal(status[key][0].accountId, "active");
      assert.equal(hub.snapshot()[key][0].accountId, "local");
    }
    assert.equal(run("call", "hub_accounts").accounts[0].id, "active");
    hub.setRoute({ provider: "codex", purpose: "chat", order: [], excludeAll: true });
    assert.deepEqual(run("add", "codex", "replacement").excludedPurposes, ["chat"]);
  } finally {
    hub.close();
  }
});

test("bulk CLI probing reports a busy login alongside healthy accounts", async (t) => {
  const { hub, add } = await fixture(t);
  hub.add({ id: "locked", provider: "codex" });
  await add("available", "model");
  const unlock = acquire(hub, "auth:locked");
  try {
    const bin = fileURLToPath(new URL("../bin/ai-account-hub.js", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [bin, "--home", hub.home, "probe"], {
      encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    const rows = JSON.parse(stdout);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.id === "locked").status, "busy");
    assert.equal(rows.find((row) => row.id === "available").status, "ready");
  } finally {
    unlock();
  }
});
