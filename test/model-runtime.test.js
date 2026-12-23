import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import { Hub } from "../src/hub/store.js";
import { current } from "../src/hub/context.js";
import { dispatch } from "../src/hub/dispatch.js";
import { saveDefaults } from "../src/hub/model-defaults.js";
import { invoke } from "../src/hub/invoke.js";
import { acquire } from "../src/hub/locks.js";
import { generateImage, imageSchema } from "../src/hub/images.js";
import { analyze, analysisSchema } from "../src/hub/analysis.js";
import { ensureSession, killSession, headlessAsk } from "../src/core.js";
import { generateMuseVideo } from "../src/muse-video.js";
import { generateGrokVideo } from "../src/grok-video.js";
import { xSearch } from "../src/x-search.js";
import {
  IS_WINDOWS,
  installFakeClis,
  npmShim,
  tempDir,
  tmuxAvailable,
  uniqueName,
  fakeCommand,
} from "./helpers.js";

async function setup(t, provider = "codex", login = false) {
  const bin = await installFakeClis(t);
  let h;
  t.after(() => {
    h?.close();
    delete process.env.HUB_KEY_RUNTIME_TEST;
  });
  // tmux-windows uses a short socket path under the isolated account's TEMP.
  // A parent tool may itself set TEMP to a deeply nested working directory.
  if (IS_WINDOWS && process.env.LOCALAPPDATA) {
    const home = await fs.mkdtemp(path.join(process.env.LOCALAPPDATA, "Temp", "hub-rt-"));
    t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 5 }));
    h = new Hub(home);
  } else h = new Hub(await tempDir(t, "model-runtime-"));
  if (provider !== "antigravity") {
    process.env.HUB_KEY_RUNTIME_TEST = "fixture";
    h.add({ id: "api", provider, mode: "key", keyRef: "HUB_KEY_RUNTIME_TEST" });
  }
  if (login) {
    h.add({ id: "login", provider });
    // Only login and plugin probes are executed. Media commands are injected.
    const program = provider === "antigravity" ? "agy" : "codex";
    const file = IS_WINDOWS ? "node_modules/probe/bin/probe.js" : program;
    await fs.mkdir(path.dirname(path.join(bin, file)), { recursive: true });
    await fs.writeFile(
      path.join(bin, file),
      [
        "#!/usr/bin/env node",
        'if (process.argv.includes("login")) { console.error("Logged in using ChatGPT"); process.exit(0); }',
        'if (process.argv.includes("plugin")) console.log(JSON.stringify([{name:"video-tool"}]));',
        "else process.exit(1);",
      ].join("\n"),
      { mode: 0o755 },
    );
    if (IS_WINDOWS) await fs.writeFile(path.join(bin, program + ".cmd"), npmShim(file.replaceAll("/", "\\")));
  }
  let expectedRevision = 0;
  const save = (defaults) => saveDefaults(h, { provider, defaults, expectedRevision: expectedRevision++ });
  return { h, save };
}

test("CLI invoke and MCP report and use saved chat options, explicit values and environment fallbacks", async (t) => {
  const { h, save } = await setup(t);
  process.env.LLM_ROUTER_MCP_CODEX_MODEL = "inherited";
  process.env.LLM_ROUTER_MCP_CODEX_EFFORT = "low";
  t.after(() => {
    delete process.env.LLM_ROUTER_MCP_CODEX_MODEL;
    delete process.env.LLM_ROUTER_MCP_CODEX_EFFORT;
  });
  const chat = { model: "gpt-6.3-astra", effort: "persistent" };
  save({ chat, analysis: { effort: "high" } });
  const listed = (await invoke(h, "llm_list_providers", {})).providers.find((p) => p.id === "codex");
  assert.equal(listed.defaultModel, chat.model);
  assert.equal(listed.defaultEffort, chat.effort);
  assert.deepEqual(listed.purposeDefaults.chat, chat);
  assert.ok(listed.defaultTmuxCommand.includes("model_reasoning_effort=persistent"));
  const ask = (options = {}) =>
    invoke(h, "llm_headless_ask", { provider: "gpt", markdown: "SAY: hello", ...options });
  const first = await ask();
  assert.equal(first.answer, "hello");
  assert.equal(first.runningModel, chat.model);
  assert.ok(first.args.includes("model_reasoning_effort=persistent"));
  const explicit = await ask({ effort: "ultra" });
  assert.equal(explicit.runningModel, chat.model);
  assert.ok(explicit.args.includes("model_reasoning_effort=ultra"));
  const other = await ask({ model: "gpt-6.2-sol" });
  assert.equal(other.runningModel, "gpt-6.2-sol");
  assert.equal(other.effort, "low");
  save({});
  const reset = await ask();
  assert.equal(reset.runningModel, "inherited");
  assert.equal(reset.effort, "low");
});

