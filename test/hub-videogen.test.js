import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hub } from "../src/hub/store.js";
import { dispatch } from "../src/hub/dispatch.js";
import { NoAvailableAccount } from "../src/hub/accounts.js";
import { routeVideo } from "../src/hub/videos.js";
import { current } from "../src/hub/context.js";
import { createServer } from "../src/server.js";
import { videoStatus } from "../src/video-jobs.js";
import { generateMuseVideo } from "../src/muse-video.js";
import { generateGrokVideo } from "../src/grok-video.js";
import { LlmRouterError } from "../src/runtime.js";
import { tempDir, installFakeClis } from "./helpers.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGP4z8DwnxLMMGrAqAGjBgwXAwAwxP4QHCfkAAAAAABJRU5ErkJggg==",
  "base64",
);
const clip = Buffer.from(
  "000000106674797069736F6D00000000000000106D6F6F760000000866726565000000106D6461740102030405060708",
  "hex",
);

async function fixture(t) {
  let h;
  t.after(() => h?.close());
  h = new Hub(await tempDir(t, "hub-videogen-"));
  await installFakeClis(t);
  for (const provider of ["muse", "grok"]) {
    const keyRef = "HUB_KEY_FAKE_VIDEO_" + provider.toUpperCase();
    process.env[keyRef] = "fixture-only";
    t.after(() => {
      delete process.env[keyRef];
    });
    h.add({ id: provider, provider, mode: "key", keyRef });
  }
  const files = await Promise.all(
    ["open", "style", "middle", "close"].map(async (n, i) => {
      const file = path.join(h.exchange, n + ".png");
      await fs.writeFile(file, Buffer.concat([png, Buffer.from([i])]));
      return file;
    }),
  );
  h.setRoute({ provider: "grok", purpose: "video", order: ["grok"] });
  const args = {
    prompt: "A cup fills. Match @Image1.",
    idempotencyKey: "shot-01",
    durationSeconds: 10,
    firstFramePath: files[0],
    lastFramePath: files[3],
    keyframes: [{ path: files[2], timestampSeconds: 5 }],
    referenceImages: [{ path: files[1], role: "Palette of @Image1" }],
  };
  return { h, args };
}

async function grokRun(command, argv, { cwd, onStdoutLine }) {
  assert.equal(command, "grok");
  const value = (key) => argv[argv.indexOf(key) + 1];
  const request = JSON.parse((await fs.readFile(value("--prompt-file"), "utf8")).split("\n").at(-1));
  assert.equal(request.duration, 10);
  assert.equal(request.aspect_ratio, "16:9");
  assert.equal(request.prompt, "A cup fills. Match <IMAGE_1>.\n<IMAGE_1>: Palette of <IMAGE_1>");
  const order = [
    request.image_path,
    ...request.reference_image_paths,
    request.keyframes[0].image_path,
    request.last_frame_path,
  ];
  assert.deepEqual(await Promise.all(order.map(async (p) => (await fs.readFile(p)).at(-1))), [0, 1, 2, 3]);
  assert.equal(request.keyframes[0].timestamp_s, 5);
  const media = {
    type: "GenerateVideo",
    path: path.join(cwd, "clip.mp4"),
    filename: "clip.mp4",
  };
  await fs.writeFile(media.path, clip);
  onStdoutLine(
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      session_id: value("--session-id"),
      tool_call: {
        function: {
          name: "GenerateVideo",
          arguments: request,
          result: { success: media },
        },
      },
    }),
  );
  return { code: 0, elapsedMs: 23, stderr: "" };
}

