import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import { beginVideo, noteGrokCompletion, finishVideo, videoStatus } from "../src/video-jobs.js";
import { tempDir } from "./helpers.js";

const failure = () => Object.assign(Error("transport error"), { details: { notSubmitted: true } });
test("Grok completion is sticky even if CLI exit omits it and the receipt becomes unreadable", async (t) => {
  const stateDir = await tempDir(t, "hub-grok-proof-");
  const input = { stateDir, idempotencyKey: "no-duplicate" };
  const settings = { prompt: "evening" };
  const job = await beginVideo(input, "grok", settings, [], "session");
  const media = { path: path.join(stateDir, "not-yet-saved.mp4"), filename: "not-yet-saved.mp4" };
  noteGrokCompletion(job, media, "generate_video");
  await fs.writeFile(job.filename + ".receipt", "truncated");
  await assert.rejects(finishVideo(job, { jobCompleted: false }, failure()));
  const status = await videoStatus(input);
  assert.equal(status.jobCompleted, true);
  assert.equal(status.videoTool, "generate_video");
  assert.equal(status.status, "unknown");
  assert.equal(status.retryable, false);
  assert.equal((await beginVideo(input, "grok", settings, [], "other")).reused.nonce, status.nonce);
});

test("a late provider receipt supersedes a stale not-submitted record and blocks paid retries", async (t) => {
  const stateDir = await tempDir(t, "hub-grok-late-");
  const input = { stateDir, idempotencyKey: "once" };
  const settings = { prompt: "evening" };
  const job = await beginVideo(input, "grok", settings, [], "session");
  await assert.rejects(finishVideo(job, {}, failure()));
  assert.equal((await videoStatus(input)).status, "failed_not_submitted");
  const media = { path: path.join(stateDir, "output.mp4"), filename: "output.mp4" };
  noteGrokCompletion(job, media, "generate_video");
  const previous = (await beginVideo(input, "grok", settings, [], "second")).reused;
  assert.equal(previous.nonce, job.record.nonce);
  assert.equal(previous.jobCompleted, true);
  assert.equal(previous.status, "unknown");
  const old = JSON.parse(await fs.readFile(job.filename, "utf8"));
  await fs.writeFile(job.filename, JSON.stringify({ ...old, status: "unknown", media }));
  assert.equal((await videoStatus(input)).videoTool, "generate_video");
  await fs.writeFile(job.filename + ".receipt", "broken");
  assert.equal((await videoStatus(input)).status, "unknown");
});
