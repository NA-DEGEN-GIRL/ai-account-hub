import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { withHub } from "../src/hub/context.js";
import { generateGrokVideo } from "../src/grok-video.js";
import { saveGrokVideo } from "../src/video-files.js";
import { videoStatus } from "../src/video-jobs.js";
import { LlmRouterError } from "../src/core.js";
import { tempDir } from "./helpers.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGP4z8DwnxLMMGrAqAGjBgwXAwAwxP4QHCfkAAAAAABJRU5ErkJggg==",
  "base64"
);
const clip = Buffer.from("000000106674797069736F6D00000000000000106D6F6F760000000866726565000000106D6461740102030405060708", "hex");

async function setup(t) {
  const stateDir = await tempDir(t, "router-grok-");
  const file = path.join(stateDir, "private source.png");
  await fs.writeFile(file, png);
  return { stateDir, file, ref: { path: file, role: "character" } };
}

function simulate(handle) {
  return async (command, args, { cwd, onStdoutLine, killTree }) => {
    assert.equal(command, "grok");
    assert.equal(killTree, true);
    const value = (key) => args[args.indexOf(key) + 1];
    const prompt = await fs.readFile(value("--prompt-file"), "utf8");
    assert.doesNotMatch(prompt, /private source/);
    assert.doesNotMatch(prompt, /@/);
    const request = JSON.parse(prompt.split("\n").at(-1));
    const media = { type: "GenerateVideo", path: path.join(cwd, "clip.mp4"), filename: "clip.mp4" };
    const event = {
      type: "tool_call", subtype: "completed", session_id: value("--session-id"),
      tool_call: { function: { name: "GenerateVideo", arguments: JSON.stringify(request), result: { success: media } } }
    };
    await fs.writeFile(media.path, clip);
    await handle({ request, media, event, cwd });
    onStdoutLine("incomplete line");
    onStdoutLine(JSON.stringify({ type: "result", result: "private response" }));
    onStdoutLine(JSON.stringify(event));
    return { code: 0, elapsedMs: 12, stderr: "" };
  };
}

test("Grok video keeps 14 ordered references separate from pinned first, last and timed frames", async (t) => {
  const { stateDir, file, ref } = await setup(t);
  const referenceImages = Array.from({ length: 14 }, (_, i) => ({ ...ref, role: `role ${i}` }));
  const result = await generateGrokVideo({
    stateDir, prompt: "Start on <IMAGE_0> and include <IMAGE_14>. Keep @Image1.", firstFramePath: file, lastFramePath: file,
    referenceImages, durationSeconds: 15, resolution: "720p", aspectRatio: "3:2",
    keyframes: [0.5, 2, 7, 14.9].map((timestampSeconds) => ({ path: file, timestampSeconds }))
  }, simulate(async ({ request, cwd }) => {
    const staged = (i) => path.join(cwd, `reference-${i}.png`);
    assert.match(request.prompt, /Keep @Image1\./);
    assert.equal(request.image_path, staged(1));
    assert.equal(request.last_frame_path, staged(16));
    assert.deepEqual(request.reference_image_paths, referenceImages.map((_, i) => staged(i + 2)));
    assert.deepEqual(request.keyframes[3], { image_path: staged(20), timestamp_s: 14.9 });
    assert.deepEqual(await fs.readFile(staged(20)), png);
    assert.equal(request.duration, 15);
    assert.equal(request.aspect_ratio, "3:2");
    assert.equal(request.resolution, "720p");
    assert.match(request.prompt, /<IMAGE_1>: role 0\n<IMAGE_2>: role 1\n/);
    assert.match(request.prompt, /<IMAGE_14>: role 13$/);
  }));
  assert.deepEqual(await fs.readFile(result.videoPath), clip);
  assert.doesNotMatch(JSON.stringify(result), /private response/);
});

test("Grok video supports text and a standalone starting image at 1080p", async (t) => {
  const { stateDir, file } = await setup(t);
  for (const firstFramePath of [undefined, file]) {
    await generateGrokVideo({ prompt: "a fox", stateDir, resolution: "1080p", firstFramePath },
      simulate(({ request }) => {
        assert.equal(Boolean(request.image_path), Boolean(firstFramePath));
        assert.equal(request.reference_image_paths, undefined);
        assert.equal(request.aspect_ratio, undefined);
        assert.equal(request.duration, 6);
      }));
  }
});

