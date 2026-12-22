import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { videoStatus } from "../src/video-jobs.js";
import { listRequests, pruneState } from "../src/history.js";
import { LlmRouterError } from "../src/core.js";
import { generateMuseVideo } from "../src/muse-video.js";
import { IS_WINDOWS, tempDir } from "./helpers.js";

function box(type, payload = "") {
  const bytes = Buffer.alloc(8 + payload.length);
  bytes.writeUInt32BE(bytes.length, 0);
  bytes.write(type, 4);
  bytes.write(payload, 8);
  return bytes;
}

const ftyp = box("ftyp", "isom0000");
const moov = box("moov", "metadata");
const mdat = box("mdat", "clipdata");
const mp4 = Buffer.concat([ftyp, moov, mdat]);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGP4z8DwnxLMMGrAqAGjBgwXAwAwxP4QHCfkAAAAAABJRU5ErkJggg==",
  "base64"
);
const completed = {
  success: true,
  answer: "Job a123 saved /somewhere/else.mp4",
  elapsedMs: 1234,
  responsePath: "response.md",
  rawResponsePath: "raw.log"
};

test("Muse video requests one native clip, isolated per call, and checks the file on disk", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  const signal = new AbortController().signal;
  const onProgress = () => {};
  const options = { prompt: "종이배가 떠간다", model: "muse-spark-1.2", stateDir, signal, onProgress };
  const ask = async (request) => {
    assert.equal(request.provider, "muse");
    assert.equal(request.museVideo, true);
    assert.equal(request.model, options.model);
    assert.equal(request.signal, signal);
    assert.equal(request.onProgress, onProgress);
    assert.equal(request.cwd, path.join(stateDir, "media", request.nonce));
    assert.match(request.markdown, /exactly one 4-second 16:9 .*Muse Video 2/);
    assert.match(request.markdown, /종이배가 떠간다/);
    const dir = path.join(request.cwd, "generated_videos");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "clip.MP4"), mp4);
    return completed;
  };
  const first = await generateMuseVideo(options, ask);
  assert.equal(first.status, "completed");
  for (const [key, value] of Object.entries(completed)) assert.equal(first[key], value);
  assert.equal(first.provider, "muse");
  assert.equal(first.videoPath, path.join(first.cwd, "generated_videos", "clip.MP4"));
  assert.equal(first.bytes, mp4.length);
  const second = await generateMuseVideo(options, ask);
  assert.notEqual(first.nonce, second.nonce);
  if (!IS_WINDOWS) assert.equal((await fs.stat(first.cwd)).mode & 0o777, 0o700);
});

test("Muse video handles extended box lengths and a final mdat extending to EOF", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  const extended = box("moov", "00000000metadata");
  extended.writeUInt32BE(1);
  extended.writeBigUInt64BE(BigInt(extended.length), 8);
  const last = box("mdat", "clipdata");
  last.writeUInt32BE(0);
  const data = Buffer.concat([ftyp, extended, box("free"), last]);
  const result = await generateMuseVideo({ stateDir, prompt: "sunset" }, async ({ cwd }) => {
    const dir = path.join(cwd, "generated_videos");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "clip.mp4"), data);
    return completed;
  });
  assert.equal(result.bytes, data.length);
});

test("Muse video rejects bad settings before starting a paid job", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  for (const options of [
    { prompt: " " }, { durationSeconds: 3 }, { durationSeconds: 31 }, { durationSeconds: 5.5 }, { aspectRatio: "2:1" }
  ]) {
    await assert.rejects(
      generateMuseVideo({ stateDir, prompt: "sunset", ...options }, assert.fail),
      (error) => error instanceof LlmRouterError && error.message.startsWith(Object.keys(options)[0])
    );
  }
  assert.deepEqual(await fs.readdir(stateDir), []);
});

test("Muse video binds 20 references by position without exposing the source paths", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  const source = path.join(stateDir, "비 오는 골목 (private).png");
  await fs.writeFile(source, png);
  const referenceImages = Array.from({ length: 20 }, (_, i) => ({ path: source, role: `Detail ${i + 1}` }));
  await generateMuseVideo({ stateDir, referenceImages, prompt: "Move from @Image1 to @Image20" }, async (request) => {
    assert.deepEqual(request.museImages, referenceImages.map((_, i) => `reference-${i + 1}.png`));
    assert.ok(!request.markdown.includes("private"));
    assert.match(request.markdown, /@Image20 = .\/reference-20.png .*"Detail 20"/);
    const copy = path.join(request.cwd, request.museImages[19]);
    assert.deepEqual(await fs.readFile(copy), png);
    if (!IS_WINDOWS) assert.equal((await fs.stat(copy)).mode & 0o777, 0o600);
    const dir = path.join(request.cwd, "generated_videos");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "clip.mp4"), mp4);
    return completed;
  });
  assert.deepEqual(await fs.readFile(source), png);
});

