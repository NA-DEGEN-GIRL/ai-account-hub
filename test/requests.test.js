import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  buildTmuxArgv, headlessAsk, listProviders, resolveEffort, resolveModel, pruneState, writeInputFile
} from "../src/core.js";
import { finishRequest, getRequest, listRequests, reserveRequest } from "../src/history.js";
import { installFakeClis, tempDir } from "./helpers.js";

test("provider-specific effort is explicit on native headless and persistent commands", async (t) => {
  const stateDir = await tempDir(t, "router-effort-");
  await installFakeClis(t);
  for (const { id, effortLevels } of listProviders()) {
    assert.ok(effortLevels.includes("high"));
    const expected = id === "codex" ? ["-c", "model_reasoning_effort=high"] :
      [["grok", "muse"].includes(id) ? "--reasoning-effort" : "--effort", "high"];
    assert.deepEqual(buildTmuxArgv(id, undefined, stateDir, "high").slice(-2), expected);
    const result = await headlessAsk({
      stateDir, provider: id, effort: "high", cwd: process.cwd(), markdown: "SAY: ready", timeoutMs: 60000
    });
    assert.equal(result.answer, "ready");
    assert.deepEqual(id === "codex" ? result.args.slice(-3, -1) : result.args.slice(-2), expected);
    assert.equal(result.effort, "high");
    assert.equal(result.confirmedModel, null);
  }
  assert.throws(() => resolveEffort("claude", "ultra"), /Unsupported effort/);
  assert.throws(() => resolveEffort("agy", "low", resolveModel("agy", "gemini-4-neon-xhigh")), /conflicts/);
  const history = await listRequests({ stateDir, mode: "headless", status: "completed", limit: 2 });
  assert.equal(history.total, 5);
  assert.equal(history.requests.length, 2);
});

test("late tmux waiters preserve terminal workspace receipts when the pane closes", async (t) => {
  const stateDir = await tempDir(t, "router-history-");
  const dir = path.join(stateDir, "requests", "claude");
  for (const status of ["partial", "blocked", "failed", "cancelled", "timed_out"]) {
    const nonce = "late-wait-" + status;
    const record = await reserveRequest(dir, {
      provider: "claude", mode: "tmux", sessionName: "guard", permissions: "workspace", nonce
    });
    const toolCalls = [{ tool: "workspace_write", status: "completed" }];
    await finishRequest(dir, record, { status, toolCalls });
    for (const late of [{ sessionEnded: true }, { completed: true }, { status: "awaiting_approval" }]) {
      await finishRequest(dir, record, late);
      const saved = await getRequest(dir, nonce);
      assert.equal(saved.status, status);
      assert.deepEqual(saved.toolCalls, toolCalls);
      assert.equal(saved.toolSummary.workspace_write.completed, 1);
    }
  }
});

test("legacy artifacts and cross-mode reservations reject overwrites before a provider runs", async (t) => {
  const stateDir = await tempDir(t, "router-legacy-");
  const dir = path.join(stateDir, "requests", "claude");
  const nonce = "legacy-1";
  const metadata = { provider: "claude", mode: "tmux", nonce, sessionName: "guard" };
  const answer = path.join(stateDir, "responses", "claude", nonce + ".response.md");
  await fs.mkdir(path.dirname(answer), { recursive: true });
  await fs.writeFile(answer, "keep me");
  await assert.rejects(reserveRequest(dir, metadata), (error) => error.details.code === "NONCE_IN_USE");
  assert.equal(await fs.readFile(answer, "utf8"), "keep me");
  const other = "reserved-1";
  await reserveRequest(dir, { ...metadata, nonce: other });
  const source = await writeInputFile({ stateDir, markdown: "first", provider: "claude", filename: "ask.md" });
  await assert.rejects(headlessAsk({
    stateDir, nonce: other, provider: "claude", cwd: process.cwd(), markdown: "second", filename: "ask.md"
  }), (error) => error.details.code === "NONCE_IN_USE");
  assert.equal(await fs.readFile(source.inputPath, "utf8"), "first");
  const meta = path.join(dir, other + ".meta.json");
  await fs.utimes(meta, 1, 1);
  await pruneState(stateDir, 14);
  assert.equal((await listRequests({ stateDir })).total, 0);
});