test("Grok video rejects invalid references, tags, settings and keyframe times before invoking the CLI", async (t) => {
  const { stateDir, file, ref } = await setup(t);
  const at = (timestampSeconds) => ({ path: file, timestampSeconds });
  let calls = 0;
  for (const fields of [
    { prompt: "" }, { referenceImages: [] }, { referenceImages: Array(15).fill(ref) },
    { prompt: "<IMAGE_1>", referenceImages: [ref] }, { prompt: "<image_0>", firstFramePath: file },
    { prompt: "<IMAGE_0>", lastFramePath: file }, { referenceImages: [{ ...ref, role: "<IMAGE_2>" }] },
    { keyframes: [at(6)] }, { keyframes: [at(2), at(2)] }, { keyframes: [at(1), at(0.5)] },
    { keyframes: [at(0)] }, { keyframes: [1, 2, 3, 4, 5].map(at) }, { resolution: "1080p", keyframes: [at(1)] },
    { resolution: "1080p", lastFramePath: file }, { resolution: "1080p", referenceImages: [ref] },
    { aspectRatio: "21:9" }, { durationSeconds: 1.5 }, { durationSeconds: 16 }, { resolution: "4k" }
  ]) {
    await assert.rejects(generateGrokVideo({ prompt: "test", stateDir, ...fields }, () => calls++), LlmRouterError);
  }
  await assert.rejects(generateGrokVideo({
    prompt: "test", stateDir, referenceImages: [ref], lastFramePath: "https://example.org/frame.png"
  }, () => calls++), /lastFramePath/);
  assert.deepEqual(await fs.readdir(path.join(stateDir, "media")), []);
  assert.equal(calls, 0);
});

test("Grok video only accepts a fresh verified MP4 from this session's matching completed video call", async (t) => {
  const { stateDir, ref } = await setup(t);
  const options = { prompt: "a fox", referenceImages: [ref], stateDir };
  for (const change of [
    ({ event }) => { event.session_id = "other"; },
    ({ event }) => { event.subtype = "started"; },
    ({ event }) => { event.tool_call.function.name = "search_tool"; },
    ({ event }) => { event.tool_call.function.arguments = "{}"; },
    ({ media }) => { media.type = "SearchTool"; },
    async ({ media }) => { await fs.writeFile(media.path, "bad clip"); },
    async ({ media }) => { await fs.utimes(media.path, 1, 1); },
    async ({ media }) => { media.path = path.join(stateDir, "clip.mp4"); await fs.writeFile(media.path, clip); }
  ]) {
    await assert.rejects(generateGrokVideo(options, simulate(change)), (error) => {
      assert.ok(error.details.sessionId);
      assert.doesNotMatch(JSON.stringify(error.details), /private response/);
      return true;
    });
  }
});

