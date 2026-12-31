import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Hub } from "../src/hub/store.js";
import { createServer } from "../src/server.js";
import { listen, serviceToken } from "../src/hub/web.js";
import { httpHandler } from "../src/hub/mcp.js";
import { dispatch } from "../src/hub/dispatch.js";
import { invoke } from "../src/hub/invoke.js";
import { current } from "../src/hub/context.js";
import { pin, pinned, acquire } from "../src/hub/locks.js";
import { allowedPath, scopedInput } from "../src/hub/paths.js";

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-mcp-"));
  const h = new Hub(dir);
  t.after(async () => {
    h.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return h;
}
test("cancelled preflight reports cancellation on stdio and HTTP without starting a provider", async (t) => {
  const h = await setup(t);
  for (const http of [true, false]) {
    const stop = new AbortController();
    const signal = stop.signal;
    stop.abort();
    await assert.rejects(
      dispatch(h, "llm_headless_ask", { provider: "claude", markdown: "not sent" }, { signal }, assert.fail, http),
      (e) => e.details?.cancelled === true,
    );
    const mid = new AbortController();
    await assert.rejects(
      dispatch(h, "llm_list_providers", {}, { signal: mid.signal }, (_args, extra) => {
        mid.abort();
        extra.signal.throwIfAborted();
      }, http),
      (e) => e.details?.cancelled === true,
    );
  }
});

test("all 17 router tools exposed on managed MCP, custom command and stateDir blocked", async (t) => {
  const h = await setup(t);
  const legacy = createServer(),
    managed = createServer(h);
  const [l, r] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "1" });
  await managed.connect(r);
  await c.connect(l);
  t.after(async () => {
    await c.close();
    await managed.close();
    await legacy.close();
  });
  const { tools } = await c.listTools();
  const names = tools.map((x) => x.name);
  const requested = tools.filter((tool) => tool.description?.includes("solely for cost or quota"));
  assert.deepEqual(requested.map((t) => t.name).sort(), [
    "audio_understand",
    "image_edit",
    "image_generate",
    "llm_grok_video",
    "llm_muse_video",
    "sound_extend",
    "sound_generate",
    "video_generate",
    "video_understand",
  ]);
  const old = Object.keys(legacy._registeredTools);
  assert.equal(old.length, 17);
  for (const name of old) assert.ok(names.includes(name));
  const progress = [];
  const unconfigured = await c.callTool(
    { name: "llm_tmux_ask", arguments: { provider: "codex", markdown: "private fixture text" } },
    undefined,
    { onprogress: (event) => progress.push(event) },
  );
  assert.equal(unconfigured.isError, true);
  assert.equal(progress[0]?.progress, 1, "report progress during account selection");
  assert.doesNotMatch(JSON.stringify(progress), /private fixture text/);
  const muse = tools.find((x) => x.name === "llm_muse_video");
  for (const key of ["account", "referenceImages", "previous_video"])
    assert.ok(muse.inputSchema.properties[key]);
  assert.match(muse.description, /State at about 5 seconds/);
  assert.match(muse.description, /keyless/);
  const analysis = tools.find((x) => x.name === "video_understand");
  assert.match(analysis.description, /Requires a Codex login.*get_metadata.*video_view.*audio:true/);
  assert.match(analysis.inputSchema.properties.account.description, /Codex login/);
  assert.match(analysis.inputSchema.properties.videoPath.description, /upload the original/);
  assert.doesNotMatch(JSON.stringify(analysis), /video_read|paid OpenAI|API key|Responses API/i);
  assert.ok(analysis.inputSchema.properties.mode.enum.includes("metadata"));
  const audio = tools.find((t) => t.name === "audio_understand").inputSchema;
  assert.deepEqual(audio.properties.timeline.enum, ["auto", "detailed", "off"]);
  assert.equal(audio.properties.timeline.default, "auto");
  assert.ok(!audio.required.includes("timeline"));
  const sound = tools.find((x) => x.name === "sound_generate");
  assert.deepEqual(sound.inputSchema.required, ["kind", "prompt", "seconds", "idempotencyKey"]);
  assert.match(sound.description, /sent to OpenAI/);
  assert.match(sound.inputSchema.properties.account.description, /Codex login/);
  assert.deepEqual(sound.inputSchema.properties.kind.enum, ["music", "sfx", "ambience"]);
  const extension = tools.find((x) => x.name === "sound_extend");
  for (const props of [sound.inputSchema.properties, extension.inputSchema.properties])
    for (const field of ["language", "transcript", "voice", "voice_id", "text"])
      assert.equal(props[field], undefined);
  for (const name of ["sound_voice_create", "sound_voices", "sound_speech"]) {
    assert.ok(!names.includes(name));
    const result = await c.callTool({ name, arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not found|unknown tool/i);
  }
  assert.equal(tools.find((x) => x.name === "sound_status").inputSchema.properties.account, undefined);
  const generate = tools.find((x) => x.name === "image_generate").inputSchema.properties;
  const edit = tools.find((x) => x.name === "image_edit").inputSchema.properties;
  assert.ok(generate.provider.enum.includes("gemini"));
  assert.ok(edit.provider.enum.includes("nano-banana"));
  assert.equal(generate.extractPart, undefined);
  assert.equal(edit.extractPart.type, "string");
  assert.equal(generate.referenceImages.items.type, "string");
  assert.equal(edit.mask.type, "string");
  assert.ok(edit.background.enum.includes("transparent"));
  for (const [name, args] of [
    ["sound_generate", { kind: "music", prompt: "fixture", seconds: 1, source_state: "file" }],
    ["sound_status", { task_id: "denied" }],
    ["sound_generate", { kind: "sfx", prompt: "fixture", seconds: 1, voice_id: "unavailable" }],
    ["sound_generate", { kind: "sfx", prompt: "fixture", seconds: 1, text: "line" }],
    [
      "sound_extend",
      { sourceNonce: "5a91c5c3-8f97-46b7-8a9c-43bb5bebe498", seconds: 5, prompt: "x", transcript: [] },
    ],
    [
      "sound_extend",
      { sourceNonce: "5a91c5c3-8f97-46b7-8a9c-43bb5bebe498", seconds: 5, prompt: "x", language: "en" },
    ],
    [
      "sound_extend",
      { sourceNonce: "5a91c5c3-8f97-46b7-8a9c-43bb5bebe498", seconds: 5, prompt: "x", source_state: "file" },
    ],
    ["image_generate", { mask: "ignored.png" }],
    ["image_generate", { images: ["original.png"] }],
    ["image_generate", { provider: "unknown" }],
    ["image_generate", { provider: "gemini", extractPart: "arm" }],
    ["image_edit", { images: ["original.png"], referenceImages: ["ignored.png"] }],
    ["video_understand", { videoPath: "clip.mp4", start: 12 }],
  ]) {
    const result = await c.callTool({
      name,
      arguments: {
        ...(name.startsWith("image_") ? { prompt: "fixture" } : {}),
        idempotencyKey: "reject-unknown",
        ...args,
      },
    });
    assert.equal(result.isError, true);
    assert.match(
      result.content[0].text,
      args.provider === "unknown" ? /invalid option.*provider/i : /unrecognized|unexpected|unknown key/i,
    );
  }
  const denied = path.join(h.home, "private.png");
  await fs.writeFile(denied, "fixture");
  for (const http of [true, false])
    for (const input of [{ mask: denied }, { referenceImages: [denied] }])
      assert.throws(() => scopedInput(h, input, http), /outside permitted/);
  for (const [name, args] of [
    [
      "sound_generate",
      {
        kind: "ambience",
        prompt: "fixture",
        seconds: 1,
        idempotencyKey: "progress-only",
      },
    ],
    ["image_generate", { prompt: "fixture", idempotencyKey: "progress-only" }],
    ["video_understand", { videoPath: path.join(h.exchange, "missing.mp4"), mode: "summary" }],
  ]) {
    const progress = [];
    // No accounts are registered. Progress starts even before routing or file validation.
    const result = await c.callTool({ name, arguments: args }, undefined, {
      onprogress: (item) => progress.push(item.progress),
    });
    assert.equal(result.isError, true);
    assert.deepEqual(progress, [1]);
  }
  for (const args of [{ command: "bogus" }, { stateDir: os.tmpdir() }]) {
    const out = await c.callTool({
      name: "llm_tmux_start",
      arguments: { provider: "muse", ...args },
    });
    assert.equal(out.isError, true);
    assert.match(out.content[0].text, /disabled|fixed state/);
  }
});
test("the UI and MCP refuse cross-origin browser preflights and writes, even with valid keys", async (t) => {
  const h = await setup(t);
  const server = await listen(h, 0, { mcp: httpHandler(h) });
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const origin = "https://other.example";
  for (const [route, name] of [
    ["/api/accounts", "admin"],
    ["/mcp", "mcp"],
  ]) {
    const preflight = await fetch(base + route, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "x-ai-hub, content-type, authorization",
      },
    });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    assert.equal(preflight.headers.get("access-control-allow-headers"), null);
    const post = await fetch(base + route, {
      method: "POST",
      headers: {
        origin,
        authorization: "Bearer " + serviceToken(h, name),
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider: "codex", id: "blocked" }),
    });
    assert.equal(post.status, 403);
  }
  assert.deepEqual(h.list(), []);
});
test("authenticated HTTP MCP works through the SDK and cannot use admin credentials", async (t) => {
  const h = await setup(t);
  const server = await listen(h, 0, { mcp: httpHandler(h) });
  const url = new URL("http://127.0.0.1:" + server.address().port + "/mcp");
  t.after(() => server.close());
  const ui = {
    "X-AI-Hub": "local-ui",
    "Sec-Fetch-Site": "same-origin",
    origin: url.origin,
    "Content-Type": "application/json",
  };
  const admin = { authorization: "Bearer " + serviceToken(h) };
  for (const headers of [{}, admin, ui, { ...ui, ...admin }]) {
    const response = await fetch(url, { method: "POST", headers, body: "{}" });
    assert.equal(response.status, 401);
  }
  const wrongType = await fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + serviceToken(h, "mcp"),
      "content-type": "application/jsonp",
    },
    body: "{}",
  });
  assert.equal(wrongType.status, 415);
  const c = new Client({ name: "web-test", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { authorization: "Bearer " + serviceToken(h, "mcp") },
      },
    }),
  );
  t.after(async () => {
    await c.close();
  });
  assert.ok((await c.listTools()).tools.length >= 18);
  const result = await c.callTool({ name: "hub_accounts", arguments: {} });
  assert.deepEqual(JSON.parse(result.content[0].text).accounts, []);
});
test("tmux pins persist after reordering, cross-process leases exclude duplicate workers", async (t) => {
  const h = await setup(t);
  for (const id of ["one", "two"]) h.add({ provider: "muse", id });
  pin(h, "muse", "ask", "two");
  h.update("one", { priority: 0 });
  const second = new Hub(h.home);
  try {
    const unlock = acquire(h, "key");
    assert.equal(acquire(second, "key"), null);
    unlock();
    const next = acquire(second, "key");
    assert.equal(typeof next, "function");
    next();
    const args = { provider: "muse", sessionName: "ask" };
    assert.equal(
      (
        await dispatch(second, "llm_tmux_status", args, {}, () => ({
          id: current().account.id,
        }))
      ).id,
      "two",
    );
    h.setNames("two", { callId: "first-name" });
    h.setNames("two", { callId: "new-name" });
    for (const account of ["two", "first-name", "new-name"]) {
      const result = await dispatch(second, "llm_tmux_status", { ...args, account }, {}, (input) => {
        assert.equal(input.account, "two");
        assert.equal(current().account.id, "two");
        return { paneText: "two", path: current().env.HOME };
      });
      assert.equal(result.accountId, "new-name");
      assert.equal(result.paneText, "two");
      assert.equal(result.path, path.join(h.profiles, "two"));
      assert.equal(pinned(h, "muse", "ask"), "two");
    }
    await assert.rejects(
      dispatch(h, "llm_tmux_status", { ...args, account: "one" }, {}, () => assert.fail()),
      /pinned/,
    );
    await dispatch(h, "llm_tmux_kill", args, {}, () => ({ killed: true }));
    assert.equal(pinned(h, "muse", "ask"), undefined);
  } finally {
    second.close();
  }
});
test("workspace policy rejects canonical escapes and access to account state", async (t) => {
  const h = await setup(t);
  const exchange = path.join(h.home, "exchange");
  await fs.mkdir(exchange, { recursive: true });
  const input = path.join(exchange, "sample.mp4");
  await fs.writeFile(input, "fixture");
  assert.equal(allowedPath(h, input, true), input);
  assert.equal(allowedPath(h, await fs.realpath(input), true), input);
  assert.throws(() => allowedPath(h, path.join(h.home, "hub.sqlite"), true));
  const alias = path.join(exchange, "alias");
  await fs.symlink(h.home, alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => allowedPath(h, path.join(alias, "hub.sqlite"), true));
  const redirected = path.join(h.state, "images");
  await fs.symlink(h.home, redirected, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => allowedPath(h, path.join(redirected, "hub.sqlite"), true));
});

