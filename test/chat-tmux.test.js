import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Hub } from "../src/hub/store.js";
import { withAccount } from "../src/hub/context.js";
import {
  ensureSession,
  killSession,
  listRequests,
  runTmux,
  sendInput,
  status,
  waitForResponse,
  waitForStart,
} from "../src/core.js";
import { fakeCommand, tempDir, tmuxAvailable, uniqueName } from "./helpers.js";

const tmuxTest = (await tmuxAvailable()) ? test : test.skip;

async function fixture(t, fn) {
  let hub;
  t.after(() => hub?.close());
  hub = new Hub(await tempDir(t, "hub-guard-"));
  const account = hub.add({ id: "dialog", provider: "claude" });
  const sessionName = uniqueName("guard");
  const opts = {
    sessionName,
    stateDir: hub.state,
    cwd: hub.exchange,
    provider: "claude",
    inputMode: "file",
    outputMode: "pane",
    pollMs: 100,
    timeoutMs: 45000,
    maxWaitMs: 45000,
  };
  return withAccount(hub, account, async () => {
    try {
      await fn(opts);
    } finally {
      await killSession(opts).catch(() => {});
    }
  });
}

tmuxTest("the chosen workspace keeps its literal #S and never expands the tmux session name", async (t) => {
  await fixture(t, async (opts) => {
    const cwd = path.join(opts.cwd, "F#Samples");
    await fs.mkdir(cwd);
    const session = await ensureSession({ ...opts, cwd, command: fakeCommand("--show-directory") });
    assert.equal(session.ready, true, session.error);
    assert.match(session.paneTail, /WORKSPACE F#Samples/);
  });
});

tmuxTest("Muse first-run colors are dismissed with Escape without saving a preference", async (t) => {
  await fixture(t, async (opts) => {
    const session = await ensureSession({ ...opts, command: fakeCommand("--muse-colors") });
    assert.equal(session.ready, true, session.error);
    assert.deepEqual(session.dialogsAnswered, ["notice"]);
    assert.match(session.paneTail, /skipped/);
  });
});

tmuxTest("managed trust stays pending until explicitly authorized, bypass never auto-accepted", async (t) => {
  await fixture(t, async (opts) => {
    const blocked = await ensureSession({ ...opts, command: fakeCommand("--fake-trust") });
    assert.equal(blocked.status, "trust_required");
    assert.equal(blocked.sent, false);
    assert.equal((await status(opts)).status, "trust_required");
    assert.deepEqual(blocked.dialogsAnswered, []);
    const ready = await ensureSession({ ...opts, trustCwd: true });
    assert.equal(ready.ready, true);
    await assert.rejects(
      ensureSession({ ...opts, allowCustom: false }),
      (e) => e.details?.code === "SESSION_POLICY_MISMATCH" && e.details.sent === false,
    );
    const target = "=" + opts.sessionName + ":";
    await runTmux([
      "set-option",
      "-t",
      target,
      "@llm_router_custom",
      "0",
      ";",
      "set-option",
      "-t",
      target,
      "@llm_router_permissions",
      "full",
    ]);
    await assert.rejects(
      sendInput({ ...opts, markdown: "must not reach the full-access session" }),
      (e) => e.details?.code === "SESSION_POLICY_MISMATCH" && e.details.sent === false,
    );
    await killSession(opts);
    const bypass = await ensureSession({ ...opts, command: fakeCommand("--fake-bypass"), trustCwd: true });
    assert.equal(bypass.blocker, "bypass");
    assert.deepEqual(bypass.dialogsAnswered, []);
    assert.equal(bypass.status, "awaiting_approval");
  });
});

tmuxTest(
  "new agy approval before a start marker receives no extra Enter and resumes the original nonce",
  async (t) => {
    await fixture(t, async (opts) => {
      const sent = await sendInput({ ...opts, command: fakeCommand(), markdown: "EARLY_APPROVAL" });
      assert.equal(sent.submitAttempts, 1);
      const query = { ...opts, nonce: sent.nonce };
      const blocked = await waitForStart(query);
      assert.equal(blocked.status, "awaiting_approval", blocked.paneTail);
      assert.equal(blocked.started, false);
      assert.equal((await status(query)).activeNonce, sent.nonce);
      assert.equal((await listRequests(query)).requests[0].status, "awaiting_approval");
      await assert.rejects(sendInput({ ...opts, markdown: "another" }), /decision|busy/);
      const waiting = await waitForResponse(query);
      assert.equal(waiting.status, "awaiting_approval");
      assert.ok(!waiting.paneTail.includes("ACCIDENTALLY_APPROVED"));
      // Simulate the person declining in the attached fake terminal.
      await runTmux(["send-keys", "-t", "=" + opts.sessionName + ":", "n", "Enter"]);
      const reply = await waitForResponse(query);
      assert.equal(reply.answer, "Declined safely");
      assert.equal((await status(query)).activeNonce, null);
      const history = (await listRequests(query)).requests[0];
      assert.equal(history.status, "completed");
      assert.equal(history.lastBlocker, "awaiting_approval");
    });
  },
);