test("Muse video rejects invalid tags, files and dimensions before launching the CLI", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  const source = path.join(stateDir, "valid.png");
  const invalid = path.join(stateDir, "invalid.png");
  await fs.writeFile(source, png);
  const ref = { path: source, role: "fox" };
  let launches = 0;
  const generate = (prompt, referenceImages) => generateMuseVideo({ stateDir, prompt, referenceImages }, () => {
    launches++;
    assert.fail("unexpected launch");
  });
  for (const tag of ["@Image0", "@Image2", "@image1", "@Image01"]) {
    await assert.rejects(generate(tag, [ref]), /Invalid reference tag/);
  }
  await assert.rejects(generate("@Image1"), /Invalid reference tag/);
  await assert.rejects(generate("sunset", [{ ...ref, role: " " }]), /referenceImages/);
  await assert.rejects(generate("sunset", Array(21).fill(ref)), /referenceImages/);
  const rejectFile = (file, reason) => assert.rejects(
    generate("sunset", [ref, { path: file, role: "sky" }]),
    (error) => error instanceof LlmRouterError && error.message.startsWith("referenceImages[1]") && reason.test(error.message)
  );
  await rejectFile("https://example.org/fox.png", /local file/);
  await rejectFile(stateDir, /local file/);
  await rejectFile(invalid, /ENOENT/);
  if (!IS_WINDOWS) {
    const link = path.join(stateDir, "link.png");
    await fs.symlink(source, link);
    await rejectFile(link, /local file/);
  }
  for (const [offset, side] of [[16, 15], [20, 16385]]) {
    const bad = Buffer.from(png);
    bad.writeUInt32BE(side, offset);
    await fs.writeFile(invalid, bad);
    await rejectFile(invalid, /pixels/);
  }
  await fs.truncate(invalid, 50_000_001);
  await rejectFile(invalid, /bytes/);
  assert.equal(launches, 0);
  assert.deepEqual(await fs.readdir(path.join(stateDir, "media")), []);
});

test("Muse video rejects missing, malformed and linked outputs and retains job details", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  const source = path.join(stateDir, "old.mp4");
  await fs.writeFile(source, mp4);
  for (const kind of ["missing", "invalid", "linked-directory"]) {
    await assert.rejects(
      generateMuseVideo({ stateDir, prompt: "sunset" }, async ({ cwd }) => {
        const dir = path.join(cwd, "generated_videos");
        if (kind === "linked-directory") {
          await fs.symlink(stateDir, dir, IS_WINDOWS ? "junction" : "dir");
        } else if (kind === "invalid") {
          await fs.mkdir(dir);
          const invalid = {
            wrong: Buffer.alloc(64),
            noMovie: Buffer.concat([ftyp, mdat]),
            noData: Buffer.concat([ftyp, moov]),
            emptyMovie: Buffer.concat([ftyp, box("moov"), mdat]),
            emptyData: Buffer.concat([ftyp, moov, box("mdat")]),
            truncatedData: mp4.subarray(0, -1),
            truncatedBox: Buffer.concat([mp4, moov.subarray(0, 8)]),
            truncatedHeader: Buffer.concat([mp4, Buffer.alloc(4)]),
            truncatedExtended: Buffer.concat([mp4, Buffer.from("0000000166726565", "hex")])
          };
          for (const [name, data] of Object.entries(invalid)) {
            await fs.writeFile(path.join(dir, name + ".mp4"), data);
          }
          await fs.link(source, path.join(dir, "hardlink.mp4"));
          if (!IS_WINDOWS) await fs.symlink(source, path.join(dir, "symlink.mp4"));
        }
        return completed;
      }),
      (error) => error instanceof LlmRouterError && /no valid MP4/.test(error.message)
        && error.details.answer === completed.answer && error.details.rawResponsePath === completed.rawResponsePath
    );
  }
});

test("Muse video preserves CLI failures and timeouts without resubmitting", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  for (const [failure, message] of [
    [{ exitCode: 1 }, /status 1/], [{ timedOut: true }, /timed out/], [{ cancelled: true }, /cancelled/]
  ]) {
    let calls = 0;
    await assert.rejects(
      generateMuseVideo({ stateDir, prompt: "sunset", durationSeconds: 30, aspectRatio: "9:16" }, async (request) => {
        calls++;
        assert.match(request.markdown, /30-second 9:16/);
        return { ...completed, success: false, stderr: "Check job a123", ...failure };
      }),
      (error) => error instanceof LlmRouterError && message.test(error.message)
        && error.details.stderr === "Check job a123" && error.details.rawResponsePath === completed.rawResponsePath
    );
    assert.equal(calls, 1);
  }
});

