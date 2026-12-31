import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { Hub } from "../src/hub/store.js";
import { withAccount } from "../src/hub/context.js";
import { acquire } from "../src/hub/locks.js";
import { route, NotSubmitted } from "../src/hub/accounts.js";
import {
  generateSound,
  soundSchema,
  soundPlan,
  soundReply,
  soundReplay,
  soundStatus,
} from "../src/hub/sound.js";
import { z } from "zod";
const id = "ag_" + "a".repeat(32);
const key = "fixture";
const input = {
  kind: "music",
  seconds: 2.5,
  prompt: "original instrumental",
  idempotencyKey: key,
};
const result = (status, extra = {}) => ({
  structuredContent: { task_id: id, status, ...extra },
  content: [],
});
const done = result("completed");
const login = { provider: "codex", id: "login", mode: "profile" };
function setup(t, queue) {
  const root = mkdtempSync(path.join(tmpdir(), "hub-sound-"));
  const hub = new Hub(root);
  t.after(() => {
    hub.close();
    rmSync(root, { recursive: true, force: true });
  });
  hub.add(login);
  const calls = [],
    files = { wav: false, state: false };
  let closed = 0;
  const io = {
    prepare() {},
    files() {
      return { ...files };
    },
    open: async () => ({
      identity: "fixture-user",
      async call(tool, args) {
        calls.push({ tool, args });
        const answer = queue.shift();
        if (answer instanceof Error) throw answer;
        return answer;
      },
      close() {
        closed++;
      },
    }),
    async save(h, n, raw) {
      Object.assign(files, raw.parts ?? { wav: true, state: true });
      return { ...files };
    },
    async export() {
      return {
        wavPath: "checked.wav",
        mp3Path: "checked.mp3",
        seconds: 2.5,
        warnings: [],
      };
    },
  };
  const run = (extra = {}, signal) =>
    withAccount(hub, login, () => generateSound({ ...input, ...extra }, signal, io));
  const status = (idempotencyKey = key) => soundStatus(hub, { idempotencyKey }, undefined, io);
  return { hub, io, calls, files, closed: () => closed, run, status };
}

test("Sound scope, decimal duration, timed sections, tags and login-only routing", (t) => {
  const { hub } = setup(t, []);
  hub.add({
    provider: "codex",
    id: "api",
    mode: "key",
    keyRef: "HUB_KEY_CODEX_EXAMPLE",
    priority: 1,
  });
  assert.deepEqual(
    hub.candidates("codex", "sound").map((a) => a.id),
    ["login"],
  );
  assert.throws(() => hub.candidates("codex", "sound", "api"), /requires a Codex login/);
  assert.throws(() => hub.setRoute({ provider: "codex", purpose: "sound", order: ["api"] }));
  const valid = z.strictObject(soundSchema);
  const sec = { start: 0, end: 1.12, description: "start" };
  for (const patch of [
    { kind: "speech" },
    { seconds: 0.11 },
    { seconds: 181 },
    { idempotencyKey: " " },
    { seed: -1 },
    { transcript: [] },
    { voice_id: "v" },
    { source_state: "file" },
    { retry_task_id: id },
    { genres: Array(6).fill("x") },
  ])
    assert.throws(() => valid.parse({ ...input, ...patch }));
  for (const sections of [
    [{ ...sec, end: 3 }],
    [sec, sec],
    [{ ...sec, start: 2 }],
    [{ throughout: true, description: "x" }, sec],
  ])
    assert.throws(() => soundPlan({ ...input, sections }));
  for (const extra of [
    { voice: "v" },
    { voice_id: "v" },
    { transcript: [] },
    { text: "line" },
    { confirmed: true },
  ])
    assert.throws(() => soundPlan({ ...input, ...extra }));
  const plan = soundPlan({
    ...input,
    seconds: 3.7,
    sections: [sec],
    seed: 0,
    keywords: ["dark"],
  });
  assert.deepEqual(plan.sections, [sec]);
  assert.equal(plan.seed, 0);
  assert.equal(plan.caption.keywords[0], "dark");
  assert.match(plan.caption.description, /instrumental/);
  assert.equal(plan.idempotencyKey, undefined);
});

