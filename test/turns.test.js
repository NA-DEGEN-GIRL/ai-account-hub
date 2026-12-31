import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import {
  ensureSession, killSession, releaseSessionTurn, runCommand, sendInput, status, tmuxAsk, waitForResponse
} from "../src/core.js";
import { claimTurn, claimDialog } from "../src/turns.js";
import { listRequests } from "../src/history.js";
import {
  fakeCommand, installFakeClis, killTestServer, tempDir, tmuxAvailable, uniqueName
} from "./helpers.js";

const tmuxTest = await tmuxAvailable() ? test : test.skip;
test.after(killTestServer);

test("a lost tmux claim response cannot strand a turn or clear someone else's claim", async () => {
  for (const claim of [claimTurn, claimDialog]) {
    for (const replaced of [false, true]) {
      let value = "", token, calls = 0;
      const timeout = Object.assign(Error("timeout"), { details: { timedOut: true } });
      const run = async (args, options) => {
        assert.equal(options?.timeoutMs, undefined, "use runTmux's per-platform timeout");
        const format = args[5];
        if (++calls === 1) {
          token = format.split(",")[2];
          assert.match(token, /[a-f0-9-]{36}$/);
          value = replaced ? "new-owner" : token;
          throw timeout;
        }
        assert.ok(format.includes("," + token + "},,"));
        if (value === token) value = "";
        return { stdout: value };
      };
      await assert.rejects(claim(run, "sample", "claude", "request-42"), (e) => e === timeout);
      assert.equal(calls, 2);
      assert.equal(value, replaced ? "new-owner" : "");
    }
  }
});

async function session(t, label) {
  const stateDir = await tempDir(t, "router-turns-");
  const sessionName = uniqueName(label);
  const options = { stateDir, sessionName, cwd: process.cwd(), provider: "grok", command: fakeCommand(),
    inputMode: "file", timeoutMs: 30000, pollMs: 100 };
  t.after(() => killSession(options));
  return options;
}

tmuxTest("inline tmux detects file receipts, delayed files, and preserves a real pane reply", async (t) => {
  const options = await session(t, "receipt");
  const result = await tmuxAsk({ ...options, markdown: "NO_FILE\nSAY: Answer written to the file." });
  assert.equal(result.completed, true);
  assert.equal(result.answerMissing, true);
  assert.equal(result.ok, false);
  assert.equal(result.answer, null);
  assert.equal(result.responsePath, null);
  assert.match(result.expectedAnswerPath, /\.answer\.md$/);
  assert.match(await fs.readFile(result.fallbackPath, "utf8"), /without a recoverable answer/);
  const missing = await waitForResponse({ ...options, nonce: result.nonce });
  assert.equal(missing.status, "answer_missing");
  assert.equal(missing.fallbackPath, result.fallbackPath);
  await fs.writeFile(result.expectedAnswerPath, "very late body\n");
  const recovered = await waitForResponse({ ...options, nonce: result.nonce });
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.answer, "very late body");
  assert.equal(recovered.answerPath, result.expectedAnswerPath);
  assert.equal((await fs.readFile(recovered.responsePath, "utf8")).trim(), recovered.answer);
  const delayed = await tmuxAsk({ ...options, markdown: "FILE_DELAY_MS: 1700\nSAY: late body" });
  assert.equal(delayed.answer, "late body");
  assert.equal(delayed.answerSource, "file");
  const real = await tmuxAsk({ ...options, markdown: "NO_FILE\nSAY: Answer written to the file. Here is the result." });
  assert.equal(real.answerSource, "pane");
  assert.equal(real.answerMissing, false);
  const check = await status({ ...options, nonce: delayed.nonce, lines: 1 });
  assert.equal(check.markerStatus.completed, true);
  assert.equal(check.markerStatus.fileAvailable, true);
  assert.equal(check.activeNonce, null);
  await killSession(options);
  const saved = await waitForResponse({ ...options, nonce: real.nonce });
  assert.equal(saved.answer, real.answer);
  assert.equal(saved.recovered, true);
});

