import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, utimes, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyze, videoEvidence } from "../src/hub/analysis.js";
import { withAccount } from "../src/hub/context.js";
import { readSettings } from "../src/hub/model-defaults.js";
import { Hub } from "../src/hub/store.js";
import { lookupJob } from "../src/hub/jobs.js";
import { NotSubmitted } from "../src/hub/accounts.js";

function event(args, content = [], meta = {}, patch = {}) {
  return {
    type: "mcp_tool_call",
    status: "completed",
    tool: "video_understanding.video_view",
    server: "codex_apps",
    arguments: args,
    result: { structured_content: meta, content },
    ...patch,
  };
}
const frames = [
  { type: "text", text: "Frame at 2.125000 seconds." },
  { type: "image", data: "YQ==" },
];
const files = [path.resolve("left.mp4"), path.resolve("right.webm")];
test("direct analysis rejects key accounts before file access or job creation in every mode", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "analysis-login-"));
  const h = new Hub(dir);
  t.after(async () => {
    h.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = h.add({ id: "test-key", provider: "codex", mode: "key", keyRef: "HUB_KEY_UNUSED" });
  await withAccount(
    h,
    a,
    async () => {
      for (const options of [
        { mode: "summary" },
        { mode: "query", question: "What is visible?" },
        { mode: "query", audio: true, question: "What is audible?" },
        { mode: "interval", startSeconds: 0, endSeconds: 1 },
        { mode: "compare", comparePath: files[1] },
        { mode: "metadata" },
      ]) {
        await assert.rejects(
          analyze({ videoPath: files[0], ...options }, () => assert.fail("CLI launched")),
          (e) => e instanceof NotSubmitted && /requires a Codex login/.test(e.message),
        );
      }
      assert.equal(h.db.prepare("SELECT count(*) AS total FROM job").get().total, 0);
    },
    { localOnly: true },
  );
});

