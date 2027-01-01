import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { current, withAccount } from "../src/hub/context.js";
import { checkpoint, loginStamp, soundStatus } from "../src/hub/sound.js";
import { fingerprint, performJob } from "../src/hub/jobs.js";
import {
  extensionSchema,
  extensionPlan,
  extendSound,
  pinExtension,
  prepareExtension,
  finishExtension,
} from "../src/hub/sound-extension.js";

const sourceId = "ag_" + "1".repeat(32),
  taskId = "ag_" + "2".repeat(32);
const marker =
  "This WAV contains only the extension. Append it to the previous recording for full playback. Keep the matching continuation file to extend this clip.";
const raw = (id = taskId, status = "completed", label = marker) => ({
  structuredContent: { task_id: id, status, poll_after_seconds: 60 },
  content: [
    { type: "text", text: label },
    { type: "resource_link", uri: "https://private.invalid/untrusted" },
  ],
});
const script = [{ start: 0, end: 1.5, text: "Welcome back." }];
const base = { prompt: "Continue the quiet forest.", seconds: 2, idempotencyKey: "extension" };

async function setup(t, patch = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "hub-sound-extension-"));
  const hub = new Hub(home);
  t.after(async () => {
    hub.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const a = hub.add({ provider: "codex", mode: "profile", id: "primary" });
  const source = await withAccount(hub, a, () =>
    performJob("sound", "first", fingerprint("first"), 10000, async (nonce) => {
      checkpoint(hub, nonce, { id: sourceId, identity: "same-user", login: loginStamp(hub, a.id), ...patch });
      return { seconds: 300 };
    }),
  );
  const input = { ...base, sourceNonce: source.nonce };
  const calls = [],
    saved = [];
  const upstream = { structuredContent: { task_id: taskId, status: "completed" }, content: [] };
  const io = {
    identity: "same-user",
    seconds: 178,
    source(h, nonce) {
      assert.equal(h, hub);
      assert.equal(nonce, source.nonce);
      return { statePath: "/private/source.dat", seconds: io.seconds };
    },
    prepare() {},
    async open() {
      assert.equal(current().account.id, a.id);
      return {
        identity: io.identity,
        close() {},
        async call(tool, args) {
          calls.push({ tool, args });
          return upstream;
        },
      };
    },
    files() {
      return { wav: !!saved.length, state: !!saved.length };
    },
    save(h, n, response) {
      assert.equal(response, upstream);
      saved.push(response);
      return io.files();
    },
    export() {
      return { seconds: 2, clipSeconds: 2, wavPath: "published.wav" };
    },
  };
  const run = (extra = {}) => withAccount(hub, a, () => extendSound({ ...input, ...extra }, undefined, io));
  const prepare = (nonce) => prepareExtension(hub, nonce, io);
  const finish = (nonce, response) => finishExtension(hub, nonce, response, io);
  const proof = (nonce) =>
    JSON.parse(hub.db.prepare("SELECT details FROM recovery WHERE nonce=?").get(nonce).details);
  return { hub, a, io, input, calls, saved, run, prepare, finish, proof, upstream };
}

test("continuations validate new-clip timing and reject caller-supplied secrets or paths", () => {
  const cue = { start: 0, end: 1.5, description: "Branches rustle" };
  const valid = { ...base, sourceNonce: randomUUID(), seed: 0, sections: [cue], keywords: ["wind"] };
  const plan = {
    sourceNonce: valid.sourceNonce,
    caption: { description: base.prompt, keywords: ["wind"] },
    seconds: 2,
    sections: [cue],
    seed: 0,
  };
  assert.deepEqual(extensionPlan(valid), plan);
  assert.deepEqual(extensionPlan({ ...valid, stateDir: "/hub/state", account: "primary" }), plan);
  for (const patch of [
    { source_state: "bad" },
    { voice_id: "bad" },
    { voice: "voice" },
    { language: "en" },
    { transcript: script },
    { seconds: 0.01 },
    { sourceNonce: "bad" },
  ]) {
    assert.throws(() => z.strictObject(extensionSchema).parse({ ...valid, ...patch }));
    assert.throws(() => extensionPlan({ ...valid, ...patch }));
  }
  for (const sections of [[cue, cue], [{ ...cue, end: 3 }]])
    assert.throws(() => extensionPlan({ ...valid, sections }), /ordered/);
});

test("pinning verifies the source login and counts only the original clip against the 180s budget", async (t) => {
  const { hub, input, a, io } = await setup(t, { transcript: false });
  pinExtension(hub, input, io);
  assert.equal(input.account, a.id);
  assert.throws(() => pinExtension(hub, { ...input, account: "other" }, io), /original/);
  io.seconds = 178.01;
  assert.throws(() => pinExtension(hub, input, io), /180/);
  io.seconds = 179.7;
  assert.doesNotThrow(() => pinExtension(hub, { ...input, seconds: 0.3 }, io));
  io.seconds = 179.7001;
  assert.throws(() => pinExtension(hub, { ...input, seconds: 0.3 }, io), /180/);
  io.seconds = 2;
  hub.markLoginChange(a.id);
  assert.throws(() => pinExtension(hub, input, io), /original/);
});

test("legacy speech and spoken continuations cannot be pinned or reserved", async (t) => {
  const { hub, input, io, run, proof } = await setup(t);
  const source = proof(input.sourceNonce);
  let opens = 0;
  io.open = () => opens++;
  for (const patch of [
    { speech: true },
    { voice: "private" },
    { transcript: true },
    { extensionPlan: { transcript: script } },
    { extensionPlan: { language: "en" } },
    { extensionPlan: { caption: { language: "en" } } },
  ]) {
    checkpoint(hub, input.sourceNonce, { ...source, ...patch });
    assert.throws(() => pinExtension(hub, input, io), /Speech/);
    await assert.rejects(run(), /original recording/);
    assert.deepEqual(proof(input.sourceNonce), { ...source, ...patch });
  }
  assert.equal(opens, 0);
});

test("legacy speech reservations cannot release native arguments, even with a valid fingerprint", async (t) => {
  const { hub, input, run, prepare, proof } = await setup(t);
  const { nonce } = await run();
  const original = proof(nonce);
  for (const patch of [
    { speech: true },
    { voice: "private" },
    { transcript: true },
    { extensionPlan: { transcript: script } },
    { extensionPlan: { language: "en" } },
    { extensionPlan: { caption: { description: base.prompt, language: "en" } } },
  ]) {
    const plan = { ...original.extensionPlan, ...patch.extensionPlan };
    const legacy = { ...original, ...patch, extensionPlan: plan };
    checkpoint(hub, nonce, legacy);
    hub.db.prepare("UPDATE job SET fingerprint=? WHERE nonce=?").run(fingerprint(plan), nonce);
    await assert.rejects(prepare(nonce), /Speech/);
    assert.deepEqual(proof(nonce), legacy);
  }
  checkpoint(hub, nonce, { ...original, transcript: false });
  hub.db
    .prepare("UPDATE job SET fingerprint=? WHERE nonce=?")
    .run(fingerprint(original.extensionPlan), nonce);
  const source = proof(input.sourceNonce);
  checkpoint(hub, input.sourceNonce, { ...source, speech: true });
  await assert.rejects(prepare(nonce), /Speech/);
  checkpoint(hub, input.sourceNonce, source);
  assert.equal((await prepare(nonce)).sourceTask, sourceId);
});

test("a previously claimed speech continuation can still recover its receipt without resubmission", async (t) => {
  const { hub, input, run, prepare, finish, calls, proof } = await setup(t);
  const { nonce } = await run();
  await prepare(nonce);
  checkpoint(hub, input.sourceNonce, { ...proof(input.sourceNonce), speech: true });
  checkpoint(hub, nonce, { ...proof(nonce), transcript: true });
  assert.equal((await finish(nonce, raw())).status, "completed");
  assert.deepEqual(calls, [{ tool: "sound.get_audio_result", args: { task_id: taskId } }]);
  await assert.rejects(prepare(nonce), /already/);
});

test("native extension issues exactly one private handoff, then recovers through the original account", async (t) => {
  const { hub, run, prepare, finish, calls, saved, proof } = await setup(t);
  const job = await run();
  assert.equal(job.status, "requires_native_sound");
  assert.equal((await run({ idempotencyKey: "alias" })).nonce, job.nonce);
  const attempts = await Promise.allSettled([prepare(job.nonce), prepare(job.nonce)]);
  assert.equal(attempts.filter((x) => x.status === "fulfilled").length, 1);
  const data = attempts.find((x) => x.status === "fulfilled").value;
  assert.deepEqual(data, {
    sourceTask: sourceId,
    arguments: {
      caption: { description: "No speech, singing or intelligible words. " + base.prompt },
      seconds: 2,
      source_state: "/private/source.dat",
    },
  });
  assert.deepEqual(calls, []);
  assert.equal((await run()).status, "unknown");
  const done = await finish(job.nonce, raw());
  assert.equal(done.status, "completed");
  assert.equal(proof(job.nonce).nativeExtensionClip, true);
  assert.equal(proof(job.nonce).extensionClip, true);
  assert.equal(saved.length, 1);
  assert.deepEqual(calls, [{ tool: "sound.get_audio_result", args: { task_id: taskId } }]);
  await assert.rejects(prepare(job.nonce), /already/);
  await assert.rejects(finish(job.nonce, raw()), /already/);
  assert.doesNotMatch(JSON.stringify([job, done]), /ag_|same-user|\.dat|private\.invalid|source_state/);
  assert.doesNotMatch(
    JSON.stringify(hub.db.prepare("SELECT * FROM recovery").all()),
    /source\.dat|private\.invalid/,
  );
});

test("no native claim with a different workspace, no receipt before claim, no join without the label", async (t) => {
  const { run, io, prepare, finish, proof } = await setup(t);
  const { nonce } = await run();
  await assert.rejects(finish(nonce, raw()), /already/);
  io.identity = "changed";
  await assert.rejects(prepare(nonce), /workspace/);
  io.identity = "same-user";
  await prepare(nonce);
  assert.equal((await finish(nonce, raw(taskId, "completed", "Extension requested."))).status, "completed");
  assert.notEqual(proof(nonce).extensionClip, true);
});

test("failure, blocked, duplicate and ambiguous native results never cause resubmission or unsafe downloads", async (t) => {
  for (const [response, status] of [
    [raw(sourceId), "unknown"],
    [raw(taskId, "moderation_blocked"), "failed"],
    [raw(taskId, "completed", sourceId), "unknown"],
    [{}, "unknown"],
  ]) {
    const { run, prepare, finish, calls, saved } = await setup(t);
    const { nonce } = await run();
    await prepare(nonce);
    const job = await finish(nonce, response);
    assert.equal(job.status, status);
    await assert.rejects(finish(nonce, raw()), /already/);
    assert.deepEqual(calls, []);
    assert.deepEqual(saved, []);
  }
});

test("link-only completion keeps the task despite status words in its description", async (t) => {
  const { run, prepare, finish, proof, calls } = await setup(t);
  const { nonce } = await run();
  await prepare(nonce);
  const response = {
    content: [
      { type: "text", text: taskId + " failed engine sound" },
      { type: "resource_link", uri: "https://private.invalid/untrusted" },
    ],
  };
  assert.equal((await finish(nonce, response)).status, "completed");
  assert.equal(proof(nonce).id, taskId);
  assert.doesNotMatch(JSON.stringify(proof(nonce)), /untrusted/);
  assert.deepEqual(calls, [{ tool: "sound.get_audio_result", args: { task_id: taskId } }]);
});

test("native pending receipt enforces the poll interval and keeps account binding", async (t) => {
  const { hub, io, run, prepare, finish, calls } = await setup(t);
  const { nonce, finishedAt } = await run();
  assert.equal(finishedAt, null);
  await prepare(nonce);
  const pending = await finish(nonce, raw(taskId, "pending", "Pending"));
  assert.equal(pending.status, "pending");
  assert.equal(pending.finishedAt, null);
  assert.deepEqual(calls, []);
  hub.db.prepare("UPDATE recovery SET details=json_set(details,'$.nextCheck',0) WHERE nonce=?").run(nonce);
  io.identity = "foreign";
  assert.equal((await soundStatus(hub, { nonce }, undefined, io)).status, "unknown");
  assert.deepEqual(calls, []);
});
