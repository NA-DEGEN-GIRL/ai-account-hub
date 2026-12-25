import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { findExecutable } from "../src/process.js";
import { allowedPath } from "../src/hub/paths.js";
import {
  exportSoundFiles,
  preflightSoundFiles,
  resolveSoundSource,
  saveSoundFiles,
  soundFileState,
} from "../src/hub/sound-files.js";

function setup(t) {
  const home = fs.mkdtempSync(path.join(tmpdir(), "hub-sound-"));
  const hub = {
    home,
    canonicalHome: fs.realpathSync.native(home),
    state: path.join(home, "state"),
    exchange: path.join(home, "exchange"),
  };
  const nonce = randomUUID();
  const original = path.join(home, ".private", "sound", nonce);
  const output = path.join(hub.state, "media", "sound", nonce);
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  preflightSoundFiles(hub, nonce);
  const save = (content, fetchImpl = download, signal) =>
    saveSoundFiles(hub, nonce, { content }, { fetchImpl, signal });
  return { hub, nonce, original, output, save };
}

// A half-second of digital silence for container and level checks.
const silence = Buffer.alloc(44 + 8000);
Buffer.from(
  "524946460000000057415645666d74201000000001000100401f0000803e0000020010006461746100000000",
  "hex",
).copy(silence);
silence.writeUInt32LE(silence.length - 8, 4);
silence.writeUInt32LE(silence.length - 44, 40);
const stateBytes = Buffer.from("opaque fixture");
function link(ext, id = "0123456789ab") {
  return {
    type: "resource_link",
    uri: "sediment://fixture",
    name: "sound-0.5s-" + id + "." + ext,
    mimeType: ext === "wav" ? "audio/wav" : "application/octet-stream",
    size: ext === "wav" ? silence.length : stateBytes.length,
    _meta: { "openai/downloadUrl": "https://sdmnt1.oaiusercontent.com/" + ext + "?sig=private-test" },
  };
}
const wav = link("wav");
const state = link("dat");
const download = async (url) => new Response(url.includes("/wav?") ? silence : stateBytes);
const noMp3 = async () => {
  throw Error("private-test");
};

test("exports a byte-identical WAV and keeps matching originals out of allowed media paths", async (t) => {
  const { hub, nonce, original, output, save } = setup(t);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([options.redirect, options.credentials, !!options.signal]);
    return download(url);
  };
  assert.deepEqual(await save([state, wav, wav], fetchImpl), { wav: true, state: true });
  assert.deepEqual(calls, [
    ["error", "omit", true],
    ["error", "omit", true],
  ]);
  assert.deepEqual(fs.readdirSync(original).sort(), [state.name, wav.name]);
  assert.throws(() => allowedPath(hub, path.join(original, state.name), true));
  assert.throws(() => preflightSoundFiles(hub, nonce));
  const result = await exportSoundFiles(hub, nonce, { run: noMp3 });
  assert.equal(result.wavPath, path.join(output, "audio.wav"));
  assert.equal(allowedPath(hub, result.wavPath, true), fs.realpathSync(result.wavPath));
  assert.deepEqual(fs.readFileSync(result.wavPath), silence);
  assert.deepEqual(fs.readdirSync(output), ["audio.wav"]);
  assert.equal(result.mp3Path, undefined);
  assert.equal(result.seconds, 0.5);
  assert.equal(result.sampleRate, 8000);
  assert.equal(result.channels, 1);
  assert.equal(result.peakDbfs, null);
  assert.equal(result.rmsDbfs, null);
  assert.equal(result.nearSilent, true);
  assert.equal(result.quietTailSeconds, 0.5);
  assert.match(result.warnings.join(" "), /MP3/);
  assert.doesNotMatch(JSON.stringify(result), /private-test|\.dat|sediment:|oaiusercontent|0123456789ab/);
  if (process.platform !== "win32") {
    for (const file of [result.wavPath, path.join(original, state.name), path.join(original, wav.name)])
      assert.equal(fs.statSync(file).mode & 0o077, 0);
  }
});

test("a missing continuation is recoverable once by the caller without refetching a matched WAV", async (t) => {
  const { hub, nonce, save } = setup(t);
  assert.deepEqual(await save([wav, link("dat", "ffffffffffff")]), { wav: true, state: false });
  const before = await exportSoundFiles(hub, nonce, { run: noMp3 });
  assert.match(before.warnings.join(" "), /continuation/);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(new URL(url).pathname);
    return download(url);
  };
  await save([link("wav", "ffffffffffff"), link("dat", "ffffffffffff")], fetchImpl);
  await save([wav, state], fetchImpl);
  await save([wav, state], fetchImpl);
  assert.deepEqual(calls, ["/dat"]);
  assert.deepEqual(soundFileState(hub, nonce), { wav: true, state: true });
  const result = await exportSoundFiles(hub, nonce, { run: noMp3 });
  assert.doesNotMatch(result.warnings.join(" "), /continuation/);
});