test("a provider-wide effort also applies when an explicit model has no known effort limits", async (t) => {
  const { h, save } = await setup(t, "claude");
  save({ chat: { effort: "medium" } });
  const ask = (model, effort) =>
    dispatch(h, "llm_headless_ask", { provider: "claude", model, effort }, {}, (args) => ({
      effort: args.effort,
    }));
  assert.equal((await ask("sonnet")).effort, "medium");
  assert.equal((await ask("future-model")).effort, "medium");
  assert.equal((await ask("sonnet", "high")).effort, "high");
});

test("agy suffix wins over a saved effort and only known saved variants can change automatically", async (t) => {
  const { h, save } = await setup(t, "antigravity", true);
  save({ chat: { model: "gemini-4-neon-xhigh", effort: "xhigh" } });
  const ask = (input) =>
    dispatch(h, "llm_headless_ask", { provider: "agy", ...input }, {}, ({ model, effort }) => ({
      model,
      effort,
    }));
  const explicit = await ask({ model: "gemini-4-carbon-low" });
  assert.equal(explicit.model, "gemini-4-carbon-low");
  assert.equal(explicit.effort, "low");
  assert.equal((await ask({ effort: "high" })).model, "gemini-4-neon-high");
  await assert.rejects(ask({ model: "gemini-4-carbon-low", effort: "high" }), /conflicts/);
  save({ chat: { model: "gemini-4-carbon-high" } });
  await assert.rejects(ask({ effort: "xhigh" }), /conflicts/);
  const other = new Hub(h.home);
  try {
    other.db.prepare("INSERT INTO model_catalog VALUES(?,?)").run(
      "antigravity",
      JSON.stringify({
        checkedAt: Date.now(),
        models: ["low", "high"].map((level) => ({ id: "gemini-future-" + level, efforts: [level] })),
      }),
    );
    save({ chat: { model: "gemini-future-high", effort: "high" } });
    assert.equal((await ask({ effort: "low" })).model, "gemini-future-low");
    await assert.rejects(ask({ effort: "medium" }), /conflicts/);
  } finally {
    other.close();
  }
});

test("a CLI update blocks account selection and an in-flight request blocks maintenance", async (t) => {
  const { h } = await setup(t);
  const ask = () =>
    dispatch(
      h,
      "llm_headless_ask",
      { provider: "codex" },
      {},
      () => {
        assert.equal(acquire(h, "cli-update:codex"), null);
        return { ok: true };
      },
      true,
    );
  const release = acquire(h, "cli-update:codex");
  try {
    await assert.rejects(ask(), /업데이트/);
  } finally {
    release();
  }
  assert.equal((await ask()).ok, true);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM lease").get().n, 0);
});

