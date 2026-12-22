import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";
import { tempDir } from "./helpers.js";
import { codexProbe } from "../src/hub/app-server.js";
import { videoPluginStatus, hasVideoPlugin } from "../src/hub/plugins.js";
import { Hub } from "../src/hub/store.js";
import { route } from "../src/hub/accounts.js";

test("local plugin inventory beats stale cache and excludes disabled or uninstalled video tools", async (t) => {
  const home = await tempDir(t, "video-plugin-inventory-");
  const dir = path.join(
    home,
    "plugins",
    "cache",
    "openai-curated-remote",
    "video-tool",
    "0.3.6",
    "skills",
    "video-understanding",
  );
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), "cached");
  const installed = {
    id: "video-tool@openai-curated-remote",
    enabled: true,
    installed: true,
    availability: "AVAILABLE",
  };
  const inventory = (row) => ({ marketplaces: [{ plugins: [row] }], marketplaceLoadErrors: [] });
  assert.equal(videoPluginStatus(inventory(installed)), true);
  for (const patch of [
    { enabled: false },
    { installed: false },
    { availability: "DISABLED_BY_ADMIN" },
    { disabledReason: "policy" },
  ]) {
    const result = await hasVideoPlugin(home, home, undefined, async (cwd, method) => {
      assert.equal(method, "plugin/installed");
      assert.equal(cwd, home);
      return inventory({ ...installed, ...patch });
    });
    assert.equal(result, false);
  }
  assert.equal(videoPluginStatus({ installed: [], available: [installed] }), false);
  assert.equal(videoPluginStatus({ installed: [{ pluginId: installed.id, enabled: true }] }), true);
  assert.equal(videoPluginStatus({ plugins: [{ name: "video-tool", enabled: false }] }), false);
  assert.equal(videoPluginStatus([{ name: "video-tool-extra" }]), false);
  assert.equal(
    videoPluginStatus({ marketplaces: [], marketplaceLoadErrors: [{ message: "unavailable" }] }),
    null,
  );
  assert.equal(videoPluginStatus({ marketplaces: [{}] }), null);
  assert.equal(videoPluginStatus({ installed: [{}] }), null);
  assert.equal(
    await hasVideoPlugin(home, home, undefined, () => {
      throw Error("old cli");
    }),
    true,
  );
  assert.throws(() => codexProbe(home, "plugin/install"), /Unknown Codex probe/);
  await assert.rejects(hasVideoPlugin(home, home, AbortSignal.abort()), { name: "AbortError" });
});

test("controllers ignore dead owners and the activity log counts legacy success:false as a failure", async (t) => {
  const home = await tempDir(t, "hub-inactive-owner-");
  const db = new Hub(home);
  try {
    const pid = Number(
      execFileSync(process.execPath, ["-e", "console.log(process.pid)"], {
        encoding: "utf8",
        windowsHide: true,
      }).trim(),
    );
    const a = db.add({ id: "grok-a", provider: "grok" });
    db.db
      .prepare("INSERT INTO lease VALUES(?,?,?,?)")
      .run("request:orphan", "owner", pid, Date.now() + 120000);
    db.db
      .prepare(
        "INSERT INTO job(nonce,kind,accountId,state,fingerprint,owner,started,deadline) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run("mock", "image", a.id, "running", "mock", pid, Date.now(), Date.now() + 120000);
    const first = db.snapshot();
    assert.equal(first.running, 0);
    assert.equal(first.jobs[0].state, "unknown");
    assert.ok(!("owner" in first.jobs[0]));
    await route(db, { provider: "grok", check: async () => "ready" }, async () => ({ success: false }));
    assert.equal(db.snapshot().recent[0].status, "error");
    assert.equal(db.snapshot().stats[0].succeeded, 0);
  } finally {
    db.close();
  }
});
