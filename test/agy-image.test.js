import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { PNG } from "pngjs";
import { Hub } from "../src/hub/store.js";
import { withAccount, current } from "../src/hub/context.js";
import { childEnv } from "../src/process.js";
import { dispatch } from "../src/hub/dispatch.js";
import { generateImage, imageProvider, prepareImage, imageStatus, inlineImage } from "../src/hub/images.js";
import { agySource } from "../src/hub/agy-image.js";
import { digest } from "../src/hub/jobs.js";
import { checkTransparency } from "../src/hub/image-alpha.js";

function fixture(size = 32, alpha = 0, red = 82) {
  const data = Buffer.alloc(size * size * 4, 255);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = red;
    if (i < data.length / 2) data[i + 3] = alpha;
  }
  return PNG.sync.write({ width: size, height: size, data });
}
async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-agy-"));
  const h = new Hub(dir);
  t.after(async () => {
    h.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  h.add({ provider: "antigravity", id: "gem" });
  h.add({ provider: "codex", id: "gpt" });
  const src = path.join(h.exchange, "private-source.png");
  await fs.writeFile(src, fixture(32, 255, 220));
  const base = {
    provider: "gemini",
    prompt: "Preserve pose",
    idempotencyKey: "left-eye",
    images: [src],
    extractPart: "Left eye",
  };
  const perform = (args = base, opts = {}) =>
    withAccount(h, h.get("gem"), () =>
      generateImage(args, !!args.images, { run: mock(opts), fetch: () => assert.fail("No API for agy") }),
    );
  return { h, src, base, perform };
}

function mock(opts) {
  return async (cmd, args, { cwd, input, signal, onStdoutLine }) => {
    assert.equal(cmd, "agy");
    assert.ok(args.includes("--no-server") && !args.includes("--dangerously-skip-permissions"));
    assert.ok(JSON.parse(args[args.indexOf("--settings") + 1]).permissions.deny.includes("mcp(*)"));
    assert.equal(args[args.indexOf("--model") + 1], opts.model ?? "gemini-4-neon");
    const env = childEnv();
    assert.ok(env.ANTIGRAVITY_APP_DATA_DIR.startsWith(current().hub.profiles));
    for (const key of [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
    ])
      assert.equal(env[key], undefined);
    const content = JSON.parse(input).message.content;
    assert.ok(!content.includes("private-source.png"));
    const files = (await fs.readdir(cwd)).sort().map((name) => path.join(cwd, name));
    if (files.length) assert.ok(content.includes(JSON.stringify(files)));
    if (opts.startFail) throw Object.assign(Error("startup"), { details: { notSubmitted: true } });
    const parent = randomUUID(),
      child = randomUUID();
    const brain = path.join(env.ANTIGRAVITY_APP_DATA_DIR, "brain");
    const logs = path.join(brain, child, ".system_generated", "logs");
    const output = path.join(brain, parent);
    await fs.mkdir(logs, { recursive: true });
    await fs.mkdir(output, { recursive: true });
    const result = path.join(opts.escape ? brain : output, "part.png");
    await fs.writeFile(result, opts.data ?? fixture());
    if (opts.old) await fs.utimes(result, 0, 0);
    if (opts.link) await fs.link(result, path.join(output, "extra.png"));
    const rows = [
      ...files.map((f) => ({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(f) } }],
      })),
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "generate_image",
            args: { ImagePaths: JSON.stringify(opts.reverse ? files.toReversed() : opts.wrong ? [] : files) },
          },
        ],
      },
      opts.capacity
        ? {
            type: "GENERIC",
            status: "ERROR",
            content:
              "transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server",
          }
        : { type: "GENERIC", status: "DONE", media: [{ uri: pathToFileURL(result).href }] },
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: opts.shell ? "run_command" : "send_message" }],
      },
    ];
    if (opts.readOutput)
      rows.push({ tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(result) } }] });
    if (opts.multiple) rows.push(...rows);
    if (!opts.noLog)
      await fs.writeFile(path.join(logs, "transcript.jsonl"), rows.map((x) => JSON.stringify(x)).join("\n"));
    if (opts.tamper) await fs.writeFile(files[0], fixture());
    const send = (v) => onStdoutLine(JSON.stringify(v));
    send({ event: "init", conversation_id: parent });
    const step = {
      conversation_id: parent,
      step_type: "subagent",
      tool_name: "invoke_subagent",
      step_index: 2,
      state: "DONE",
      subagent_info: { subagents: [{ type_name: "image-generator", conversation_id: child }] },
    };
    if (opts.unexpected) send({ event: "step_update", step_update: { ...step, tool_name: "call_mcp_tool" } });
    for (const state of opts.activeOnly ? ["ACTIVE"] : ["ACTIVE", "DONE", "DONE"]) {
      const data = opts.switchChild && state === "ACTIVE"
        ? { ...step, subagent_info: { subagents: [{ type_name: "image-generator", conversation_id: randomUUID() }] } }
        : step;
      send({ event: "step_update", step_update: { ...data, state } });
    }
    if (opts.second) send({ event: "step_update", step_update: { ...step, step_index: 4 } });
    if (opts.timeout) throw Object.assign(Error("private diagnostic"), { details: { timedOut: true } });
    send({
      event: "result",
      result: {
        conversation_id: opts.badParent ? child : parent,
        status: "SUCCESS",
        response: "Untrusted path: " + result,
      },
    });
    if (opts.unexpected || opts.second || opts.badParent) assert(signal.aborted);
    return { code: opts.code ?? 0 };
  };
}