test(
  "existing tmux and custom launches ignore subsequent dashboard changes",
  { timeout: 120000 },
  async (t) => {
    if (!(await tmuxAvailable())) return t.skip("tmux unavailable");
    const { h, save } = await setup(t, "grok");
    const sessionName = uniqueName("model");
    const opts = { provider: "grok", sessionName, timeoutMs: 15000, onModelMismatch: "error" };
    const start = (extra = {}) => dispatch(h, "llm_tmux_start", { ...opts, ...extra }, {}, ensureSession);
    const kill = () => dispatch(h, "llm_tmux_kill", { ...opts, account: "api" }, {}, killSession);
    save({ chat: { model: "grok-4.7", effort: "high" } });
    try {
      const initial = await start();
      assert.equal(initial.runningModel, "grok-4.7");
      assert.equal(initial.effort, "high");
      save({ chat: { model: "grok-4.6", effort: "low" } });
      const live = await start();
      assert.equal(live.created, false);
      assert.equal(live.runningModel, "grok-4.7");
      assert.equal(live.effort, "high");
    } finally {
      await kill();
    }
    process.env.AI_HUB_ALLOW_COMMANDS = "1";
    try {
      const custom = await start({ command: fakeCommand() });
      assert.equal(custom.custom, true);
      assert.equal(custom.effort, null);
    } finally {
      delete process.env.AI_HUB_ALLOW_COMMANDS;
      await kill();
    }
  },
);

test("Grok search defaults stay independent from video and chat", async (t) => {
  const { h, save } = await setup(t, "grok");
  save({ chat: { model: "grok-4.6", effort: "low" }, search: { model: "grok-4.7", effort: "high" } });
  const search = await dispatch(h, "llm_x_search", { query: "fixture" }, {}, xSearch);
  assert.equal(search.model, "grok-4.7");
  assert.equal(search.effort, "high");
  const answer = await dispatch(
    h,
    "llm_headless_ask",
    { provider: "grok", markdown: "SAY: hello" },
    {},
    headlessAsk,
  );
  assert.equal(answer.runningModel, "grok-4.6");
  assert.equal(answer.effort, "low");
});

for (const [provider, generate, model] of [
  ["grok", generateGrokVideo, "grok-4.7"],
  ["muse", generateMuseVideo, "muse-spark-1.2"],
]) {
  test(provider + " keyed and automatic video retries survive dashboard default changes", async (t) => {
    const { h, save } = await setup(t, provider);
    let count = 0,
      observed;
    const submit = async (options, args) => {
      count++;
      observed =
        provider === "grok"
          ? { model: args[args.indexOf("-m") + 1], effort: args[args.indexOf("--reasoning-effort") + 1] }
          : { model: options.model, effort: options.effort };
      throw Error("mock interruption");
    };
    const video = (request) =>
      dispatch(h, "llm_" + provider + "_video", { prompt: "river", ...request }, {}, (args) =>
        generate(args, submit),
      );
    for (const request of [{}, { idempotencyKey: "fixture" }]) {
      const saved = { model, effort: "high" };
      save({ video: saved });
      await assert.rejects(video(request), /mock interruption/);
      assert.deepEqual(observed, saved);
      save({ video: { effort: "low" } });
      const reused = await video(request);
      assert.equal(reused.reused, true);
      assert.equal(reused.model, model);
      assert.equal(reused.effort, "high");
      save({});
      assert.equal((await video(request)).nonce, reused.nonce);
    }
    assert.equal(count, 2);
    await assert.rejects(video({ idempotencyKey: "fixture", effort: "low" }), /different video request/);
  });
}

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGElEQVR4nGNgYPj/nzI8asCoAaMGDBMDADKm/hDlteSrAAAAAElFTkSuQmCC",
  "base64",
);
test("one image snapshot covers API rejection, login fallback, native recovery and retry", async (t) => {
  const { h, save } = await setup(t, "codex", true);
  h.setRoute({ provider: "codex", purpose: "image", order: ["api", "login"] });
  const model = "gpt-image-2.6-sunburst";
  const native = { model: "gpt-6.3-astra", effort: "max" };
  save({ imageApi: { model }, image: native, chat: { effort: "low" } });
  let api = 0,
    cli = 0;
  const transport = {
    fetch: async (url, { body }) => {
      api++;
      assert.equal(JSON.parse(body).model, model);
      save({ image: { model: "gpt-6.2-sol", effort: "low" } });
      return new Response("", { status: 429 });
    },
    run: async (cmd, args, opts) => {
      cli++;
      assert.equal(args[args.indexOf("-m") + 1], native.model);
      assert.ok(args.includes("model_reasoning_effort=max"));
      const thread = "12345678-1234-1234-1234-123456789abc";
      opts.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
      const dir = path.join(current().env.CODEX_HOME, "generated_images", thread);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "new.png"), png);
      return { code: 0 };
    },
  };
  const image = () =>
    dispatch(h, "image_generate", { prompt: "river", idempotencyKey: "mixed" }, {}, (args) =>
      generateImage(args, false, transport),
    );
  const result = await image();
  assert.equal(result.status, "completed");
  assert.equal(result.model, native.model);
  assert.equal(result.effort, native.effort);
  assert.equal(result.accountId, "login");
  await fs.unlink(result.imagePath);
  const retry = await image();
  assert.equal(retry.nonce, result.nonce);
  assert.equal(retry.recovered, true);
  assert.equal(retry.effort, native.effort);
  assert.deepEqual([api, cli], [1, 1]);
});