test("Sound exposes only the export, never provider IDs, signed links or raw errors", async (t) => {
  const secret = "https://example.invalid/secret.dat?signature=private";
  const { hub, run, status, calls, closed } = setup(t, [
    {
      content: [
        { type: "text", text: "Task ID: " + id },
        { type: "resource_link", uri: secret },
      ],
    },
  ]);
  const job = await run();
  assert.equal(job.status, "completed");
  assert.equal(job.wavPath, "checked.wav");
  assert.equal(closed(), 1);
  assert.equal((await run()).reused, true);
  assert.equal((await status()).status, "completed");
  await assert.rejects(run({ seconds: 3 }), /different inputs/);
  assert.equal(calls.length, 1);
  const journal = hub.db.prepare("SELECT result FROM job").get().result;
  assert.doesNotMatch(JSON.stringify([job, journal]), /ag_aaaa|signature=|\.dat|fixture-user/);
  const details = hub.db.prepare("SELECT details FROM recovery").get().details;
  assert.equal(JSON.parse(details).id, id);
  assert.ok(!details.includes(secret));
});

test("only preflight failure may switch logins, including cancellation at the submit boundary", async (t) => {
  const { hub, io, calls } = setup(t, [new NotSubmitted("private link"), done]);
  hub.add({ ...login, id: "spare" });
  const original = io.open;
  let attempts = 0;
  io.open = async () => {
    attempts++;
    if (attempts === 1) throw Error("login unavailable");
    return original();
  };
  const out = await route(hub, { provider: "codex", purpose: "sound", check: async () => "ready" }, () =>
    generateSound(input, undefined, io),
  );
  assert.equal(out.status, "unknown");
  assert.equal(attempts, 2);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(out), /private link/);
  const controller = new AbortController();
  io.open = async () => {
    controller.abort();
    return original();
  };
  await assert.rejects(
    withAccount(hub, login, () =>
      generateSound({ ...input, idempotencyKey: "cancel", seconds: 3 }, controller.signal, io),
    ),
    NotSubmitted,
  );
  assert.equal(calls.length, 1);
});

test("a second key cannot double-submit a running task and follows the original even after completion", async (t) => {
  const { hub, run, calls, status } = setup(t, []);
  let finish;
  const { promise, resolve } = Promise.withResolvers();
  finish = resolve;
  const { io } = setup(t, [promise]);
  const work = withAccount(hub, login, () => generateSound(input, undefined, io));
  const early = await soundReply(hub, input, work, 5);
  assert.equal(early.status, "running");
  assert.equal(early.reused, undefined);
  const prior = soundReplay(hub, { ...input, idempotencyKey: "alias" });
  assert.equal(prior.nonce, early.nonce);
  assert.equal(prior.reused, true);
  assert.equal((await status("alias")).status, "running");
  finish(done);
  assert.equal((await work).status, "completed");
  assert.equal((await run({ idempotencyKey: "alias" })).status, "completed");
  assert.equal(calls.length, 0);
});

test("progress waits for a real reservation even when preflight exceeds the initial wait", async (t) => {
  const result = Promise.withResolvers();
  const { hub, run, calls } = setup(t, [result.promise]);
  const ready = Promise.withResolvers();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const work = ready.promise.then(() => run());
  const reply = soundReply(hub, input, work, 30000);
  t.mock.timers.tick(30000);
  assert.equal(hub.db.prepare("SELECT count(*) AS n FROM job").get().n, 0);
  ready.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1000);
  result.resolve(done);
  const early = await reply;
  assert.equal(early.status, "running");
  assert.equal(early.pollAfterSeconds, 5);
  assert.equal(early.reused, undefined);
  assert.equal((await work).nonce, early.nonce);
});

test("pending receipt observes delay, serializes recovery and never renders a second time", async (t) => {
  const { run, hub, calls, status } = setup(t, [result("pending", { poll_after_seconds: 30 }), done]);
  const job = await run();
  assert.equal(job.status, "pending");
  assert.equal(job.finishedAt, null);
  assert.equal(job.pollAfterSeconds, 30);
  assert.equal((await status()).status, "pending");
  assert.equal(calls.length, 1);
  hub.db.exec("UPDATE recovery SET details=json_set(details,'$.nextCheck',0)");
  const outcomes = await Promise.all([status(), status()]);
  assert.ok(outcomes.every((o) => o.status === "completed"));
  assert.ok(outcomes[0].finishedAt);
  assert.equal(outcomes[1].finishedAt, outcomes[0].finishedAt);
  assert.deepEqual(
    calls.map((c) => c.tool),
    ["sound.generate_audio", "sound.get_audio_result"],
  );
});