test("workspace aliases accept their real root without admitting redirected or private targets", async (t) => {
  const h = await setup(t);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-workspace-"));
  const original = process.env.AI_HUB_WORKSPACES;
  t.after(async () => {
    if (original === undefined) delete process.env.AI_HUB_WORKSPACES;
    else process.env.AI_HUB_WORKSPACES = original;
    await fs.rm(root, { recursive: true, force: true });
  });
  const real = path.join(root, "real");
  const alias = path.join(root, "alias");
  const type = process.platform === "win32" ? "junction" : "dir";
  await fs.mkdir(real);
  await fs.symlink(real, alias, type);
  process.env.AI_HUB_WORKSPACES = alias;
  const clip = path.join(real, "clip.mp4");
  await fs.writeFile(clip, "clip");
  assert.equal(allowedPath(h, path.join(alias, "clip.mp4"), true), await fs.realpath(clip));
  assert.equal(allowedPath(h, await fs.realpath(clip), true), await fs.realpath(clip));
  assert.equal(allowedPath(h, await fs.realpath(real), true, true), await fs.realpath(real));
  assert.throws(() => allowedPath(h, alias, true, true));
  await fs.symlink(h.home, path.join(real, "other"), type);
  assert.throws(() => allowedPath(h, path.join(real, "other", "hub.sqlite"), true));
  await fs.writeFile(path.join(real, ".env"), "private");
  assert.throws(() => allowedPath(h, path.join(real, ".env"), true));
});