test("API edits accept a new versioned pin, stay API-only, and replay despite defaults changing", async (t) => {
  const { h, save } = await setup(t);
  const file = path.join(h.exchange, "edit.png");
  await fs.writeFile(file, png);
  const newer = "gpt-image-9.1-test";
  save({ imageApi: { model: "gpt-image-2" } });
  let calls = 0;
  const edit = (request) =>
    dispatch(
      h,
      "image_edit",
      { prompt: "river", images: [file], idempotencyKey: "edit", ...request },
      {},
      (args) =>
        generateImage(args, true, {
          fetch: async (_, { body }) => {
            calls++;
            assert.equal(body.get("model"), newer);
            return Response.json({ data: [{ b64_json: png.toString("base64") }] });
          },
        }),
    );
  assert.equal((await edit({ model: newer })).model, newer);
  save({});
  assert.equal((await edit({ model: newer })).reused, true);
  await assert.rejects(edit({ model: "gpt-image-2" }), /different inputs/);
  assert.equal(calls, 1);
  assert.equal(imageSchema.model.safeParse("gpt-image-2-latest").success, false);
});

test("analysis uses its own verified model and effort, records overrides and preserves keyed replay", async (t) => {
  const { h, save } = await setup(t, "codex", true);
  const videoPath = path.join(h.exchange, "clip.mp4");
  await fs.writeFile(videoPath, "fixture");
  const model = "gpt-6.3-astra";
  save({ analysis: { model, effort: "ultra" }, chat: { effort: "low" } });
  const observed = [];
  const run = async (cmd, args, opts) => {
    observed.push([args[args.indexOf("-m") + 1], args.find((s) => s.startsWith("model_reasoning_effort="))]);
    opts.onStdoutLine(
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "mcp_tool_call",
          status: "completed",
          tool: "video_understanding.video_view",
          server: "codex_apps",
          arguments: { path: videoPath },
          result: { content: [{ type: "image", data: "YQ==" }] },
        },
      }),
    );
    await fs.writeFile(args[args.indexOf("--output-last-message") + 1], "Seen.");
    return { code: 0 };
  };
  const inspect = (request = {}) =>
    dispatch(h, "video_understand", { videoPath, idempotencyKey: "clip", ...request }, {}, (args) =>
      analyze(args, run),
    );
  const first = await inspect();
  assert.equal(first.status, "completed");
  save({ analysis: { model, effort: "medium" } });
  assert.equal((await inspect()).nonce, first.nonce);
  await assert.rejects(inspect({ effort: "high" }), /different inputs/);
  const explicit = await inspect({ idempotencyKey: "second", model, effort: "persistent" });
  assert.equal(explicit.effort, "persistent");
  assert.deepEqual(observed, [
    [model, "model_reasoning_effort=ultra"],
    [model, "model_reasoning_effort=persistent"],
  ]);
  assert.equal(analysisSchema.model.safeParse("gpt-6.2-sol").success, false);
  assert.equal(analysisSchema.effort.safeParse("minimal").success, false);
});