test("image provider is explicit and canonical, with the preexisting OpenAI fingerprint", async (t) => {
  const { base, src } = await setup(t);
  const plain = { prompt: "Gemini logo with a nano banana", idempotencyKey: "same" };
  const hash = async (args) => (await prepareImage(args, !!args.images)).hash;
  assert.equal(imageProvider(), "codex");
  assert.equal(await hash(plain), await hash({ ...plain, provider: "openai" }));
  const gemini = await hash({ ...plain, provider: "gemini" });
  assert.notEqual(gemini, await hash(plain));
  for (const provider of ["nano-banana", "nanobanana", "agy", "제미나이", "나노바나나", "antigravity"])
    assert.equal(await hash({ ...plain, provider }), gemini);
  assert.notEqual(await hash(base), await hash({ ...base, extractPart: "hair" }));
  for (const patch of [
    { provider: "bad" },
    { provider: undefined },
    { provider: "codex" },
    { mask: src },
    { background: "opaque" },
    { quality: "high" },
    { format: "jpeg" },
    { size: "1024x1024" },
    { model: "gpt-image-2" },
    { images: [src, src] },
  ])
    await assert.rejects(hash({ ...base, ...patch }));
  await assert.rejects(
    hash({ ...plain, provider: "gemini", referenceImages: [src, src, src, src] }),
    /three/,
  );
  await assert.rejects(prepareImage({ ...plain, extractPart: "eyes" }, false));
});

test("Gemini generation and part extraction preserve receipts, verified files and replay even with disabled login", async (t) => {
  const { h, base, perform } = await setup(t);
  const create = await perform({ provider: "gemini", prompt: "Generate", idempotencyKey: "native" });
  assert.equal(create.status, "completed");
  assert.equal(create.provider, "antigravity");
  const job = await perform(base, { readOutput: true });
  assert.equal(job.source, agySource);
  assert.equal(job.transparency, "verified");
  assert.equal(job.canvasAlphaVerified, true);
  assert.equal(job.sha256, digest(fixture()));
  assert.equal((await inlineImage(h, job)).mimeType, "image/png");
  assert.equal((await fs.readdir(path.join(h.state, "native"))).length, 0);
  h.setRoute({ provider: "antigravity", purpose: "image", order: [], excludeAll: true });
  const replay = await dispatch(
    h,
    "image_edit",
    { ...base, provider: "nanobanana" },
    {},
    () => assert.fail("regenerated"),
    true,
  );
  assert.equal(replay.reused, true);
  assert.equal(replay.nonce, job.nonce);
  await assert.rejects(
    dispatch(h, "image_edit", { ...base, extractPart: "hat" }, {}, () => {}, true),
    /different inputs/,
  );
  await assert.rejects(
    dispatch(
      h,
      "image_generate",
      { ...base, images: undefined, extractPart: undefined, provider: "openai", idempotencyKey: "native" },
      {},
      () => {},
      true,
    ),
    /different inputs/,
  );
  await fs.writeFile(job.imagePath, fixture(16));
  assert.equal((await imageStatus(h, { nonce: job.nonce })).status, "unknown");
});

test("only the selected login can handle agy, and an empty agy route never falls back to OpenAI", async (t) => {
  const { h, base } = await setup(t);
  await assert.rejects(
    withAccount(h, h.get("gpt"), () => generateImage(base, true)),
    /Wrong image account/,
  );
  h.setRoute({ provider: "antigravity", purpose: "image", order: [], excludeAll: true });
  await assert.rejects(
    dispatch(h, "image_edit", base, {}, () => assert.fail("no OpenAI"), true),
    /antigravity|available|eligible|usable|route/i,
  );
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM job").get().n, 0);
});