test("managed paid video replay requires no enabled account and does not submit twice", async (t) => {
  const h = await setup(t);
  const a = h.add({ id: "m1", provider: "muse" });
  const { withAccount } = await import("../src/hub/context.js");
  const { generateMuseVideo } = await import("../src/muse-video.js");
  const options = {
    stateDir: h.state,
    prompt: "quiet river",
    idempotencyKey: "river-v1",
  };
  let calls = 0;
  await assert.rejects(
    withAccount(h, a, () =>
      generateMuseVideo(options, async () => {
        calls++;
        throw Error("lost result");
      }),
    ),
  );
  h.update(a.id, { enabled: false });
  const replay = await dispatch(h, "llm_muse_video", options, {}, (args) =>
    generateMuseVideo(args, () => assert.fail()),
  );
  assert.equal(replay.accountId, "m1");
  h.setNames("m1", { callId: "muse-work" });
  const renamed = await dispatch(h, "llm_muse_video", { ...options, account: "muse-work" }, {}, (args) =>
    generateMuseVideo(args, () => assert.fail()),
  );
  assert.equal(renamed.accountId, "muse-work");
  assert.equal(renamed.nonce, replay.nonce);
  assert.equal(renamed.reused, true);
  const { listRequests } = await import("../src/history.js");
  const history = await dispatch(h, "llm_requests", { nonce: replay.nonce }, {}, listRequests);
  assert.equal(history.requests[0].accountId, "muse-work");
  assert.equal((await listRequests({ stateDir: h.state })).requests[0].accountId, "m1");
  await assert.rejects(
    dispatch(h, "llm_muse_video", { ...options, account: "m2" }, {}, (args) =>
      generateMuseVideo(args, () => assert.fail()),
    ),
    /different account/,
  );
  assert.equal(replay.reused, true);
  assert.equal(replay.status, "unknown");
  assert.equal(calls, 1);
  await assert.rejects(
    dispatch(h, "llm_muse_video", { ...options, prompt: "different" }, {}, (args) =>
      generateMuseVideo(args, () => assert.fail()),
    ),
    /different video/,
  );
});

