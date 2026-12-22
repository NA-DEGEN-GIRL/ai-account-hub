import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyze, videoEvidence } from "../src/hub/analysis.js";
import { withAccount } from "../src/hub/context.js";
import { Hub } from "../src/hub/store.js";
import { lookupJob } from "../src/hub/jobs.js";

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
  add(event({ source_ref: "ref2" }, [...frames, { type: "audio", data: "YQ==" }]));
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
test("Codex-only launch, durable replay and failure on unsupported tools", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "analysis-"));
  const h = new Hub(dir);
  t.after(async () => {
    h.close();
    await rm(dir, { recursive: true, force: true });
  });
  const a = h.add({ id: "codex-02", provider: "codex" });
  const file = path.join(dir, "fixture.mp4");
  await writeFile(file, "f");
  const opts = { videoPath: file, mode: "query", question: "What color?", idempotencyKey: "clip-1" };
  const run = async (cmd, args, options) => {
    assert.equal(cmd, "codex");
    assert.ok(args.includes("read-only"));
    assert.ok(args.includes("--json"));
    assert.ok(options.input.includes("video_understanding.video_view"));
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
