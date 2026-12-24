import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { withAccount } from "../src/hub/context.js";
import { soundPlan, generateSound, soundStatus, soundReplay } from "../src/hub/sound.js";
import { createSoundVoice, pinVoice, soundVoices, voicePlan } from "../src/hub/sound-voices.js";
import { NotSubmitted } from "../src/hub/accounts.js";
const item = { voice_id: "not-public-voice-id", description: "a fictional actor" };
const empty = { voices: [], next_after: null };
const sample = {
  name: "A",
  confirmed: true,
  scriptHint: "Separate sample",
  description: item.description,
  idempotencyKey: "create",
};
const text = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
const render = {
  seconds: 4,
  text: "안녕하세요.",
  prompt: "Speak slowly.",
  language: "Korean",
  seed: 0,
  idempotencyKey: "speak",
};
const id = "ag_" + "f".repeat(32);
const response = (status) => ({ structuredContent: { status, task_id: id } });
function setup(t, ...answers) {
  const root = mkdtempSync(path.join(tmpdir(), "hub-voices-"));
  const hub = new Hub(root);
  t.after(() => {
    hub.close();
    rmSync(root, { recursive: true, force: true });
  });
  const a = { id: "login", provider: "codex", mode: "profile" };
  hub.add(a);
  const calls = [];
  const io = {
    identity: "workspace",
    prepare() {},
    preview() {
      return "preview.wav";
    },
    async open() {
      return {
        identity: io.identity,
        close() {},
        async call(tool, args) {
          calls.push({ tool, args });
          const answer = answers.shift();
          if (answer instanceof Error) throw answer;
          return answer;
        },
      };
    },
    save() {
      return { wav: true, state: true };
    },
    export() {
      return { seconds: 4, wavPath: "speech.wav" };
    },
  };
  const run = (fn) => withAccount(hub, a, fn);
  return {
    hub,
    calls,
    io,
    answers,
    list: (args = {}) => run(() => soundVoices(args, undefined, io)),
    create: (args = sample) => run(() => createSoundVoice(args, undefined, io)),
    speak: (voice) => run(() => generateSound({ ...render, voice }, undefined, io)),
  };
}