test("MCP rejects a pinned key even for metadata without resolving credentials or submitting a job", async (t) => {
  const h = await setup(t);
  h.add({
    id: "api",
    provider: "codex",
    mode: "key",
    keyRef: "HUB_KEY_UNUSED",
  });
  h.add({ id: "login", provider: "codex" });
  const videoPath = path.join(h.exchange, "test.mp4");
  await fs.writeFile(videoPath, "fixture");
  const server = createServer(h);
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "login-only", version: "1" });
  await server.connect(right);
  await client.connect(left);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const reply = await client.callTool({
    name: "video_understand",
    arguments: {
      videoPath,
      mode: "metadata",
      account: "api",
      idempotencyKey: "metadata-no-key",
    },
  });
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /requires a Codex login/);
  assert.equal(h.db.prepare("SELECT count(*) AS total FROM job").get().total, 0);
  assert.equal(h.get("api").status, "unchecked");
});

test("managed stdio binary exposes all 30 tools and serves account routing in a new process", async (t) => {
  const h = await setup(t);
  h.add({ id: "local-test", provider: "codex" });
  h.setRoute({ provider: "codex", purpose: "analysis", order: ["local-test"] });
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { fileURLToPath } = await import("node:url");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../bin/ai-account-hub.js", import.meta.url)), "--home", h.home, "mcp"],
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-test", version: "1" });
  try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.equal(names.length, 30);
    assert.ok(names.includes("llm_chat"));
    for (const name of [
      "video_generate",
      "video_status",
      "hub_accounts",
      "image_edit",
      "image_status",
      "image_generate",
      "video_understand",
      "audio_understand",
      "analysis_status",
      "sound_generate",
      "sound_extend",
      "sound_status",
    ])
      assert.ok(names.includes(name));
    const response = await client.callTool({
      name: "hub_accounts",
      arguments: {},
    });
    const summary = JSON.parse(response.content[0].text);
    assert.equal(summary.accounts[0].id, "local-test");
    assert.deepEqual(summary.routes[0].order, ["local-test"]);
    h.setNames("local-test", {
      callId: "codex-main",
      alias: "private@example.com",
    });
    const changed = await client.callTool({
      name: "hub_accounts",
      arguments: {},
    });
    assert.doesNotMatch(changed.content[0].text, /local-test|private@example|alias/);
    const next = JSON.parse(changed.content[0].text);
    assert.equal(next.accounts[0].id, "codex-main");
    assert.deepEqual(next.routes[0].order, ["codex-main"]);
    h.cool("local-test", 30000);
    const error = await client.callTool({
      name: "llm_headless_ask",
      arguments: { provider: "codex", markdown: "must never run" },
    });
    assert.equal(error.isError, true);
    assert.match(error.content[0].text, /codex-main=cooldown/);
    assert.doesNotMatch(error.content[0].text, /local-test|private@example/);
  } finally {
    await client.close();
  }
});