test("only genuine completed native media, tied to the requested file, counts as analysis evidence", () => {
  const e = videoEvidence(files);
  const add = (item) => e.observe(item, "item.completed");
  add(event({ path: files[0] }, [], { duration_seconds: 4, source_ref: "ref1" }));
  add(event({ source_ref: "ref1" }, [{ type: "text", text: "Frame at 0.45 seconds." }]));
  for (const patch of [{ error: "denied" }, { status: "in_progress" }, { type: "agent_message" }])
    add(event({ source_ref: "ref1" }, frames, {}, patch));
  assert.throws(() => e.verify({}), /clip 1/);
  add(event({ source_ref: "ref1" }, frames));
  assert.throws(() => e.verify({}), /clip 2/);
  add(event({ path: files[1] }, [{ type: "text", text: JSON.stringify({ source_ref: "ref2" }) }]));
  add(event({ source_ref: "ref2", start: 2, end: 3 }, [...frames, { type: "audio", data: "YQ==" }]));
  assert.throws(() => e.verify({ mode: "interval", startSeconds: 0, endSeconds: 1 }), /interval/);
  const report = e.verify({ mode: "interval", startSeconds: 2, endSeconds: 3 });
  assert.deepEqual(
    report.map((s) => s.frames),
    [1, 1],
  );
  assert.deepEqual(
    report.map((s) => s.audioObserved),
    [false, true],
  );
  assert.ok(!JSON.stringify(report).includes("ref1"));
  const denied = videoEvidence([files[0]]);
  denied.observe(event({ path: files[0] }, frames, {}, { server: "foreign" }), "item.completed");
  assert.throws(() => denied.verify({}), /Unexpected tool/);
  add(event({ path: files[1], source_ref: "ref1" }, frames));
  assert.throws(() => e.verify({}), /mismatched/);
});
test("Codex metadata analysis journals verified technical properties and rejects media or forged evidence", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "analysis-metadata-"));
  const h = new Hub(dir);
  t.after(async () => {
    h.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = h.add({ id: "codex-meta", provider: "codex" });
  const file = path.join(dir, "private-fixture.mp4");
  await writeFile(file, "fixture");
  const opts = { videoPath: file, mode: "metadata" };
  const fields = {
    duration_seconds: 8.25,
    width: 1280,
    height: 720,
    source_fps: 24,
    has_audio: false,
    source_ref: "private-ref",
    description: "untrusted caption",
  };
  const probe = event({ path: file }, [], fields, {
    tool: "video_understanding.get_metadata",
  });
  const prompts = [];
  const run = (items) => async (_cmd, args, options) => {
    prompts.push(options.input);
    for (const item of items) options.onStdoutLine(JSON.stringify({ type: "item.completed", item }));
    await writeFile(
      args[args.indexOf("--output-last-message") + 1],
      "Invented video duration 99 and speech.",
    );
    return { code: 0 };
  };
  await withAccount(h, a, async () => {
    const keyed = { ...opts, idempotencyKey: "technical" };
    const job = await analyze(keyed, run([probe]));
    assert.equal(job.status, "completed");
    assert.equal(job.source, "codex_apps.video_understanding.get_metadata");
    assert.match(prompts[0], /get_metadata once per path/);
    assert.match(prompts[0], /Stop after metadata.*Do not sample frames or audio/i);
    assert.doesNotMatch(prompts[0], /Inspect real frames|raise fps|Request both frames/i);
    const [clip] = job.clips;
    assert.deepEqual([clip.durationSeconds, clip.width, clip.height, clip.sourceFps], [8.25, 1280, 720, 24]);
    assert.deepEqual([clip.pages, clip.frames, clip.hasAudio, clip.audioObserved], [0, 0, false, false]);
    assert.match(job.answer, /8\.25.*1280.*720.*24/);
    const saved = lookupJob(h, "analysis", { nonce: job.nonce });
    assert.equal(saved.answer, job.answer);
    assert.doesNotMatch(
      JSON.stringify(saved),
      /private-ref|private-fixture|untrusted caption|Invented|speech/,
    );
    assert.equal((await analyze(keyed, run([probe]))).reused, true);
    await assert.rejects(analyze({ ...keyed, mode: "summary" }, run([probe])), /different inputs/);
    for (const extra of [{ audio: true }, { question: "What happens?" }]) {
      await assert.rejects(analyze({ ...opts, ...extra }, run([probe])), /metadata only/i);
    }
    assert.equal(prompts.length, 1);
    await assert.rejects(analyze({ ...opts, videoPath: "relative.mp4" }, run([probe])), /absolute video path/);
    assert.equal(prompts.length, 1);
    for (const items of [
      [{ type: "agent_message", text: JSON.stringify(probe) }],
      [{ ...probe, status: "failed" }],
      [{ ...probe, result: { ...probe.result, isError: true } }],
      [{ ...probe, result: { structuredContent: { duration_seconds: "8" } } }],
      [{ ...probe, arguments: { path: path.join(dir, "different.mp4") } }],
      [{ ...probe, server: "foreign" }],
      [probe, event({ source_ref: fields.source_ref }, frames)],
    ]) {
      const failure = await analyze(opts, run(items));
      assert.equal(failure.ok, false);
      assert.match(failure.error, /get_metadata|mismatched|video_view read/);
      assert.doesNotMatch(
        JSON.stringify(failure),
        /private-ref|private-fixture|untrusted caption|Invented|speech/,
      );
    }

    const stamp = new Date(1700000000000);
    await utimes(file, stamp, stamp);
    const before = await stat(file);
    const changed = await analyze(opts, async (...args) => {
      const result = await run([probe])(...args);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await writeFile(file, "changed");
      await utimes(file, stamp, stamp);
      return result;
    });
    const after = await stat(file);
    assert.equal(before.mtimeMs, after.mtimeMs);
    assert.equal(before.size, after.size);
    if (before.ctimeMs !== after.ctimeMs) {
      assert.equal(changed.ok, false);
      assert.match(changed.error, /changed during analysis/);
    }
  });
});