test("a dropped pending lookup backs off and recovers the original without rendering again", async (t) => {
  const { hub, calls, run, status } = setup(t, [
    result("pending", { poll_after_seconds: 47 }),
    Error("private connection detail"),
    done,
  ]);
  const { nonce } = await run();
  const due = () => hub.db.exec("UPDATE recovery SET details=json_set(details,'$.nextCheck',0)");
  due();
  const failedPoll = await status();
  assert.equal(failedPoll.status, "pending");
  assert.equal(failedPoll.pollAfterSeconds, 47);
  assert.equal(failedPoll.finishedAt, null);
  assert.doesNotMatch(JSON.stringify(failedPoll), /private connection detail|ag_aaaa/);
  assert.equal((await status()).status, "pending");
  assert.equal((await run({ idempotencyKey: "other" })).nonce, nonce);
  assert.equal(calls.length, 2);
  due();
  assert.equal((await status("other")).status, "completed");
  assert.deepEqual(
    calls.map((c) => c.tool),
    ["sound.generate_audio", "sound.get_audio_result", "sound.get_audio_result"],
  );
  assert.deepEqual(calls[1].args, calls[2].args);
});

test("an ambiguous lookup error preserves the pending task but a terminal error stops polling", async (t) => {
  const transient = { isError: true, content: [{ type: "text", text: "Upstream timeout" }] };
  const terminal = { ...result("failed"), isError: true };
  for (const lookup of [transient, terminal]) {
    const { hub, calls, run, status } = setup(t, [result("pending", { poll_after_seconds: 23 }), lookup, done]);
    await run();
    const due = () => hub.db.exec("UPDATE recovery SET details=json_set(details,'$.nextCheck',0)");
    due();
    const job = await status();
    if (lookup === transient) {
      assert.equal(job.status, "pending");
      assert.equal(job.pollAfterSeconds, 23);
      assert.equal((await status()).status, "pending");
      assert.equal(calls.length, 2);
      due();
      assert.equal((await status()).status, "completed");
    } else {
      assert.equal(job.status, "failed");
      assert.equal((await status()).status, "failed");
      assert.equal(calls.length, 2);
    }
    assert.equal(calls.filter((c) => c.tool === "sound.generate_audio").length, 1);
  }
});

test("cancelling a pending download leaves the saved task recoverable without another generation", async (t) => {
  const { hub, io, run, status, calls } = setup(t, [result("pending"), done, done]);
  const { nonce } = await run();
  hub.db.exec("UPDATE recovery SET details=json_set(details,'$.nextCheck',0)");
  const controller = new AbortController();
  const save = io.save;
  io.save = () => {
    controller.abort();
    return { wav: false, state: false };
  };
  await assert.rejects(soundStatus(hub, { nonce }, controller.signal, io), { name: "AbortError" });
  assert.equal(calls.length, 2);
  io.save = save;
  const recovered = await status();
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.nonce, nonce);
  assert.deepEqual(calls.map((c) => c.tool), ["sound.generate_audio", "sound.get_audio_result", "sound.get_audio_result"]);
});

test("cancellation during a one-off status read leaves the original task recoverable", async (t) => {
  for (const state of ["unknown", "completed"]) {
    const { hub, io, run, status, calls } = setup(t, [result("pending"), done]);
    const { nonce } = await run();
    hub.db.prepare("UPDATE recovery SET details=json_set(details,'$.state',?,'$.nextCheck',0)").run(state);
    hub.db.exec("UPDATE job SET state='unknown'");
    const controller = new AbortController();
    const open = io.open;
    io.open = async () => ({
      ...await open(),
      call(tool, input) {
        assert.equal(tool, "sound.get_audio_result");
        assert.equal(input.task_id, id);
        controller.abort();
        controller.signal.throwIfAborted();
      },
    });
    await assert.rejects(soundStatus(hub, { nonce }, controller.signal, io), { name: "AbortError" });
    io.open = open;
    assert.equal((await status()).status, "completed");
    assert.deepEqual(calls.map((c) => c.tool), ["sound.generate_audio", "sound.get_audio_result"]);
  }
});