test("shutdown tracks HTTP work past disconnect and rejects new submissions", async (t) => {
  const h = await setup(t);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const request = dispatch(h, "hub_accounts", {}, {}, () => pending, true);
  assert.equal(h.activeRequests.size, 1);
  h.draining = true;
  await assert.rejects(
    dispatch(h, "hub_accounts", {}, {}, () => assert.fail(), true),
    /stopping/,
  );
  release({ ok: true });
  assert.deepEqual(await request, { ok: true });
  assert.equal(h.activeRequests.size, 0);
});

test("managed stdio shutdown drains paid execution after the caller disconnects", async (t) => {
  const h = await setup(t);
  process.env.HUB_KEY_STDIO_TEST = "mock";
  t.after(() => {
    delete process.env.HUB_KEY_STDIO_TEST;
  });
  h.add({
    id: "api",
    mode: "key",
    keyRef: "HUB_KEY_STDIO_TEST",
    provider: "codex",
  });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const client = new AbortController();
  const job = dispatch(
    h,
    "image_generate",
    { prompt: "fixture", idempotencyKey: "stdio" },
    { signal: client.signal },
    async (_, extra) => {
      started.resolve();
      assert.equal(extra.signal, undefined);
      await release.promise;
      return { status: "completed" };
    },
  );
  await Promise.race([started.promise, job]);
  client.abort();
  h.draining = true;
  h.stopping.abort();
  assert.equal(h.activeRequests.size, 1);
  const drain = Promise.allSettled([...h.activeRequests]);
  release.resolve();
  await drain;
  assert.equal((await job).status, "completed");
  assert.equal(h.activeRequests.size, 0);
});

