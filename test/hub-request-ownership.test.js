import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  waitForResponse,
  waitForStart,
  ensureSession,
  status,
  requestDirFor,
  sendInput,
  releaseSessionTurn,
  tmuxAsk,
} from "../src/core.js";
import { finishRequest, listRequests, reserveRequest } from "../src/history.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { Hub } from "../src/hub/store.js";
import { withAccount } from "../src/hub/context.js";
import { dispatch } from "../src/hub/dispatch.js";
import { pin, pinned } from "../src/hub/locks.js";
import { removeAccount } from "../src/hub/remove-account.js";
import { IS_WINDOWS, installFakeClis, npmShim, tempDir } from "./helpers.js";

async function setup(t) {
  const bin = await installFakeClis(t);
  let hub;
  t.after(() => hub?.close());
  hub = new Hub(await tempDir(t, "hub-owner-"));
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const log = path.join(__dirname, "inspection.log");
const target = process.argv.at(-1);
const args = process.argv.slice(2);
const has = value => args.includes(value);
if (has("-V")) { console.log("tmux 3.4"); process.exit(0); }
if (has("load-buffer") || has("delete-buffer")) process.exit(0);
if (has("=asklost:")) {
  const events = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  if (has("set-option")) console.log(args.join(" ").match(new RegExp("claude/[a-z0-9_-]+/[a-f0-9-]{36}"))[0]);
  else if (has("display-message")) console.log([
    "asklost", "0", "", "fake", "", "0", "", "", "", "1", ${JSON.stringify(requestDirFor("claude", hub.state))}, "scoped", "claude", "", "", "$1"
  ].join("\\t"));
  else if (has("paste-buffer")) fs.appendFileSync(log, "paste\\n");
  else if (has("send-keys")) fs.appendFileSync(log, "send\\n");
  else if (has("capture-pane")) console.log(events.includes("send") ? "CLAUDE_TMUX_STARTED:asklost-001" : events || "idle");
  process.exit(0);
}
if (has("=deadmenu:")) {
  if (has("display-message")) console.log([
    "deadmenu", "1", "7", "fake", "", "0", "", "", "", "1", ${JSON.stringify(requestDirFor("claude", hub.state))}, "scoped", "claude", "", "", "$2"
  ].join("\\t"));
  if (has("capture-pane")) {
    fs.appendFileSync(log, "read-dead\\n");
    console.log("❯ 1. Yes\\n  2. No");
  }
  process.exit(0);
}
if (has("=expired:")) {
  if (has("capture-pane")) console.log("idle");
  if (has("set-option")) fs.appendFileSync(log, "release\\n");
  else if (has("display-message")) console.log([
    "expired", "0", "", "fake", "", "0", "", "", "", "1", ${JSON.stringify(requestDirFor("claude", hub.state))}, "scoped", "claude", "",
    "claude/expired-001/00000000-0000-0000-0000-000000000000", "$1"
  ].join("\\t"));
  process.exit(0);
}
if (has("=refused:") && has("capture-pane")) fs.appendFileSync(log, "capture\\n");
const diagnostics = {
  "=gone": "can't find session: gone",
  "=noserver": "no server running on test",
  "=wrapper": "wrapper: no such file or directory",
  "=refused": "error connecting to stub (Connection refused)",
  "=ambiguous": "no sessions\\nPermission denied"
};
console.error(diagnostics[target] || "Permission denied");
process.exitCode = 1;
`;
  await fs.writeFile(path.join(bin, IS_WINDOWS ? "tmux.js" : "tmux"), script, { mode: 0o755 });
  if (IS_WINDOWS) await fs.writeFile(path.join(bin, "tmux.cmd"), npmShim("tmux.js"));
  return hub;
}

test("unconfirmed tmux exit preserves the pin on launch failure and failed kill", async (t) => {
  const hub = await setup(t);
  const keyRef = "HUB_KEY_TEST_TMUX_MOCK";
  process.env[keyRef] = "fixture-only";
  t.after(() => delete process.env[keyRef]);
  const a = hub.add({ id: "original", provider: "claude", mode: "key", keyRef });
  const args = { provider: a.provider, sessionName: "uncertain", account: a.id };
  await assert.rejects(
    dispatch(hub, "llm_tmux_send", args, {}, () => {
      throw Error("mock send failed");
    }),
    /mock send failed/,
  );
  assert.equal(pinned(hub, a.provider, args.sessionName), a.id);
  const managed = createServer(hub);
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tmux-test", version: "1" });
  await managed.connect(right);
  await client.connect(left);
  try {
    const result = await client.callTool({ name: "llm_tmux_kill", arguments: args }, undefined, {
      timeout: 180000,
    });
    assert.equal(result.isError, true);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.ok, false);
    assert.equal(body.status, "unknown");
    assert.equal(body.code, "TMUX_KILL_UNCONFIRMED");
    assert.equal(pinned(hub, a.provider, args.sessionName), a.id);
  } finally {
    await client.close();
    await managed.close();
  }
  for (const sessionName of ["wrapper", "refused", "ambiguous", "gone", "noserver"]) {
    pin(hub, a.provider, sessionName, a.id);
    const kill = dispatch(hub, "llm_tmux_kill", { ...args, sessionName }, {}, () => ({ killed: false }));
    const expected = ["gone", "noserver"].includes(sessionName) ? undefined : a.id;
    if (expected) await assert.rejects(kill, /confirm tmux session termination/);
    else assert.equal((await kill).killed, false);
    assert.equal(pinned(hub, a.provider, sessionName), expected, sessionName);
  }
});

test("tmux reads and request history are scoped to the registration, including after ID reuse", async (t) => {
  const hub = await setup(t);
  const provider = "claude";
  const original = hub.add({ provider, id: "original" });
  hub.add({ provider, id: "other" });
  const dir = requestDirFor(provider, hub.state);
  const sessionName = "same-name";
  const args = { provider, sessionName, nonce: "private-reply", account: original.id };
  const wait = (overrides = {}) =>
    dispatch(hub, "llm_tmux_wait", { ...args, ...overrides }, {}, waitForResponse);
  const history = () => dispatch(hub, "llm_requests", { provider }, {}, listRequests);
  const responses = path.join(hub.state, "responses", provider);
  await fs.mkdir(responses, { recursive: true });
  await withAccount(hub, original, async () => {
    for (const [nonce, mode] of [
      [args.nonce, "tmux"],
      ["old-headless", "headless"],
    ]) {
      const record = await reserveRequest(dir, { provider, mode, nonce, sessionName });
      await fs.writeFile(path.join(responses, nonce + ".response.md"), "original answer\n");
      await finishRequest(dir, record, { status: "completed" });
    }
  });
  const stamp = hub.registration(original.id);
  hub.setNames(original.id, { callId: "renamed" });
  const recovered = await wait({ account: "renamed" });
  assert.equal(recovered.answer, "original answer");
  assert.equal(recovered.accountId, "renamed");
  const index = await history();
  assert.deepEqual(
    index.requests.map((row) => row.accountId),
    ["renamed", "renamed"],
  );
  assert.ok(!JSON.stringify([recovered, index]).includes(stamp));
  assert.doesNotMatch(JSON.stringify([recovered, index]), /accountRegistration/);
  for (const [tool, handler] of [
    ["llm_tmux_wait", waitForResponse],
    ["llm_tmux_wait_start", waitForStart],
    ["llm_tmux_status", status],
  ]) {
    await assert.rejects(
      dispatch(hub, tool, { ...args, account: "other" }, {}, handler),
      /verify this nonce/,
    );
  }
  await fs.writeFile(path.join(dir, "untracked-001.answer.md"), "unverified reply");
  await assert.rejects(wait({ nonce: "untracked-001" }), /verify this nonce/);
  await removeAccount(hub, { id: original.id, expectedCallId: "renamed", confirm: true });
  hub.add({ provider, id: original.id });
  hub.setNames(original.id, { callId: "replacement" });
  // A registration mismatch must take precedence even over legacy timing evidence.
  hub.db.prepare("UPDATE account SET checkedAt=1 WHERE id=?").run(original.id);
  assert.deepEqual(
    (await history()).requests.map((row) => row.accountId),
    [null, null],
  );
  await assert.rejects(wait(), /verify this nonce/);
  assert.equal(
    await fs.readFile(path.join(responses, args.nonce + ".response.md"), "utf8"),
    "original answer\n",
  );
});

test("an ended tmux turn exposes only its own unconfirmed file reply without claiming completion", async (t) => {
  const hub = await setup(t);
  const provider = "claude", sessionName = "gone";
  const account = hub.add({ id: "reader", provider });
  const dir = requestDirFor(provider, hub.state);
  for (const outputMode of ["file", "pane"]) {
    const nonce = "gone-" + outputMode;
    await withAccount(hub, account, async () => {
      const record = await reserveRequest(dir, { provider, mode: "tmux", nonce, sessionName, outputMode });
      await fs.writeFile(path.join(dir, nonce + ".answer.md"), "Interrupted reply\n");
      await finishRequest(dir, record, { sessionEnded: true });
    });
    const args = { provider, sessionName, nonce, account: account.id };
    const response = await dispatch(hub, "llm_tmux_wait", args, {}, waitForResponse);
    assert.equal(response.status, "session_ended");
    assert.equal(response.completed, false);
    assert.equal(response.retryable, false);
    assert.equal(response.answer, outputMode === "file" ? "Interrupted reply" : null);
    if (outputMode === "file") {
      assert.equal(response.answerComplete, false);
      assert.match(response.warning, /before retrying/);
    }
  }
});

test("unstamped legacy requests need evidence of the same registration before their start", async (t) => {
  const hub = await setup(t);
  const { id, provider } = hub.add({ provider: "claude", id: "existing" });
  const dir = requestDirFor(provider, hub.state);
  const responses = path.join(hub.state, "responses", provider);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(responses, { recursive: true });
  const args = { provider, sessionName: "legacy", nonce: "legacy-001" };
  const row = {
    ...args,
    accountId: id,
    mode: "tmux",
    status: "completed",
    startedAt: new Date(Date.now() - 60000).toISOString(),
  };
  await fs.writeFile(path.join(dir, args.nonce + ".meta.json"), JSON.stringify(row));
  await fs.writeFile(path.join(responses, args.nonce + ".response.md"), "legacy answer\n");
  const wait = () => dispatch(hub, "llm_tmux_wait", { ...args, account: id }, {}, waitForResponse);
  const owner = async () => (await dispatch(hub, "llm_requests", {}, {}, listRequests)).requests[0].accountId;
  assert.equal(await owner(), null);
  await assert.rejects(wait(), /verify this nonce/);
  // Simulate an old database where the first probe predates the turn but
  // the first activity was not recorded until it finished.
  hub.event(id, "chat", "ok");
  hub.db.prepare("UPDATE account SET checkedAt=? WHERE id=?").run(Date.parse(row.startedAt) - 1000, id);
  const second = hub.add({ id: "activity-only", provider });
  hub.event(second.id, "chat", "ok");
  hub.db.prepare("UPDATE activity SET at=? WHERE accountId=?").run(Date.parse(row.startedAt) - 2000, second.id);
  hub.db.exec("DROP TRIGGER remember_registration; DROP TABLE account_registration_seen");
  const upgraded = new Hub(hub.home);
  upgraded.close();
  hub.recordProbe(id, "ready");
  hub.db.exec("DELETE FROM activity");
  const reopened = new Hub(hub.home);
  try {
    const first = reopened.db.prepare("SELECT at FROM account_registration_seen WHERE accountId=?");
    assert.equal(first.get(id).at, Date.parse(row.startedAt) - 1000);
    assert.equal(first.get(second.id).at, Date.parse(row.startedAt) - 2000);
  } finally {
    reopened.close();
  }
  assert.equal(await owner(), id);
  assert.equal((await wait()).answer, "legacy answer");
  await removeAccount(hub, { id, expectedCallId: id, confirm: true });
  hub.add({ id, provider });
  assert.equal(await owner(), null);
  await assert.rejects(wait(), /verify this nonce/);
});

test("a lost tmux connection is retried without finalizing or resending either wait", async (t) => {
  const hub = await setup(t);
  const a = hub.add({ id: "owner", provider: "claude" });
  const args = {
    provider: a.provider,
    sessionName: "refused",
    nonce: "pending-001",
    pollMs: 30,
    timeoutMs: 180000,
  };
  const dir = requestDirFor(a.provider, hub.state);
  await withAccount(hub, a, () => reserveRequest(dir, { ...args, mode: "tmux" }));
  pin(hub, a.provider, args.sessionName, a.id);
  for (const [tool, handler] of [
    ["llm_tmux_wait", waitForResponse],
    ["llm_tmux_wait_start", waitForStart],
  ]) {
    const result = await dispatch(hub, tool, args, {}, handler);
    assert.equal(result.nonce, args.nonce);
    assert.equal(result.captureFailed, true);
    assert.equal(result.status, "unknown");
    assert.equal(result.retryable, false);
    assert.equal(result.sessionEnded, false);
    assert.match(result.error, /Do not resend.*llm_tmux_wait/);
  }
  const log = await fs.readFile(path.join(process.env.LLM_ROUTER_MCP_PATH_PREFIX, "inspection.log"), "utf8");
  assert.equal(log.trim().split("\n").length, 6);
  assert.equal(pinned(hub, a.provider, args.sessionName), a.id);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(dir, args.nonce + ".meta.json"), "utf8")).status,
    "running",
  );
});

test("an exited pane is checked before reuse, prompt detection or a short wait", async (t) => {
  const hub = await setup(t);
  const a = hub.add({ id: "owner", provider: "claude" });
  const sessionName = "deadmenu", provider = "claude";
  const options = { provider, sessionName, stateDir: hub.state, timeoutMs: 4000, maxWaitMs: 4000 };
  const log = path.join(process.env.LLM_ROUTER_MCP_PATH_PREFIX, "inspection.log");
  await assert.rejects(ensureSession({ ...options, provider: "codex" }), /different provider/);
  await withAccount(hub, a, async () => {
    await assert.rejects(
      ensureSession({ ...options, permissions: "workspace", cwd: hub.exchange }),
      (e) => e.details?.code === "SESSION_POLICY_MISMATCH",
    );
    await assert.rejects(fs.stat(log), { code: "ENOENT" });
    const dir = requestDirFor(provider, hub.state);
    for (const [nonce, wait] of [["dead-menu-start", waitForStart], ["dead-menu-finish", waitForResponse]]) {
      await reserveRequest(dir, { provider, sessionName, nonce, mode: "tmux", outputMode: "pane" });
      const result = await wait({ ...options, nonce });
      assert.equal(result.sessionEnded, true);
      assert.equal(result.exitStatus, 7);
      assert.equal(result.timedOut, false);
      const record = JSON.parse(await fs.readFile(path.join(dir, nonce + ".meta.json"), "utf8"));
      assert.equal(record.status, "session_ended");
    }
  });
});

test("an expired active nonce is never collected or released automatically", async (t) => {
  const hub = await setup(t);
  const a = hub.add({ id: "owner", provider: "claude" });
  const args = { provider: a.provider, sessionName: "expired", stateDir: hub.state };
  const nonce = "expired-001";
  const dir = requestDirFor(a.provider, hub.state);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, nonce + ".answer.md"), "unverified answer");
  const log = path.join(process.env.LLM_ROUTER_MCP_PATH_PREFIX, "inspection.log");
  await withAccount(hub, a, async () => {
    for (const operation of [
      () => sendInput({ ...args, markdown: "new work" }),
      () => waitForResponse({ ...args, nonce }),
    ]) {
      await assert.rejects(operation(), (error) => {
        assert.equal(error.details.code, "TMUX_REQUEST_UNVERIFIED");
        assert.equal(error.details.nonce, nonce);
        assert.match(error.message, /llm_tmux_status.*confirmed the CLI is idle.*llm_tmux_release/);
        assert.doesNotMatch(JSON.stringify(error.details), /unverified answer/);
        return true;
      });
    }
    await assert.rejects(releaseSessionTurn({ ...args, nonce: "other-001" }), /active nonce/);
    await assert.rejects(fs.access(log), { code: "ENOENT" });
    assert.equal((await releaseSessionTurn({ ...args, nonce })).released, true);
    assert.equal((await fs.readFile(log, "utf8")).trim(), "release");
  });
});

test("tmux ask keeps its nonce and forbids resubmission if the wait setup fails after sending", async (t) => {
  const hub = await setup(t);
  const a = hub.add({ id: "owner", provider: "claude" });
  const nonce = "asklost-001";
  const result = await withAccount(hub, a, () =>
    tmuxAsk({
      provider: a.provider,
      sessionName: "asklost",
      stateDir: hub.state,
      markdown: "one turn",
      nonce,
      onSent() {
        throw Error("mock wait setup failure");
      },
    }),
  );
  assert.equal(result.sent, true);
  assert.equal(result.completed, false);
  assert.equal(result.retryable, false);
  assert.equal(result.nonce, nonce);
  assert.equal(result.status, "unknown");
  assert.match(result.error, /Do not resend.*llm_tmux_wait/);
  assert.equal(
    await fs.readFile(path.join(process.env.LLM_ROUTER_MCP_PATH_PREFIX, "inspection.log"), "utf8"),
    "paste\nsend\n",
  );
});
