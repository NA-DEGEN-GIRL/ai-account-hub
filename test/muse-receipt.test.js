import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import { museSubmission, captureMuseSubmission } from "../src/muse-receipt.js";
import { generateMuseVideo } from "../src/muse-video.js";
import { beginVideo, finishVideo, videoStatus } from "../src/video-jobs.js";
import { tempDir } from "./helpers.js";

function sample(id = "session") {
  const record = (type, payload) => ({
    kind: "record",
    derived: { session_id: id },
    envelope: { payload_type: type, payload: { run_id: "run", ...payload } },
  });
  const args = {
    operation: "generate",
    prompt: "Final tool prompt",
    reference_image_paths: ["third.png", "first.png"],
    previous_video_id: "movie-1",
  };
  const name = "video_generation";
  return {
    export_schema_version: 1,
    redaction: "raw",
    sessions: [{ session_id: id, is_copied_context: false }],
    events: [
      record("runtime.session", {
        event: {
          kind: "assistant_tool_calls_committed",
          tool_calls: [{ name, call_id: "c", args: JSON.stringify(args) }],
        },
      }),
      record("tool_batch.effect.started", {
        record: { kind: "started", effect_id: "effect", call_id: "c", tool_name: name },
      }),
      record("tool_batch.effect.terminal", {
        record: { kind: "terminal", effect_id: "effect", outcome: { kind: "completed" } },
      }),
      record("runtime.session", {
        event: {
          kind: "tool_result_batch_committed",
          results: [{ tool_call_id: "c", text: "agent-reported prompt" }],
        },
      }),
    ],
  };
}
function mp4() {
  return Buffer.concat(
    ["ftyp", "moov", "mdat"].map((kind) => {
      const buf = Buffer.alloc(16);
      buf.writeUInt32BE(16);
      buf.write(kind, 4);
      return buf;
    }),
  );
}
test("Muse receipt requires actual committed arguments, matching session, execution and completion", () => {
  const doc = sample();
  const evidence = museSubmission(doc, "session");
  assert.equal(evidence.verified, true);
  assert.equal(evidence.prompt, "Final tool prompt");
  assert.deepEqual(evidence.imageOrder, ["third.png", "first.png"]);
  assert.equal(evidence.previousVideoId, "movie-1");
  for (const invalid of [
    sample("other"),
    { ...doc, redaction: "redacted" },
    { ...doc, events: doc.events.slice(1) },
    { ...doc, events: doc.events.slice(0, 2) },
    { ...doc, events: [...doc.events, ...doc.events] },
  ]) {
    const res = museSubmission(invalid, "session");
    assert.equal(res.verified, false);
    assert.equal(res.prompt, null);
    assert.equal(res.imageOrder, null);
  }
  doc.events[1].envelope.payload.run_id = "another";
  assert.equal(museSubmission(doc, "session").verified, false);
});
test("Muse stores verified order and prompt even when local MP4 has not arrived", async (t) => {
  const stateDir = await tempDir(t, "hub-receipt-");
  const job = await beginVideo(
    { stateDir, idempotencyKey: "pending" },
    "muse",
    { prompt: "requested" },
    [],
    "owned",
  );
  job.expected = { previousPath: true };
  let temporary;
  await captureMuseSubmission(job, async (cmd, args) => {
    assert.equal(cmd, "muse");
    assert.deepEqual(args.slice(0, 4), ["export", "--session", "owned", "--out"]);
    temporary = args.at(-1);
    await fs.writeFile(temporary, JSON.stringify(sample("owned")));
  });
  assert.equal(job.record.submission.matchesRequest, false);
  await assert.rejects(fs.access(temporary));
  await assert.rejects(finishVideo(job, {}, Error("interrupted")));
  const record = await videoStatus({ stateDir, idempotencyKey: "pending" });
  assert.equal(record.status, "unknown");
  assert.equal(record.submission.prompt, "Final tool prompt");
});
test("Muse preserves keyframe directions, stages continuation and never accepts agent self-report as proof", async (t) => {
  const stateDir = await tempDir(t, "hub-continuation-");
  const source = path.join(stateDir, "old clip.mp4");
  await fs.writeFile(source, mp4());
  const options = {
    stateDir,
    previous_video: { path: source },
    prompt: "Start now and end on the right",
    idempotencyKey: "continuation",
  };
  const result = await generateMuseVideo(options, async (request) => {
    assert.match(request.markdown, /Preserve every frame role, timing/);
    assert.match(request.markdown, /previous_video_path to .\/previous.mp4/);
    assert.ok(!request.markdown.includes(source));
    assert.deepEqual(await fs.readFile(path.join(request.cwd, "previous.mp4")), mp4());
    const output = path.join(request.cwd, "generated_videos");
    await fs.mkdir(output);
    await fs.writeFile(path.join(output, "clip.mp4"), mp4());
    return { answer: '{"prompt":"believe me"}', success: true, exitCode: 0 };
  });
  assert.equal(result.submission.verified, false);
  assert.equal((await videoStatus({ stateDir, nonce: result.nonce })).submission.prompt, null);
  await assert.rejects(
    generateMuseVideo({ ...options, previous_video: { id: "other" } }, () => assert.fail()),
    /different video/,
  );
  await assert.rejects(
    generateMuseVideo({ ...options, previous_video: { path: source, id: "both" } }, () => assert.fail()),
  );
});

test("a late native receipt restores submission evidence even without the MP4", async (t) => {
  const stateDir = await tempDir(t, "hub-late-receipt-");
  const job = await beginVideo(
    { stateDir, idempotencyKey: "late-proof" },
    "muse",
    { prompt: "submitted" },
    [],
    "owned",
  );
  await assert.rejects(finishVideo(job, {}, Error("interrupted before export")));
  const query = { stateDir, idempotencyKey: "late-proof" };
  const first = await videoStatus(query, (j) =>
    captureMuseSubmission(j, async (cmd, args) => {
      assert.equal(cmd, "muse");
      await fs.writeFile(args.at(-1), JSON.stringify(sample("owned")));
    }),
  );
  assert.equal(first.status, "unknown");
  assert.equal(first.submission.verified, true);
  const second = await videoStatus(query, () => assert.fail("receipt should be durable"));
  assert.equal(second.submission.prompt, "Final tool prompt");
});

test("concurrent explicit retries after proven non-submission publish exactly one successor", async (t) => {
  const stateDir = await tempDir(t, "hub-claim-"),
    options = { stateDir, idempotencyKey: "try-once", nativeMuse: false };
  const settings = { prompt: "wind" };
  const initial = await beginVideo(options, "muse", settings, [], "first");
  await assert.rejects(
    finishVideo(initial, {}, Object.assign(Error("start failed"), { details: { notSubmitted: true } })),
  );
  const tries = await Promise.all(["a", "b", "c"].map((id) => beginVideo(options, "muse", settings, [], id)));
  const winners = tries.filter((j) => !j.reused);
  assert.equal(winners.length, 1);
  const id = winners[0].record.nonce;
  assert.notEqual(id, initial.record.nonce);
  for (const r of tries.filter((j) => j.reused)) assert.equal(r.reused.nonce, id);
  assert.equal((await videoStatus({ stateDir, idempotencyKey: "try-once" })).nonce, id);
  await assert.rejects(finishVideo(winners[0], {}, Error("ambiguous")));
  assert.equal((await beginVideo(options, "muse", settings, [], "last")).reused.nonce, id);
});