test("one-shot CLI timeouts drain outstanding receipts before the database closes", async (t) => {
  const h = await setup(t);
  h.db.exec("CREATE TEMP TABLE receipt (tool TEXT)");
  t.mock.method(Client.prototype, "callTool", async ({ name }) => {
    const work = new Promise((resolve) => setImmediate(resolve)).then(() =>
      h.db.prepare("INSERT INTO receipt VALUES (?)").run(name),
    );
    h.activeRequests.add(work);
    throw Error("mock client timeout");
  });
  for (const name of ["image_generate", "video_generate", "video_understand", "sound_generate"]) {
    await assert.rejects(invoke(h, name, {}), /mock client timeout/);
    assert.equal(h.db.prepare("SELECT tool FROM receipt WHERE tool=?").get(name)?.tool, name);
  }
});

test("unapproved HTTP paths give the same error for missing and existing files", async (t) => {
  const h = await setup(t);
  const error = (file) => {
    try {
      allowedPath(h, file, true);
    } catch (e) {
      return e.message;
    }
  };
  assert.match(error(path.join(h.home, "hub.sqlite")), /permitted workspaces/);
  assert.equal(error(path.join(h.home, "hub.sqlite")), error(path.join(h.home, "missing.file")));
});

test("a removed API key cannot wedge a pinned session's local cleanup", async (t) => {
  const h = await setup(t);
  const a = h.add({
    id: "expired",
    provider: "claude",
    mode: "key",
    keyRef: "HUB_KEY_MISSING_TEST",
    enabled: false,
  });
  pin(h, "claude", "old", a.id);
  await dispatch(h, "llm_tmux_kill", { provider: "claude", sessionName: "old" }, {}, () => {
    assert.equal(current().env.ANTHROPIC_API_KEY, undefined);
    assert.equal(current().account.id, a.id);
    return { killed: true };
  });
  assert.equal(pinned(h, "claude", "old"), undefined);
});
test("non-generating HTTP work receives the service shutdown signal", async (t) => {
  const h = await setup(t);
  const waiting = dispatch(
    h,
    "hub_accounts",
    {},
    {},
    (_, extra) =>
      new Promise((resolve) => {
        extra.signal.addEventListener("abort", () => resolve({ cancelled: true }), { once: true });
      }),
    true,
  );
  h.stopping.abort();
  assert.deepEqual(await waiting, { cancelled: true });
});

test("a second controller sees a long HTTP request that has no media journal", async (t) => {
  const h = await setup(t);
  const second = new Hub(h.home);
  const a = h.add({ id: "stub", provider: "muse" });
  pin(h, a.provider, "check", a.id);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  try {
    const work = dispatch(
      h,
      "llm_tmux_wait",
      { provider: a.provider, sessionName: "check" },
      {},
      () => pending,
      true,
    );
    assert.ok(second.snapshot().running > 0);
    release({ ok: true });
    await work;
    assert.equal(second.snapshot().running, 0);
  } finally {
    release({ ok: true });
    second.close();
  }
});