test("pending lookup can resume after a failed connection or an old checking checkpoint", async (t) => {
  const { hub, calls, run, status, io } = setup(t, [result("pending"), done]);
  await run();
  hub.db.exec("UPDATE recovery SET details=json_set(details,'$.nextCheck',0)");
  const open = io.open;
  io.open = async () => {
    throw Error("connection lost");
  };
  assert.equal((await status()).status, "pending");
  io.open = open;
  // Simulate a previous version exiting mid-lookup and persisting "unknown".
  hub.db.exec("UPDATE job SET state='unknown'; UPDATE recovery SET details=json_set(details,'$.checking',1)");
  assert.equal((await status()).status, "pending");
  assert.equal(calls.length, 1);
  hub.db.exec("UPDATE recovery SET details=json_set(details,'$.nextCheck',0)");
  const jobs = await Promise.all([status(), status()]);
  assert.ok(jobs.every((job) => job.status === "completed"));
  assert.deepEqual(
    calls.map((c) => c.tool),
    ["sound.generate_audio", "sound.get_audio_result"],
  );
});

test("completed recording keeps its completion time on repeated exports", async (t) => {
  const { hub, run, status } = setup(t, [done]);
  await run();
  const finished = Date.now() - 5000;
  hub.db.prepare("UPDATE job SET finished=?").run(finished);
  assert.equal((await status()).finishedAt, new Date(finished).toISOString());
  assert.equal(hub.db.prepare("SELECT finished FROM job").get().finished, finished);
});

test("cancelling a Sound export preserves the last result and its completion time", async (t) => {
  const { hub, io, run, status, calls } = setup(t, [done]);
  await run();
  const controller = new AbortController();
  const read = () => hub.db.prepare("SELECT state,finished,result FROM job").get();
  const before = read();
  const original = io.export;
  io.export = () => {
    controller.abort();
    return { wavPath: "checked.wav", seconds: 2.5, warnings: ["MP3 unavailable"] };
  };
  await assert.rejects(soundStatus(hub, { idempotencyKey: key }, controller.signal, io), { name: "AbortError" });
  assert.deepEqual(read(), before);
  io.export = original;
  assert.equal((await status()).finishedAt, new Date(before.finished).toISOString());
  assert.equal(calls.length, 1);
});

test("legacy speech is recoverable by lookup without starting a new render", async (t) => {
  const { run, hub, calls, status } = setup(t, [result("pending"), done]);
  const { nonce } = await run();
  hub.db.exec(
    "UPDATE recovery SET details=json_set(details,'$.speech',1,'$.voice','old-ref','$.nextCheck',0)",
  );
  calls.length = 0;
  const clip = await status();
  assert.equal(clip.status, "completed");
  assert.equal(clip.wavPath, "checked.wav");
  assert.equal((await status()).nonce, nonce);
  assert.deepEqual(
    calls.map((c) => c.tool),
    ["sound.get_audio_result"],
  );
  assert.doesNotMatch(JSON.stringify(clip), /old-ref/);

  // Older saved-voice jobs have a result but no audio receipt.
  hub.db.prepare("DELETE FROM recovery WHERE nonce=?").run(nonce);
  const saved = JSON.stringify({ voice: "old-ref", name: "Fixture" });
  hub.db.prepare("UPDATE job SET result=? WHERE nonce=?").run(saved, nonce);
  assert.equal((await status()).status, "completed");
  assert.equal(hub.db.prepare("SELECT result FROM job WHERE nonce=?").get(nonce).result, saved);
  assert.equal(calls.length, 1);
});