test("concurrent Muse replays use a single job, compare image contents and retain timeout results", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  const source = path.join(stateDir, "palette.png");
  await fs.writeFile(source, png);
  const options = { stateDir, prompt: "Moonlit pier", idempotencyKey: "take-1",
    referenceImages: [{ path: source, role: "colors" }] };
  let calls = 0;
  const render = async ({ cwd }) => {
    calls++;
    const dir = path.join(cwd, "generated_videos");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "real.mp4"), mp4);
    return { success: false, timedOut: true, elapsedMs: 3000 };
  };
  const results = await Promise.all(Array.from({ length: 4 }, () => generateMuseVideo(options, render)));
  assert.equal(calls, 1);
  assert.equal(new Set(results.map((item) => item.nonce)).size, 1);
  const first = results.find((item) => !item.reused);
  assert.equal(first.success, true);
  assert.equal(first.recovered, true);
  assert.equal(first.timedOut, true);
  assert.equal((await fs.readdir(path.join(stateDir, "media"))).length, 1);
  const lookup = await videoStatus({ stateDir, idempotencyKey: options.idempotencyKey });
  assert.equal(lookup.videoPath, first.videoPath);
  assert.equal(lookup.status, "completed");
  const copy = path.join(stateDir, "other.png");
  await fs.copyFile(source, copy);
  const retry = (file, role) => generateMuseVideo({ ...options, referenceImages: [{ path: file, role }] }, assert.fail);
  assert.equal((await retry(copy, "colors")).reused, true);
  await assert.rejects(retry(copy, "opening"), /different video request/);
  await fs.appendFile(copy, "new bytes");
  await assert.rejects(retry(copy, "colors"), /different video request/);
  const history = await listRequests({ stateDir, provider: "muse" });
  assert.equal(history.total, 1);
  assert.doesNotMatch(JSON.stringify(history), /Moonlit pier|take-1|palette\.png/);
  await assert.rejects(videoStatus({ stateDir, nonce: first.nonce, idempotencyKey: "x" }), /exactly one/);
});

test("Muse keeps an unknown job reserved and can recover a late local file", async (t) => {
  const stateDir = await tempDir(t, "llm-router-muse-");
  const options = { stateDir, prompt: "sea", idempotencyKey: "late" };
  await assert.rejects(generateMuseVideo(options, async () => ({ timedOut: true, success: false })), /timed out/);
  const pending = await generateMuseVideo(options, assert.fail);
  assert.equal(pending.status, "unknown");
  assert.equal(pending.retryable, false);
  const dir = path.join(pending.cwd, "generated_videos");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "late.mp4"), mp4);
  const found = await videoStatus({ stateDir, nonce: pending.nonce });
  assert.equal(found.recovered, true);
  assert.equal(found.videoPath, path.join(dir, "late.mp4"));
  assert.equal((await generateMuseVideo(options, assert.fail)).reused, true);
  const different = Buffer.from(mp4);
  different[different.length - 1] ^= 1;
  await fs.writeFile(found.videoPath, different);
  const replaced = await videoStatus({ stateDir, nonce: found.nonce });
  assert.equal(replaced.status, "unknown");
  assert.equal(replaced.videoPath, undefined);
});

test("pruning keeps the key, workspace and journal of an active render", async (t) => {
  const stateDir = await tempDir(t, "router-keep-video-");
  const options = { stateDir, prompt: "snow", idempotencyKey: "active" };
  const video = await generateMuseVideo(options, async ({ cwd }) => {
    const dir = path.join(cwd, "generated_videos");
    const filename = path.join(dir, "movie.mp4");
    await fs.mkdir(dir);
    await fs.writeFile(filename, mp4);
    const jobs = path.join(stateDir, "video-jobs");
    for (const file of await fs.readdir(jobs)) await fs.utimes(path.join(jobs, file), 1, 1);
    await fs.utimes(filename, 1, 1);
    await pruneState(stateDir, 1);
    assert.equal((await videoStatus({ stateDir, idempotencyKey: "active" })).status, "running");
    assert.deepEqual(await fs.readFile(filename), mp4);
    await fs.utimes(filename, new Date(), new Date());
    return completed;
  });
  assert.equal(video.success, true);
  assert.equal((await generateMuseVideo(options, assert.fail)).reused, true);
});

test("Windows video journals accept equivalent state directory casing", { skip: !IS_WINDOWS }, async (t) => {
  const stateDir = await tempDir(t, "router-case-");
  const options = { stateDir, idempotencyKey: "case", prompt: "waves" };
  const first = await generateMuseVideo(options, async ({ cwd }) => {
    const dir = path.join(cwd, "generated_videos");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "result.mp4"), mp4);
    return completed;
  });
  const equivalent = stateDir.toUpperCase();
  assert.notEqual(equivalent, stateDir);
  assert.equal((await videoStatus({ stateDir: equivalent, nonce: first.nonce })).videoPath, first.videoPath);
  assert.equal((await generateMuseVideo({ ...options, stateDir: equivalent }, assert.fail)).nonce, first.nonce);
});