test("first, timed, last and general references survive verified Muse non-submission, Grok fallback and replay", async (t) => {
  const { h, args } = await fixture(t);
  const attempts = [];
  const run = (input = args) =>
    dispatch(h, "video_generate", input, {}, async (a) => {
      if (!a.replayOnly) attempts.push(current().account.id);
      if (a.provider === "grok") return generateGrokVideo(a, grokRun);
      return generateMuseVideo(a, async (request) => {
        assert.match(request.markdown, /Open directly on @Image1/);
        assert.match(request.markdown, /Match @Image2/);
        assert.match(request.markdown, /Palette of @Image2/);
        assert.match(request.markdown, /Reach the state in @Image3 around 5 seconds/);
        assert.match(request.markdown, /End on @Image4/);
        throw new LlmRouterError("spawn failed", { notSubmitted: true });
      });
    });
  const result = await run();
  assert.equal(result.provider, "grok");
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.fallbackReason, "muse_unavailable_before_submission");
  assert.equal(result.status, "completed");
  assert.deepEqual(attempts, ["muse", "grok"]);
  h.update("grok", { enabled: false });
  h.setRoute({ provider: "grok", purpose: "video", order: [] });
  const replay = await run();
  assert.equal(replay.nonce, result.nonce);
  assert.equal(replay.reused, true);
  assert.equal(replay.fallbackUsed, true);
  assert.equal(
    (
      await videoStatus({
        stateDir: h.state,
        idempotencyKey: args.idempotencyKey,
      })
    ).nonce,
    result.nonce,
  );
  await assert.rejects(
    run({
      ...args,
      keyframes: [{ ...args.keyframes[0], timestampSeconds: 6 }],
    }),
    /different video/,
  );
  await assert.rejects(run({ ...args, lastFramePath: args.firstFramePath }), /different video/);
  await assert.rejects(run({ ...args, provider: "muse" }), /different video/);
  await assert.rejects(run({ ...args, firstFramePath: args.referenceImages[0].path }), /Do not repeat/);
  await assert.rejects(
    run({
      ...args,
      keyframes: [...args.keyframes, { path: args.lastFramePath, timestampSeconds: 5.2 }],
    }),
    /1\/3 second/,
  );
  assert.deepEqual(attempts, ["muse", "grok"]);
});

test("a final preflight rejection preserves its reason, nonce and retry status", async (t) => {
  const { h, args } = await fixture(t);
  for (const provider of ["muse", "grok", "auto"]) {
    const reject = async () => {
      throw new LlmRouterError("test executable missing", {
        notSubmitted: true,
      });
    };
    const input = { ...args, provider, idempotencyKey: "reject-" + provider };
    let nonce;
    await assert.rejects(
      dispatch(h, "video_generate", input, {}, (a) =>
        a.provider === "muse" ? generateMuseVideo(a, reject) : generateGrokVideo(a, reject),
      ),
      (e) => {
        assert.match(e.message, /test executable missing/);
        assert.equal(e.details.status, "failed_not_submitted");
        assert.equal(e.details.retryable, true);
        nonce = e.details.nonce;
        return !!nonce;
      },
    );
    const status = await videoStatus({
      stateDir: h.state,
      idempotencyKey: input.idempotencyKey,
    });
    assert.equal(status.nonce, nonce);
    assert.equal(status.provider, provider === "muse" ? "muse" : "grok");
    assert.equal(status.fallbackUsed, provider === "auto" ? true : undefined);
    const journal = path.join(h.state, "video-jobs", nonce + ".json");
    await fs.writeFile(journal + ".receipt", "damaged");
    assert.equal((await videoStatus({ stateDir: h.state, nonce })).status, "unknown");
    assert.equal(JSON.parse(await fs.readFile(journal, "utf8")).status, "unknown");
  }
});

test("a rejected Muse account advances to the next Muse login before Grok", async (t) => {
  const { h, args } = await fixture(t);
  const keyRef = "HUB_KEY_FAKE_MUSE_BACKUP";
  process.env[keyRef] = "fixture-only";
  t.after(() => {
    delete process.env[keyRef];
  });
  h.add({ id: "backup", provider: "muse", mode: "key", keyRef });
  h.setRoute({ provider: "muse", purpose: "video", order: ["muse", "backup"] });
  const attempts = [];
  const result = await dispatch(h, "video_generate", args, {}, (a) =>
    generateMuseVideo(a, async (request) => {
      const account = current().account.id;
      attempts.push(account);
      if (account === "muse") throw new LlmRouterError("not started", { notSubmitted: true });
      const dir = path.join(request.cwd, "generated_videos");
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, "clip.mp4"), clip);
      return { success: true, answer: "done", exitCode: 0 };
    }),
  );
  assert.equal(result.status, "completed");
  assert.equal(result.accountId, "backup");
  assert.equal(result.fallbackUsed, false);
  assert.deepEqual(attempts, ["muse", "backup"]);
});