test("an old speech handoff never instructs a client to submit, and its journal stays intact", async (t) => {
  const { hub, run, status, calls } = setup(t, [done]);
  const { nonce } = await run();
  const result = JSON.stringify({ instructions: "Legacy handoff" });
  hub.db.prepare("UPDATE job SET state='requires_native_sound',result=? WHERE nonce=?").run(result, nonce);
  hub.db.exec("UPDATE recovery SET details=json_set(details,'$.transcript',1)");
  for (const job of [await status(), soundReplay(hub, input)]) {
    assert.equal(job.status, "unavailable");
    assert.equal(job.ok, false);
    assert.equal(job.instructions, undefined);
  }
  assert.equal(hub.db.prepare("SELECT result FROM job WHERE nonce=?").get(nonce).result, result);
  assert.equal(calls.length, 1);
});

test("receipt unavailable, uncertain lookups, and failed tasks stay closed to automatic resubmission", async (t) => {
  for (const [queue, expected, count] of [
    [[Error("private error")], "unknown", 1],
    [[result("unknown"), result("unknown")], "unknown", 2],
    [[result("unknown"), Error("private error")], "unknown", 2],
    [[result("failed")], "failed", 1],
    [[result("pending", { code: "moderation_blocked" })], "failed", 1],
    [[result("unknown"), result("completed", { task_id: "ag_" + "b".repeat(32) })], "unknown", 2],
  ]) {
    const { run, status, calls } = setup(t, queue);
    const job = await run();
    assert.equal(job.status, expected);
    assert.equal((await status()).status, expected);
    assert.doesNotMatch(JSON.stringify(job), /private error|ag_aaaa/);
    if (expected === "unknown") assert.equal((await run({ idempotencyKey: "changed" })).nonce, job.nonce);
    assert.equal(calls.length, count);
  }
});

test("resume only the original unconfirmed task once with identical settings", async (t) => {
  const { run, status, calls } = setup(t, [result("unconfirmed"), result("unconfirmed"), done]);
  assert.equal((await run()).status, "unconfirmed");
  assert.equal((await status()).status, "unconfirmed");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, { ...calls[0].args, retry_task_id: id });
});

test("recover only the missing file once, retain usable WAV and handle interrupted local export", async (t) => {
  const partial = { ...done, parts: { wav: true, state: false } };
  const { run, status, calls, io } = setup(t, [partial, partial]);
  const real = io.export;
  io.export = () => {
    throw Error("secret");
  };
  assert.equal((await run()).status, "unknown");
  io.export = real;
  const job = await status();
  assert.equal(job.status, "completed");
  assert.ok(job.warnings.length);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].tool, "sound.get_audio_result");
});

test("a CLI update or authentication lease delays only the lookup of a pending Sound task", async (t) => {
  for (const name of ["cli-update:codex", "auth:login"]) {
    const { hub, run, status, calls } = setup(t, [result("pending", { poll_after_seconds: 5 }), done]);
    const first = await run();
    assert.equal(first.status, "pending");
    const ready = () => hub.db.exec("UPDATE recovery SET details=json_set(details,'$.nextCheck',0)");
    ready();
    const release = acquire(hub, name);
    assert.ok(release);
    try {
      const delayed = await status();
      assert.equal(delayed.status, "pending", name);
      assert.equal(delayed.nonce, first.nonce);
      assert.equal(delayed.finishedAt, null);
      assert.equal(delayed.pollAfterSeconds, 5);
      assert.match(delayed.warnings[0], /delayed/);
    } finally {
      release();
    }
    assert.equal((await status()).status, "pending");
    assert.equal(calls.length, 1);
    ready();
    const completed = await status();
    assert.equal(completed.status, "completed");
    assert.equal(completed.nonce, first.nonce);
    assert.deepEqual(calls.map((c) => c.tool), ["sound.generate_audio", "sound.get_audio_result"]);
  }
});

test("pending recovery refuses a disabled account, changed login revision or changed workspace", async (t) => {
  for (const change of ["disable", "change", "workspace"]) {
    const { hub, io, calls, run, status } = setup(t, [result("pending"), done]);
    assert.equal((await run()).status, "pending");
    hub.db.exec("UPDATE recovery SET details=json_set(details,'$.nextCheck',0)");
    if (change === "disable") hub.update("login", { enabled: false });
    if (change === "change") hub.markLoginChange("login");
    if (change === "workspace") {
      const open = io.open;
      io.open = async () => ({ ...(await open()), identity: "other" });
    }
    assert.equal((await status()).status, "unknown");
    assert.equal(calls.length, 1);
  }
});