test("voice approval, timed lines and stable reference validation precede all network calls", async (t) => {
  const { create, calls } = setup(t);
  for (const confirmed of [false, undefined, "yes"]) await assert.rejects(create({ ...sample, confirmed }));
  const voice = "v_" + "b".repeat(64);
  const args = { ...render, voice };
  assert.deepEqual(soundPlan(args).transcript, [{ text: render.text, start: 0, end: 3.6 }]);
  const line = { text: "a", start: 0, end: 1 };
  for (const patch of [
    { text: undefined },
    { voice: "raw" },
    { seconds: 1.12 },
    { transcript: [line] },
    ...[[line, line], [{ ...line, end: 9 }], [{ ...line, start: 1 }]].map((transcript) => ({
      text: undefined,
      transcript,
    })),
  ])
    assert.throws(() => soundPlan({ ...args, ...patch }));
  assert.deepEqual(calls, []);
});
test("personal voices round trip privately across list, query, replay, speech and status", async (t) => {
  const { hub, create, list, speak, calls } = setup(
    t,
    text(empty),
    text(item),
    text({ voices: [item] }),
    text(item),
    text(item),
    response("unconfirmed"),
    response("completed"),
  );
  const saved = await create();
  assert.equal(saved.status, "completed");
  assert.equal((await create()).reused, true);
  assert.equal((await soundStatus(hub, { nonce: saved.nonce })).voice, saved.voice);
  const page = await list();
  assert.equal(page.voices[0].name, sample.name);
  const { voice } = page.voices[0];
  assert.equal(voice, saved.voice);
  const lookup = await list({ voice });
  assert.equal(lookup.previewPath, undefined);
  assert.equal(calls[3].args.include_preview, false);
  const args = { voice };
  pinVoice(hub, args);
  assert.equal(args.account, "login");
  assert.throws(() => pinVoice(hub, { voice, account: "other" }));
  assert.throws(() => pinVoice(hub, { voice: "v_" + "a".repeat(64) }));
  const result = await speak(voice);
  assert.equal(result.wavPath, "speech.wav");
  assert.equal(soundReplay(hub, { ...render, voice }).reused, true);
  assert.throws(() => soundReplay(hub, { ...render, voice, prompt: "different" }));
  const [first, retry] = calls.slice(-2);
  assert.equal(first.tool, "sound.extend_audio");
  assert.equal(first.args.voice_id, item.voice_id);
  assert.equal(first.args.seed, 0);
  assert.deepEqual(first.args.caption, { description: render.prompt, language: "Korean" });
  assert.deepEqual(retry, { tool: first.tool, args: { ...first.args, retry_task_id: id } });
  assert.doesNotMatch(JSON.stringify([saved, page, lookup, result]), /not-public-voice-id|workspace|ag_ffff/);
  assert.equal(calls.filter((c) => c.tool === "sound.create_voice").length, 1);
});
test("private cursors are opaque, workspace bound and invalid for the public catalog", async (t) => {
  const { hub, list, io, calls } = setup(t, text({ voices: [item], next_after: "secret-page" }), text(empty));
  const page = await list();
  const after = page.nextAfter;
  assert.ok(after && !JSON.stringify(page).includes("secret-page"));
  const args = { after };
  pinVoice(hub, args);
  assert.equal(args.account, "login");
  await list({ after });
  assert.equal(calls[1].args.after, "secret-page");
  await assert.rejects(list({ after, source: "voicecaster" }));
  io.identity = "another workspace";
  await assert.rejects(list({ after }));
  assert.equal(calls.length, 2);
});
test("VoiceCaster requires a complete distinct public catalog and matching preview", async (t) => {
  const catalog = { voices: [item], total: 1, source: "voicecaster" };
  const { list, calls } = setup(
    t,
    { structuredContent: catalog },
    text(item),
    text({ ...item, voice_id: "incorrect" }),
    text({ ...catalog, total: 2 }),
    text({ ...catalog, next_after: "more" }),
  );
  const page = await list({ source: "voicecaster" });
  assert.deepEqual(calls[0].args, { source: "voicecaster" });
  const { voice } = page.voices[0];
  assert.equal((await list({ voice })).previewPath, "preview.wav");
  assert.equal(calls[1].args.include_preview, true);
  await assert.rejects(list({ voice }));
  await assert.rejects(list({ source: "voicecaster" }));
  await assert.rejects(list({ source: "voicecaster" }));
});
test("workspace change or missing speaker stops before a speech request", async (t) => {
  for (const changed of [true, false]) {
    const { list, io, speak, calls } = setup(
      t,
      text({ voices: [item] }),
      text({ ...item, voice_id: "another" }),
    );
    const { voice } = (await list()).voices[0];
    if (changed) io.identity = "another";
    await assert.rejects(speak(voice), NotSubmitted);
    assert.ok(!calls.some((c) => c.tool === "sound.extend_audio"));
  }
});
test("uncertain voice save never resubmits, including with another key", async (t) => {
  const { create, calls, hub } = setup(t, text(empty), Error("private details"), text(empty));
  const unknown = await create();
  assert.equal(unknown.status, "unknown");
  assert.equal((await create({ ...sample, name: "renamed", idempotencyKey: "new" })).nonce, unknown.nonce);
  assert.equal((await soundStatus(hub, { nonce: unknown.nonce })).status, "unknown");
  assert.equal(calls.length, 3);
  assert.ok(!JSON.stringify(unknown).includes("private details"));
});
test("one unique new match may resolve an uncertain save, blocks never retry", async (t) => {
  const { create, calls } = setup(t, text(empty), Error("interrupted"), text({ voices: [item] }));
  assert.equal((await create()).status, "completed");
  assert.equal(calls.length, 3);
  const denied = setup(t, text(empty), {
    isError: true,
    content: [{ type: "text", text: "moderation_blocked" }],
  });
  assert.equal((await denied.create()).status, "failed");
  assert.equal(denied.calls.length, 2);
  assert.deepEqual(voicePlan(sample), {
    description: sample.description,
    script_hint: sample.scriptHint,
  });
});