test("a projected Grok stream needs an exact session, settings and image receipt", async (t) => {
  const { h, args } = await fixture(t);
  for (const variation of ["valid", "missing", "time", "duration", "prompt", "file"]) {
    let request,
      seen = 0;
    const run = async (command, argv, { cwd, onStdoutLine }) => {
      const arg = (key) => argv[argv.indexOf(key) + 1];
      request = JSON.parse((await fs.readFile(arg("--prompt-file"), "utf8")).split("\n").at(-1));
      const media = {
        type: "GenerateVideo",
        path: path.join(cwd, "sample.mp4"),
        filename: "sample.mp4",
      };
      await fs.writeFile(media.path, clip);
      onStdoutLine(
        JSON.stringify({
          type: "tool_call",
          subtype: "completed",
          session_id: arg("--session-id"),
          tool_call: {
            function: {
              name: "image_to_video",
              arguments: { image: request.image_path, prompt: request.prompt },
              result: { success: media },
            },
          },
        }),
      );
      return { code: 0, elapsedMs: 17 };
    };
    const receipt = ({ grokHome, sessionId, media }) => {
      seen++;
      assert.equal(grokHome, current().env.GROK_HOME);
      assert.ok(sessionId);
      assert.equal(media.filename, "sample.mp4");
      if (variation === "missing") return null;
      const actual = structuredClone(request);
      if (variation === "time") actual.keyframes[0].timestamp_s++;
      if (variation === "duration") actual.duration++;
      if (variation === "prompt") actual.prompt = "different";
      if (variation === "file") actual.last_frame_path = actual.image_path;
      return actual;
    };
    const input = {
      ...args,
      provider: "grok",
      prompt: "pour",
      referenceImages: undefined,
      idempotencyKey: variation,
    };
    const work = dispatch(h, "video_generate", input, {}, (a) => generateGrokVideo(a, run, receipt));
    if (variation === "valid") {
      const result = await work;
      assert.equal(result.status, "completed");
      assert.equal(result.grokReceipt.source, "grok.session");
    } else {
      await assert.rejects(work, (e) => e.details.status === "unknown");
      const status = await videoStatus({
        stateDir: h.state,
        idempotencyKey: variation,
      });
      assert.equal(status.grokReceipt.source, "unverified");
      assert.equal(status.videoPath, undefined);
    }
    assert.equal(seen, 1);
  }
});

test("auto cannot submit twice on concurrent calls, unknown result, cancellation or ordinary errors", async (t) => {
  const { h, args } = await fixture(t);
  let calls = 0;
  const entered = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const run = () =>
    dispatch(h, "video_generate", args, {}, (a) => {
      assert.equal(a.provider, "muse");
      return generateMuseVideo(a, async () => {
        calls++;
        entered.resolve();
        await finish.promise;
        throw new LlmRouterError("lost response", { timedOut: true });
      });
    });
  const pending = run();
  await entered.promise;
  try {
    const again = await run();
    assert.equal(again.status, "running");
    assert.equal(again.reused, true);
  } finally {
    finish.resolve();
  }
  await assert.rejects(pending, (e) => e.details?.status === "unknown");
  assert.equal((await run()).status, "unknown");
  assert.equal(calls, 1);
  for (const cancel of [true, false]) {
    const stop = new AbortController();
    const routes = [];
    await assert.rejects(
      routeVideo(
        args,
        async (p) => {
          routes.push(p);
          if (cancel) {
            stop.abort();
            throw new NoAvailableAccount("muse", "unavailable");
          }
          throw Error("No available muse account");
        },
        stop.signal,
      ),
    );
    assert.deepEqual(routes, ["muse"]);
  }
});

test("an unavailable fallback preserves the original Muse job error and nonce", async (t) => {
  const { args } = await fixture(t);
  const first = new LlmRouterError("Muse did not submit", { nonce: "test-muse-job", retryable: true });
  const second = new LlmRouterError("Grok did not submit", { nonce: "test-grok-job" });
  for (const cause of [undefined, second]) {
    const attempts = [];
    await assert.rejects(routeVideo(args, async (provider) => {
      attempts.push(provider);
      throw new NoAvailableAccount(provider, "unavailable", { cause: provider === "muse" ? first : cause });
    }), (error) => error === (cause ?? first));
    assert.deepEqual(attempts, ["muse", "grok"]);
  }
});

