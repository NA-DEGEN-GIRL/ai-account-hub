import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { findExecutable } from "../src/process.js";
import {
  exportSoundFiles,
  preflightSoundFiles,
  resolveSoundSource,
  saveVoicePreview,
} from "../src/hub/sound-files.js";

// Mono WAV container fixtures. One inaudible sample tag distinguishes
// each segment so reordering, repetition or a changed join fails the test.
function fixtureWav(tag = 0, { float = false, rate = 8000 } = {}) {
  const width = float ? 4 : 2;
  const bytes = Buffer.alloc(44 + (rate * width) / 2);
  Buffer.from(
    "524946460000000057415645666d74201000000001000100401f0000803e0000020010006461746100000000",
    "hex",
  ).copy(bytes);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.writeUInt16LE(float ? 3 : 1, 20);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * width, 28);
  bytes.writeUInt16LE(width, 32);
  bytes.writeUInt16LE(width * 8, 34);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  bytes.writeUInt16LE(tag, 44);
  return bytes;
}
function fixture(t) {
  const home = fs.mkdtempSync(path.join(tmpdir(), "hub-join-"));
  const db = new DatabaseSync(":memory:");
  const hub = { home, state: path.join(home, "state"), db };
  db.exec(
    "CREATE TABLE job (nonce TEXT PRIMARY KEY,kind TEXT,accountId TEXT,state TEXT); CREATE TABLE recovery(nonce TEXT PRIMARY KEY,details TEXT)",
  );
  t.after(() => {
    db.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  function take(tag, sourceNonce, options = {}) {
    const nonce = randomUUID();
    preflightSoundFiles(hub, nonce);
    const folder = path.join(home, ".private", "sound", nonce);
    const stem = path.join(folder, "sound-0.5s-0123456789ab");
    const bytes = fixtureWav(tag, options);
    fs.writeFileSync(stem + ".wav", bytes, { mode: 0o600 });
    fs.writeFileSync(stem + ".dat", "opaque fixture", { mode: 0o600 });
    db.prepare("INSERT INTO job VALUES(?,'sound','login-a','completed')").run(nonce);
    const proof = {
      login: "registration",
      identity: "workspace",
      sourceNonce,
      extensionClip: options.extensionClip ?? !!sourceNonce,
    };
    db.prepare("INSERT INTO recovery VALUES(?,?)").run(nonce, JSON.stringify(proof));
    return { nonce, bytes, proof, stem, output: path.join(home, "state", "media", "sound", nonce) };
  }
  return { hub, take };
}
async function noMp3() {
  throw Error();
}
const options = (source, run = noMp3) => ({ extensionClip: true, sourceNonce: source.nonce, run });

test("source lookup verifies the matched private pair, never reads state data and counts only the last clip", async (t) => {
  const { hub, take } = fixture(t);
  const first = take(1);
  const next = take(2, first.nonce);
  await exportSoundFiles(hub, next.nonce, options(first));
  const originalOpen = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...args) => {
    assert.equal(String(file).endsWith(".dat"), false);
    return originalOpen(file, ...args);
  });
  assert.deepEqual(resolveSoundSource(hub, next.nonce), {
    statePath: next.stem + ".dat",
    seconds: 0.5,
    wavPath: next.stem + ".wav",
  });
  assert.throws(() => resolveSoundSource(hub, "../no"));
  const missing = randomUUID();
  assert.throws(() => resolveSoundSource(hub, missing));
  assert.equal(fs.existsSync(path.join(hub.home, ".private", "sound", missing)), false);
  fs.renameSync(next.stem + ".dat", path.join(path.dirname(next.stem), "sound-0.5s-ffffffffffff.dat"));
  assert.throws(() => resolveSoundSource(hub, next.nonce), /matching continuation/);
  fs.unlinkSync(first.stem + ".dat");
  assert.throws(() => resolveSoundSource(hub, first.nonce), /matching continuation/);
});

test("joined playback follows the full original chain, retains originals and verifies the combined MP3", async (t) => {
  const { hub, take } = fixture(t);
  const first = take(1),
    second = take(2, first.nonce),
    last = take(3, second.nonce);
  const prior = await exportSoundFiles(hub, second.nonce, options(first));
  assert.equal(prior.seconds, 1);
  fs.writeFileSync(prior.wavPath, "changed playback copy");
  const ffmpeg = !!findExecutable("ffmpeg");
  const result = await exportSoundFiles(hub, last.nonce, { sourceNonce: second.nonce, extensionClip: true });
  assert.equal(result.joined, true);
  assert.equal(result.seconds, 1.5);
  assert.equal(result.clipSeconds, 0.5);
  assert.equal(result.quietTailSeconds, 1.5);
  if (ffmpeg) assert.equal(result.mp3Path, path.join(last.output, "audio.mp3"));
  const joined = fs.readFileSync(result.wavPath);
  assert.equal(joined.readUInt32LE(4) + 8, joined.length);
  assert.equal(joined.readUInt32LE(40), joined.length - 44);
  const parts = [first, second, last];
  assert.deepEqual(joined.subarray(44), Buffer.concat(parts.map((p) => p.bytes.subarray(44))));
  for (const part of parts) {
    assert.deepEqual(fs.readFileSync(part.stem + ".wav"), part.bytes);
    assert.ok(fs.lstatSync(part.stem + ".dat").isFile());
  }
  assert.doesNotMatch(JSON.stringify(result), /\.private|\.dat|0123456789ab/);
  const reused = await exportSoundFiles(hub, last.nonce, options(second));
  assert.equal(reused.wavPath, result.wavPath);
  joined[44] = 7;
  fs.writeFileSync(result.wavPath, joined);
  await assert.rejects(exportSoundFiles(hub, last.nonce, options(second)), /verified Sound WAV/);
});