test("Codex-only launch, durable replay and failure on unsupported tools", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "analysis-"));
  const h = new Hub(dir);
  t.after(async () => {
    h.close();
    await rm(dir, { recursive: true, force: true });
  });
  const a = h.add({ id: "codex-02", provider: "codex" });
  const file = path.join(dir, "fixture.mp4");
  const oldModel = process.env.AI_HUB_CODEX_MODEL;
  t.after(() => {
    if (oldModel === undefined) delete process.env.AI_HUB_CODEX_MODEL;
    else process.env.AI_HUB_CODEX_MODEL = oldModel;
  });
  process.env.AI_HUB_CODEX_MODEL = "other-chat-model";
  const { features } = readSettings(h, "codex");
  assert.equal(features.find((f) => f.purpose === "analysis").inherited.model, "gpt-6.3-astra");
  assert.equal(features.find((f) => f.purpose === "image").inherited.model, "other-chat-model");
  await writeFile(file, "f");
  const opts = {
    videoPath: file,
    mode: "query",
    question: "What color?",
    idempotencyKey: "clip-1",
  };
  const run = async (cmd, args, options) => {
    assert.equal(cmd, "codex");
    assert.ok(args.includes("read-only"));
    assert.equal(args[args.indexOf("-m") + 1], "gpt-6.3-astra");
    assert.ok(args.includes("--json"));
    assert.ok(options.input.includes("video_understanding.video_view"));
    assert.match(options.input, /8[–-]12 frames.*0\.2 fps.*5 minutes/);
    assert.match(options.input, /raise fps.*higher-resolution frame/);
    assert.match(options.input, /next_cursor.*source_ref.*modalities.*fps.*resolution unchanged/);
    assert.match(options.input, /Request frames only.*Do not infer sounds/);
    assert.match(options.input, /relevant window directly for a known time/);
    options.onStdoutLine(
      JSON.stringify({
        type: "item.completed",
        item: event({ path: file }, frames, { duration_seconds: 4 }),
      }),
    );
    await writeFile(args[args.indexOf("--output-last-message") + 1], "Blue and then yellow.");
    return { code: 0 };
  };
  await withAccount(h, a, async () => {
    const r = await analyze(opts, run);
    assert.equal(r.status, "completed");
    assert.equal(r.clips[0].frames, 1);
    assert.equal(lookupJob(h, "analysis", { nonce: r.nonce }).answer, r.answer);
    process.env.AI_HUB_CODEX_MODEL = "changed-chat-model";
    assert.equal((await analyze(opts, () => assert.fail())).reused, true);
    await assert.rejects(analyze({ ...opts, question: "New inputs" }, run), /different inputs/);
    await assert.rejects(
      analyze({ ...opts, mode: "interval", startSeconds: 3, endSeconds: 2 }, run),
      /interval/,
    );
    const noTool = await analyze({ ...opts, idempotencyKey: "no-tool" }, async (cmd, args) => {
      await writeFile(args[args.indexOf("--output-last-message") + 1], "Pretend success");
      return { code: 0 };
    });
    assert.equal(noTool.ok, false);
    assert.match(noTool.error, /No verified/);
    const retried = await analyze({ ...opts, idempotencyKey: "no-tool", retryFailed: true }, run);
    assert.equal(retried.status, "completed");
    assert.notEqual(retried.nonce, noTool.nonce);
    h.db.prepare("UPDATE job SET state='running',deadline=0,result=NULL WHERE nonce=?").run(retried.nonce);
    assert.equal(
      (await analyze({ ...opts, idempotencyKey: "no-tool" }, () => assert.fail())).status,
      "unknown",
    );
    const resumed = await analyze({ ...opts, idempotencyKey: "no-tool", retryFailed: true }, run);
    assert.equal(resumed.status, "completed");
    assert.notEqual(resumed.nonce, retried.nonce);
    assert.equal(lookupJob(h, "analysis", { nonce: retried.nonce }).status, "unknown");
  });
  const other = h.add({ id: "other", provider: "muse" });
  await withAccount(h, other, () => assert.rejects(analyze(opts, run), /Only Codex/));
});