test("legacy state warns that extension is unavailable and current state takes precedence", async (t) => {
  const legacy = setup(t);
  await legacy.save([wav, link("latents")]);
  const audio = await exportSoundFiles(legacy.hub, legacy.nonce, { run: noMp3 });
  assert.match(audio.warnings.join(" "), /legacy continuation format cannot/i);
  assert.doesNotMatch(JSON.stringify(audio), /latents|0123456789ab/);
  assert.throws(() => resolveSoundSource(legacy.hub, legacy.nonce), /matching continuation/);

  const current = setup(t);
  await current.save([link("latents"), wav, state]);
  const ready = await exportSoundFiles(current.hub, current.nonce, { run: noMp3 });
  assert.doesNotMatch(ready.warnings.join(" "), /continuation/);
  assert.equal(
    resolveSoundSource(current.hub, current.nonce).statePath,
    path.join(current.original, state.name),
  );
});

test("invalid metadata, redirects, truncation, excessive bytes, and bad WAVs are never published", async (t) => {
  const { hub, nonce, original, save } = setup(t);
  const invalid = [
    { uri: "file:///tmp/example.wav" },
    { name: "../" + wav.name },
    { type: "audio" },
    { size: -2 },
    { size: 1.25 },
    { size: 116_000_001 },
    { mimeType: "application/octet-stream" },
    ...[
      "http://sdmnt1.oaiusercontent.com/item",
      "https://sdmnt1.oaiusercontent.com.evil.test/a",
      "https://sdmnt1.oaiusercontent.com@127.0.0.1/x",
      "https://sdmnt1.oaiusercontent.com:4321/x",
      "file:///etc/passwd",
      "https://sdmnt1.oaiusercontent.com\\@evil.test/",
    ].map((url) => ({ _meta: { "openai/downloadUrl": url } })),
  ].map((patch) => ({ ...wav, ...patch }));
  let calls = 0;
  await save([...invalid, { ...state, size: 10 * 1024 * 1024 + 1 }], async () => {
    calls++;
  });
  await save([wav, link("wav", "ffffffffffff")], async () => {
    calls++;
  });
  assert.equal(calls, 0);
  const broken = Buffer.from(silence);
  broken.writeUInt32LE(5, 40);
  for (const respond of [
    () => new Response(silence, { status: 302 }),
    () => new Response(silence.subarray(1)),
    () => new Response(Buffer.alloc(silence.length + 1)),
    () => new Response(broken),
    () => {
      throw Error(wav._meta["openai/downloadUrl"]);
    },
  ]) {
    assert.deepEqual(await save([wav], respond), { wav: false, state: false });
    assert.deepEqual(fs.readdirSync(original), []);
  }
  assert.deepEqual(await save([link("latents")]), { wav: false, state: true });
  await assert.rejects(exportSoundFiles(hub, nonce), /^Error: Could not export a verified Sound WAV$/);
  assert.deepEqual(await save([wav]), { wav: true, state: true });
});

test("unsafe job IDs, symlinked parents, hard-linked originals and modified exports fail closed", async (t) => {
  const { hub, nonce, original, output, save } = setup(t);
  assert.throws(() => preflightSoundFiles(hub, "../outside"));
  assert.throws(() => soundFileState(hub, "not-a-job-id"));
  await save([wav, state]);
  const linked = path.join(hub.home, "copy.dat");
  fs.linkSync(path.join(original, state.name), linked);
  assert.throws(() => soundFileState(hub, nonce));
  fs.unlinkSync(linked);
  const target = path.join(output, "audio.wav");
  fs.writeFileSync(target, "do not replace", { mode: 0o600 });
  await assert.rejects(exportSoundFiles(hub, nonce), /verified Sound WAV/);
  assert.equal(fs.readFileSync(target, "utf8"), "do not replace");
  const old = path.join(hub.home, "saved-originals");
  fs.renameSync(original, old);
  fs.symlinkSync(old, original, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => soundFileState(hub, nonce));
  await assert.rejects(save([wav]), /Could not store Sound files/);
});

test("verified MP3 export uses a local WAV only and checks decoding duration", async (t) => {
  const { hub, nonce, save, output } = setup(t);
  await save([wav, state]);
  const run = async (_, args, options) => {
    assert.equal(options.cwd, output);
    assert.doesNotMatch(JSON.stringify(args), /private-test|sediment:|oaiusercontent/);
    if (args.includes("audio.wav")) fs.writeFileSync(path.join(output, args.at(-1)), "bad sample");
    return { stdout: "out_time_us=5000000\nprogress=end\n" };
  };
  const bad = await exportSoundFiles(hub, nonce, { run });
  assert.equal(bad.mp3Path, undefined);
  assert.deepEqual(fs.readdirSync(output), ["audio.wav"]);
  if (!findExecutable("ffmpeg")) return;
  const result = await exportSoundFiles(hub, nonce);
  assert.equal(result.mp3Path, path.join(output, "audio.mp3"));
  assert.deepEqual(fs.readdirSync(output).sort(), ["audio.mp3", "audio.wav"]);
});