test("agy rejects untrusted receipts, substituted inputs, unrelated media and other tools", async (t) => {
  const { h, base, perform, src } = await setup(t);
  for (const key of [
    "noLog",
    "old",
    "escape",
    "link",
    "multiple",
    "unexpected",
    "badParent",
    "switchChild",
    "second",
    "shell",
    "wrong",
    "tamper",
  ]) {
    const job = await perform({ ...base, idempotencyKey: key }, { [key]: true });
    assert.equal(job.status, "unknown", key);
    assert.equal((await imageStatus(h, { nonce: job.nonce })).status, "unknown", key);
    assert.ok(!job.imagePath && !JSON.stringify(job).includes(h.home));
  }
  const swap = await perform(
    { prompt: "ordered refs", provider: "gemini", idempotencyKey: "swap", referenceImages: [src, src] },
    { reverse: true },
  );
  assert.equal(swap.status, "unknown");
});

test("interrupted parent can recover a finished native child without rerunning, refusal never retries", async (t) => {
  const { h, base, perform } = await setup(t);
  const job = await perform(base, { timeout: true });
  assert.equal(job.status, "unknown");
  const pending = path.join(h.state, "images", job.nonce, "image.pending");
  await fs.writeFile(pending, fixture().subarray(0, 8));
  const recovered = await imageStatus(h, { nonce: job.nonce });
  await assert.rejects(fs.stat(pending), { code: "ENOENT" });
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.source, agySource);
  assert.equal(recovered.provider, "antigravity");
  assert.equal(recovered.canvasAlphaVerified, true);
  assert.equal(recovered.status, "completed");
  const failed = await perform({ ...base, idempotencyKey: "busy" }, { capacity: true });
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /HTTP 503/);
  assert.equal(failed.retryable, false);
  await assert.rejects(perform({ ...base, idempotencyKey: "start" }, { startFail: true }), /could not start/);
});

test("interrupted active agy children recover only verified output and preserve terminal refusals", async (t) => {
  const { h, base, perform } = await setup(t);
  const verified = await perform(base, { activeOnly: true, timeout: true });
  assert.equal(verified.status, "unknown");
  assert.equal((await imageStatus(h, { nonce: verified.nonce })).status, "completed");
  const interrupted = await perform({ ...base, idempotencyKey: "incomplete" }, {
    activeOnly: true, timeout: true, capacity: true,
  });
  assert.equal((await imageStatus(h, { nonce: interrupted.nonce })).status, "unknown");
  const refused = await perform({ ...base, idempotencyKey: "capacity" }, { code: 1, capacity: true });
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /HTTP 503/);
  // Simulate a completed child from an earlier version that lost its error.
  h.db.prepare("UPDATE job SET state='unknown',result='{}' WHERE nonce=?").run(refused.nonce);
  for (let i = 0; i < 2; i++) {
    const status = await imageStatus(h, { nonce: refused.nonce });
    assert.equal(status.status, "failed");
    assert.match(status.error, /HTTP 503/);
    assert.equal(status.retryable, false);
  }
});

test("16-bit solid PNGs are opaque at the native sample depth", () => {
  const image = PNG.sync.write(
    { width: 2, height: 2, data: Buffer.alloc(32, 255) },
    { bitDepth: 16, inputColorType: 6, colorType: 6 },
  );
  assert.equal(checkTransparency(image, { width: 2, height: 2, format: "png" }).transparency, "opaque");
});

test("alpha and canvas checks flag opaque, almost opaque, empty or resized layers and preserve output", async (t) => {
  const { base, perform } = await setup(t);
  const data = Buffer.alloc(32 * 32 * 4, 0);
  for (const [i, img] of [
    fixture(32, 255),
    fixture(32, 254),
    PNG.sync.write({ width: 32, height: 32, data }),
    fixture(16),
  ].entries()) {
    const job = await perform({ ...base, idempotencyKey: "case" + i }, { data: img });
    assert.equal(job.status, "completed");
    assert.equal(job.canvasAlphaVerified, false);
    assert.match(job.warning, /Part extraction/);
    assert.deepEqual(await fs.readFile(job.imagePath), img);
  }
  assert.equal(
    checkTransparency(fixture(32, 254), { format: "png", width: 32, height: 32 }).transparency,
    "verified",
  );
});
