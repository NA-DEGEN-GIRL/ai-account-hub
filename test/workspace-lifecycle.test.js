import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createAgentDirectory, removeAgentDirectory } from "../src/hub/workspace-lifecycle.js";
import { pruneState, summary } from "../src/history.js";
import { workspaceOutcome } from "../src/hub/workspace-agent.js";
import { IS_WINDOWS, tempDir } from "./helpers.js";

test("retention never ages out a live pane, then reclaims its orphan on exit", async (t) => {
  const state = await tempDir(t, "hub-pane-retention-");
  const parent = path.join(state, "workspace-agents");
  const source = new URL("../src/hub/workspace-lifecycle.js", import.meta.url);
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { createAgentDirectory } from ${JSON.stringify(source.href)};
     console.log(await createAgentDirectory(process.argv[1]));
     process.stdin.resume();`,
      parent,
    ],
    { windowsHide: true },
  );
  const closed = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    await closed;
  });
  const [data] = await Promise.race([
    once(child.stdout, "data"),
    closed.then(() => {
      throw Error("Fixture closed before creating an agent directory");
    }),
  ]);
  const base = data.toString().trim();
  assert.equal(path.relative(await fs.realpath(parent), await fs.realpath(path.dirname(base))), "");
  const token = path.join(base, "resume");
  await fs.writeFile(token, "fixture");
  await fs.utimes(token, 1, 1);
  await fs.utimes(base, 1, 1);
  assert.equal(await removeAgentDirectory(base), false);
  assert.deepEqual(await pruneState(state, 1), { removed: 0 });
  assert.equal(await fs.readFile(token, "utf8"), "fixture");
  // Even a recent session file must go when a dead owner cannot clean up.
  await fs.writeFile(path.join(base, "new"), "fixture");
  child.stdin.end();
  assert.equal((await closed)[0], 0);
  assert.deepEqual(await pruneState(state, 0), { removed: 0 });
  await fs.access(base);
  assert.deepEqual(await pruneState(state, 14), { removed: 1 });
  await assert.rejects(fs.access(base), { code: "ENOENT" });
});

test("cleanup is idempotent and does not follow a launcher or parent redirect", async (t) => {
  const state = await tempDir(t, "hub-pane-cleanup-");
  const parent = path.join(state, "workspace-agents");
  const base = await createAgentDirectory(parent);
  const outside = path.join(state, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "keep"), "fixture");
  await fs.symlink(outside, path.join(base, "alias"), IS_WINDOWS ? "junction" : "dir");
  assert.equal(await removeAgentDirectory(base), true);
  assert.equal(await removeAgentDirectory(base), true);
  assert.equal(await removeAgentDirectory(outside), false);
  await fs.symlink(outside, base, IS_WINDOWS ? "junction" : "dir");
  assert.equal(await removeAgentDirectory(base), false);
  await pruneState(state, 1);
  assert.ok((await fs.lstat(base)).isSymbolicLink());
  const redirected = path.join(state, "other", "workspace-agents");
  await fs.mkdir(path.dirname(redirected));
  await fs.symlink(parent, redirected, IS_WINDOWS ? "junction" : "dir");
  await assert.rejects(createAgentDirectory(redirected));
  assert.equal(await removeAgentDirectory(path.join(redirected, path.basename(base))), false);
  assert.equal(await fs.readFile(path.join(outside, "keep"), "utf8"), "fixture");
});

test("unmarked launchers keep the old retention window and unknown directories stay untouched", async (t) => {
  const state = await tempDir(t, "hub-legacy-retention-");
  const parent = path.join(state, "workspace-agents");
  const legacy = path.join(parent, "agent-ABC123");
  const other = path.join(parent, "unrelated");
  for (const dir of [legacy, other]) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "old"), "fixture");
    await fs.utimes(path.join(dir, "old"), 1, 1);
    await fs.writeFile(path.join(dir, "new"), "fixture");
  }
  assert.deepEqual(await pruneState(state, 14), { removed: 1 });
  assert.deepEqual(await fs.readdir(legacy), ["new"]);
  assert.deepEqual((await fs.readdir(other)).sort(), ["new", "old"]);
});

test("a temporary cleanup error is visible without changing a successful tool outcome", () => {
  const out = workspaceOutcome({ code: 0, cleanupPending: true, toolCalls: [] });
  assert.equal(out.success, true);
  assert.equal(out.cleanupPending, true);
  assert.equal(summary(out).cleanupPending, true);
});