test("disabled Muse and explicit pins respect routing boundaries, including exclusion", async (t) => {
  const { h, args } = await fixture(t);
  h.setRoute({
    provider: "muse",
    purpose: "video",
    order: [],
    excludeAll: true,
  });
  const routes = [];
  const run = (input) =>
    dispatch(h, "video_generate", input, {}, async (a) => {
      routes.push(a.provider);
      return { provider: a.provider };
    });
  await assert.rejects(run({ ...args, provider: "muse" }), NoAvailableAccount);
  h.setRoute({ provider: "grok", purpose: "video", order: [] });
  await assert.rejects(run(args), /explicit Grok video account order/);
  h.add({
    id: "subscription",
    provider: "grok",
    mode: "profile",
    priority: 999,
  });
  assert.deepEqual(
    h.candidates("grok", "video", undefined, { grokFallback: true }).map((a) => a.id),
    ["subscription"],
  );
  h.setRoute({ provider: "grok", purpose: "video", order: ["grok"] });
  assert.equal((await run(args)).provider, "grok");
  await run({ ...args, provider: "muse", account: "muse" });
  await run({ ...args, provider: "grok" });
  assert.deepEqual(routes, ["grok", "muse", "grok"]);
});

test("managed MCP advertises distinct frame inputs and rejects ambiguous, unsupported or unkeyed video calls", async (t) => {
  let h;
  t.after(() => h?.close());
  h = new Hub(await tempDir(t, "hub-mcp-video-"));
  const server = createServer(h),
    client = new Client({ name: "test", version: "1" });
  const [l, r] = InMemoryTransport.createLinkedPair();
  await server.connect(r);
  await client.connect(l);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const tools = (await client.listTools()).tools;
  for (const [name, fields] of [
    ["llm_muse_video", { firstFramePath: "start.png", lastFramePath: "end.png" }],
    ["llm_muse_video", { keyframes: [{ path: "middle.png", timestampSeconds: 3 }] }],
    ["llm_grok_video", { previous_video: { id: "existing-clip" } }],
    ["llm_grok_video", { keyframes: [{ path: "middle.png", timestampSeconds: 3, role: "extra" }] }],
  ]) {
    const reply = await client.callTool({ name, arguments: { prompt: "fill", ...fields } });
    assert.equal(reply.isError, true, name);
    // The SDK must reject the inputs before dispatch, even on a host with no accounts.
    assert.match(reply.content[0].text, /unrecognized key/i, name);
  }
  const { inputSchema: schema } = tools.find((t) => t.name === "video_generate");
  assert.ok(schema.required.includes("idempotencyKey"));
  assert.deepEqual(schema.properties.provider.enum, ["auto", "muse", "grok"]);
  for (const k of ["firstFramePath", "keyframes", "lastFramePath", "referenceImages"])
    assert.ok(schema.properties[k].description);
  for (const override of [
    { idempotencyKey: undefined },
    { provider: "gemini" },
    { account: "muse" },
    { resolution: "720p" },
    { durationSeconds: 16 },
    { unexpectedFrame: "middle" },
    { prompt: "@Image1" },
    { prompt: "<IMAGE_0>" },
    { previous_video: { id: "clip" } },
    { keyframes: [{ path: "middle", timestampSeconds: 4 }] },
    {
      keyframes: [
        { path: "a", timestampSeconds: 2 },
        { path: "b", timestampSeconds: 1 },
      ],
    },
    { provider: "grok", previous_video: { id: "clip" } },
    { provider: "muse", resolution: "720p" },
    { firstFramePath: path.join(h.home, "hub.sqlite") },
    { keyframes: [{ path: "a", timestampSeconds: 2, role: "bad" }] },
  ]) {
    const reply = await client.callTool({
      name: "video_generate",
      arguments: { prompt: "fill", idempotencyKey: "test", ...override },
    });
    assert.equal(reply.isError, true, JSON.stringify(override));
    assert.doesNotMatch(reply.content[0].text, /No enabled|No available/);
  }
});