tmuxTest("two router processes cannot paste overlapping turns, including after a wait is cancelled", async (t) => {
  const options = await session(t, "overlap");
  await ensureSession(options);
  const send = async (nonce) => {
    const script = `
      import { sendInput } from "./src/core.js";
      try { console.log(JSON.stringify(await sendInput(JSON.parse(process.env.TEST_REQUEST)))); }
      catch (error) { console.log(JSON.stringify(error.details || {error:error.message})); }
    `;
    const run = await runCommand(process.execPath, ["--input-type=module", "-e", script], {
      env: { TEST_REQUEST: JSON.stringify({ ...options, nonce, markdown: "NO_DONE_MARKER\nNO_FILE" }) },
      timeoutMs: 90000
    });
    return JSON.parse(run.stdout);
  };
  const results = await Promise.all([send("claim-001"), send("claim-002")]);
  const winner = results.find((result) => result.sent);
  const loser = results.find((result) => result.code === "SESSION_BUSY");
  assert.ok(winner && loser, JSON.stringify(results));
  assert.equal(loser.activeNonce, winner.nonce);
  const aborted = await waitForResponse({ ...options, nonce: winner.nonce, signal: AbortSignal.abort() });
  assert.equal(aborted.cancelled, true);
  await assert.rejects(sendInput({ ...options, markdown: "next" }),
    (error) => error.details.code === "SESSION_BUSY" && error.details.activeNonce === winner.nonce);
  assert.equal((await status(options)).activeNonce, winner.nonce);
  assert.equal((await listRequests({ stateDir: options.stateDir, mode: "tmux" })).total, 1);
  await assert.rejects(releaseSessionTurn({ ...options, nonce: "wrong-nonce" }), /active nonce/);
  await releaseSessionTurn({ ...options, nonce: winner.nonce });
  assert.equal((await status(options)).activeNonce, null);
  const released = await waitForResponse({ ...options, nonce: winner.nonce, maxWaitMs: 750 });
  assert.equal(released.status, "released");
  assert.equal(released.released, true);
  assert.equal(released.timedOut, false);
});

tmuxTest("tmux uses current PATH and checks the launch model and effort before pasting", async (t) => {
  const options = await session(t, "stale-path");
  // Start the server before installing our fake CLI.
  const anchor = await session(t, "anchor");
  await ensureSession(anchor);
  await installFakeClis(t);
  delete options.command;
  const start = await ensureSession({ ...options, model: "grok-test", effort: "high" });
  assert.equal(start.runningModel, "grok-test");
  assert.equal(start.effort, "high");
  assert.match(start.paneTail, /fake LLM ready/);
  await assert.rejects(sendInput({ ...options, model: "other", onModelMismatch: "error", markdown: "stop" }),
    (error) => error.details.code === "MODEL_MISMATCH");
  await assert.rejects(sendInput({ ...options, effort: "low", onModelMismatch: "error", markdown: "stop" }),
    (error) => error.details.effortMismatch.running === "high");
  const result = await tmuxAsk({ ...options, model: "other", markdown: "SAY: safe" });
  assert.equal(result.modelMismatch.running, "grok-test");
  assert.equal(result.answer, "safe");
  assert.equal((await status(options)).effort, "high");
});

tmuxTest("only one process answers a shared startup trust dialog", async (t) => {
  const options = await session(t, "dialog");
  options.command = fakeCommand("--fake-trust");
  options.trustCwd = true;
  const start = async () => {
    const script = `
      import { ensureSession } from "./src/core.js";
      console.log(JSON.stringify(await ensureSession(JSON.parse(process.env.TEST_REQUEST))));
    `;
    const result = await runCommand(process.execPath, ["--input-type=module", "-e", script], {
      env: { TEST_REQUEST: JSON.stringify(options) }, timeoutMs: 90000
    });
    return JSON.parse(result.stdout);
  };
  const results = await Promise.all([start(), start()]);
  assert.ok(results.every((result) => result.ready), JSON.stringify(results));
  assert.deepEqual(results.flatMap((result) => result.dialogsAnswered), ["trust"]);
});