test("unmarked continuations remain standalone and stop the ancestry walk", async (t) => {
  const { hub, take } = fixture(t);
  const one = take(1),
    full = take(2, one.nonce, { extensionClip: false }),
    child = take(3, full.nonce);
  const standalone = await exportSoundFiles(hub, full.nonce, { sourceNonce: one.nonce, run: noMp3 });
  assert.equal(standalone.joined, undefined);
  assert.deepEqual(fs.readFileSync(standalone.wavPath), full.bytes);
  const result = await exportSoundFiles(hub, child.nonce, options(full));
  assert.equal(result.seconds, 1);
  assert.deepEqual(
    fs.readFileSync(result.wavPath).subarray(44),
    Buffer.concat([full.bytes.subarray(44), child.bytes.subarray(44)]),
  );
  await assert.rejects(exportSoundFiles(hub, full.nonce, options(one)), /verified Sound WAV/);
});

test("mismatched labels, identity changes, cycles and incompatible formats cannot publish a partial join", async (t) => {
  const { hub, take } = fixture(t);
  const parent = take(1),
    child = take(2, parent.nonce),
    other = take(3);
  await assert.rejects(exportSoundFiles(hub, child.nonce, options(other)), /verified Sound WAV/);
  const update = hub.db.prepare("UPDATE recovery SET details=? WHERE nonce=?");
  for (const changes of [
    { extensionClip: true, sourceNonce: child.nonce },
    { identity: "changed" },
    { login: "another" },
  ]) {
    update.run(JSON.stringify({ ...parent.proof, ...changes }), parent.nonce);
    await assert.rejects(exportSoundFiles(hub, child.nonce, options(parent)), /verified Sound WAV/);
    assert.deepEqual(fs.readdirSync(child.output), []);
  }
  update.run(JSON.stringify(parent.proof), parent.nonce);
  const different = take(4, parent.nonce, { rate: 16000 });
  await assert.rejects(exportSoundFiles(hub, different.nonce, options(parent)), /verified Sound WAV/);
  assert.deepEqual(fs.readdirSync(different.output), []);
  hub.db.prepare("UPDATE job SET accountId='other' WHERE nonce=?").run(parent.nonce);
  await assert.rejects(exportSoundFiles(hub, child.nonce, options(parent)), /verified Sound WAV/);
});

test("public auditions accept one verified VoiceCaster float32 WAV, reject ambiguous or unsafe inputs", async (t) => {
  const { hub } = fixture(t);
  const ref = "a".repeat(64);
  const bytes = fixtureWav(0, { float: true, rate: 48000 });
  const audio = { type: "audio", mimeType: "audio/wav", data: bytes.toString("base64") };
  const raw = { content: [{ type: "text", text: "untrusted" }, audio] };
  const file = await saveVoicePreview(hub, ref, raw);
  assert.equal(file, path.join(hub.state, "media", "sound-voices", ref + ".wav"));
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(await saveVoicePreview(hub, ref, raw), file);
  await assert.rejects(saveVoicePreview(hub, "../path", raw));
  await assert.rejects(saveVoicePreview(hub, ref, raw, { signal: AbortSignal.abort() }));
  const invalid = Buffer.from(bytes);
  invalid.writeFloatLE(Infinity, 44);
  for (const content of [
    [audio, audio],
    [{ type: "resource_link" }],
    [{ ...audio, data: audio.data + "!" }],
    [{ ...audio, data: invalid.toString("base64") }],
    [{ ...audio, mimeType: "audio/mpeg" }],
  ]) {
    await assert.rejects(saveVoicePreview(hub, "f".repeat(64), { content }), /verified Sound voice preview/);
  }
  const copy = path.join(hub.home, "copy.wav");
  fs.linkSync(file, copy);
  await assert.rejects(saveVoicePreview(hub, ref, raw), /verified Sound voice preview/);
  fs.unlinkSync(copy);
  const dir = path.dirname(file),
    old = path.join(hub.home, "old");
  fs.renameSync(dir, old);
  fs.symlinkSync(old, dir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(saveVoicePreview(hub, ref, raw), /verified Sound voice preview/);
});