test("Grok video does not resubmit timed out or cancelled jobs or expose raw CLI logs", async (t) => {
  const { stateDir } = await setup(t);
  for (const flag of ["timedOut", "cancelled"]) {
    let calls = 0;
    await assert.rejects(generateGrokVideo({ stateDir, prompt: "test" }, async () => {
      calls++;
      throw new LlmRouterError("stopped", { [flag]: true, stderr: "private diagnostic" });
    }), (error) => {
      assert.equal(error.details[flag], true);
      assert.ok(error.details.sessionId);
      assert.doesNotMatch(JSON.stringify(error), /private diagnostic/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("Grok recovers a verified completed call after a timeout and checks the saved MP4 on replay", async (t) => {
  const { stateDir, ref } = await setup(t);
  const options = { stateDir, prompt: "a fox", referenceImages: [ref], idempotencyKey: "one-clip" };
  const result = await generateGrokVideo(options, async (...args) => {
    await simulate(() => {})(...args);
    throw new LlmRouterError("stopped", { timedOut: true, stderr: "private log" });
  });
  assert.equal(result.recovered, true);
  assert.equal(result.timedOut, true);
  assert.equal(result.success, true);
  assert.doesNotMatch(JSON.stringify(result), /private log/);
  assert.deepEqual(await fs.readFile(result.videoPath), clip);
  assert.equal((await videoStatus({ stateDir, nonce: result.nonce })).videoPath, result.videoPath);
  const replay = await generateGrokVideo(options, assert.fail);
  assert.equal(replay.reused, true);
  assert.equal(replay.nonce, result.nonce);
  await fs.writeFile(result.videoPath, "truncated");
  const missing = await generateGrokVideo(options, assert.fail);
  assert.equal(missing.status, "unknown");
  assert.equal(missing.videoPath, undefined);
  await assert.rejects(generateGrokVideo({ ...options, durationSeconds: 10 }, assert.fail),
    (error) => error.details.code === "IDEMPOTENCY_CONFLICT");
});

test("a text-only Grok video preserves its MP4 but reports missing submission settings", async (t) => {
  const { stateDir } = await setup(t);
  for (const value of [undefined, "{}"]) {
    const options = { stateDir, prompt: "a fox", aspectRatio: "16:9", idempotencyKey: "no-settings-" + (value ? "partial" : "absent") };
    const video = await generateGrokVideo(options, simulate(({ event }) => {
      event.tool_call.function.arguments = value;
    }));
    assert.deepEqual(await fs.readFile(video.videoPath), clip);
    for (const response of [video, await generateGrokVideo(options, assert.fail)]) {
      assert.deepEqual(response.grokReceipt.unverifiedSettings, ["prompt", "duration", "aspect_ratio", "resolution"]);
      assert.match(response.warning, /did not confirm/);
    }
  }
});

test("Grok does not recover a mismatched completed event even when it leaves a valid clip", async (t) => {
  const { stateDir, ref } = await setup(t);
  const options = { stateDir, prompt: "a fox", referenceImages: [ref], idempotencyKey: "mismatch" };
  await assert.rejects(generateGrokVideo(options, simulate(({ event }) => {
    event.tool_call.function.arguments = "{}";
  })), /did not match/);
  const replay = await generateGrokVideo(options, assert.fail);
  assert.equal(replay.status, "unknown");
  assert.equal(replay.success, false);
});

test("a Grok receipt persisted before process exit also recovers an already copied file", async (t) => {
  const { stateDir } = await setup(t);
  const options = { stateDir, prompt: "a still sea", idempotencyKey: "checkpoint" };
  let checkpoint;
  const video = await generateGrokVideo(options, async (...args) => {
    const result = await simulate(() => {})(...args);
    const file = (await fs.readdir(path.join(stateDir, "video-jobs"))).find((name) => name.endsWith(".json"));
    checkpoint = await fs.readFile(path.join(stateDir, "video-jobs", file), "utf8");
    return result;
  });
  const record = JSON.parse(checkpoint);
  assert.equal(record.status, "running");
  const receipt = await fs.readFile(path.join(stateDir, "video-jobs", record.nonce + ".json.receipt"), "utf8");
  assert.equal(JSON.parse(receipt).jobCompleted, true);
  assert.doesNotMatch(checkpoint + receipt, /a still sea|private response|checkpoint/);
  record.deadline = 1;
  await fs.writeFile(path.join(stateDir, "video-jobs", video.nonce + ".json"), JSON.stringify(record));
  const found = await videoStatus({ stateDir, nonce: video.nonce });
  assert.equal(found.recovered, true);
  assert.equal(found.videoPath, video.videoPath);
  assert.equal((await generateGrokVideo(options, assert.fail)).reused, true);
});

test("a Grok completion line arriving after a timeout cannot be overwritten by the unknown state", async (t) => {
  const { stateDir } = await setup(t);
  const options = { stateDir, prompt: "dawn", idempotencyKey: "late-event" };
  let late;
  const run = async (command, args, config) => {
    await simulate(() => {})(command, args, {
      ...config,
      onStdoutLine(line) {
        if (line.includes('"tool_call"')) late = () => config.onStdoutLine(line);
      }
    });
    throw new LlmRouterError("timed out", { timedOut: true });
  };
  await assert.rejects(generateGrokVideo(options, run), /timed out/);
  late();
  const found = await generateGrokVideo(options, assert.fail);
  assert.equal(found.status, "completed");
  assert.equal(found.recovered, true);
  assert.deepEqual(await fs.readFile(found.videoPath), clip);
});

test("only a proven launch failure frees a video key for an explicit retry", async (t) => {
  const { stateDir } = await setup(t);
  const options = { stateDir, prompt: "wind", idempotencyKey: "installation" };
  let failed;
  await assert.rejects(generateGrokVideo(options, async () => {
    throw new LlmRouterError("CLI not installed", { notSubmitted: true });
  }), (error) => {
    failed = error.details.nonce;
    return error.details.retryable && error.details.status === "failed_not_submitted";
  });
  const result = await generateGrokVideo(options, simulate(() => {}));
  assert.notEqual(result.nonce, failed);
  assert.equal(result.success, true);
  assert.equal((await videoStatus({ stateDir, nonce: failed })).status, "failed_not_submitted");
  assert.equal((await generateGrokVideo(options, assert.fail)).nonce, result.nonce);
});

test("standalone Grok media honors GROK_HOME without lending it to managed accounts", async (t) => {
  const { stateDir } = await setup(t);
  const home = path.join(stateDir, "custom-home");
  const assets = path.join(home, "agent-host", "projects", "first", "assets");
  await fs.mkdir(assets, { recursive: true });
  const media = { path: path.join(assets, "native.mp4"), filename: "native.mp4" };
  await fs.writeFile(media.path, clip);
  const previous = process.env.GROK_HOME;
  process.env.GROK_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previous;
  });
  await assert.rejects(withHub({}, () => saveGrokVideo(media, stateDir, 0)), /unexpected MP4 asset/);
  const copy = await saveGrokVideo(media, stateDir, 0);
  assert.deepEqual(await fs.readFile(copy.videoPath), clip);
});

test("only an interrupted private Grok publication link can be removed during recovery", async (t) => {
  const { stateDir } = await setup(t);
  const media = { path: path.join(stateDir, "native.mp4"), filename: "native.mp4" };
  const target = path.join(stateDir, "grok.mp4");
  const tmp = path.join(stateDir, ".grok-50a73c9c-b6d4-476e-b7d7-271958381f48.tmp");
  const other = path.join(stateDir, "unrelated.tmp");
  await fs.writeFile(media.path, clip);
  await fs.writeFile(target, clip);
  await fs.link(target, other);
  await assert.rejects(saveGrokVideo(media, stateDir, 0, stateDir));
  assert.deepEqual(await fs.readFile(other), clip);
  await fs.rename(other, tmp);
  const copy = await saveGrokVideo(media, stateDir, 0, stateDir);
  assert.equal(copy.videoPath, target);
  assert.deepEqual(await fs.readFile(copy.videoPath), clip);
  await assert.rejects(fs.stat(tmp), { code: "ENOENT" });
  assert.equal((await fs.stat(target)).nlink, 1);
});

test("an interrupted Grok copy leaves the destination available for local recovery", async (t) => {
  const { stateDir } = await setup(t);
  const options = { stateDir, prompt: "sunrise", idempotencyKey: "copy-interrupted" };
  const copy = t.mock.method(fs, "copyFile", async (_source, destination) => {
    await fs.writeFile(destination, clip.subarray(0, 12));
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  let cwd;
  await assert.rejects(generateGrokVideo(options, simulate(() => {})), (error) => {
    cwd = error.details.cwd;
    return error.message === "disk full" && error.details.status === "unknown";
  });
  copy.mock.restore();
  const names = await fs.readdir(cwd);
  assert.ok(!names.includes("grok.mp4") && !names.some((name) => name.endsWith(".tmp")));
  const found = await videoStatus({ stateDir, idempotencyKey: options.idempotencyKey });
  assert.equal(found.recovered, true);
  assert.deepEqual(await fs.readFile(found.videoPath), clip);
  assert.equal((await generateGrokVideo(options, assert.fail)).nonce, found.nonce);
});
