import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import path from "node:path";
import fs from "node:fs/promises";
import { IS_WINDOWS, tempDir } from "./helpers.js";
import { withAccount } from "../src/hub/context.js";
import { openSound } from "../src/hub/sound-rpc.js";

const generate = "sound.generate_audio";
const lookup = "sound.get_audio_result";
const extend = "sound.extend_audio";
const list = "sound.list_voices";
const get = "sound.get_voice";
const create = "sound.create_voice";
const speech = [extend, list, get, create, lookup];
const args = { caption: { description: "confidential cue" }, seconds: 3, seed: 0, sections: [] };
const task_id = "ag_" + "1".repeat(32);

// Exercise the actual newline-framed protocol without starting a CLI or using a login.
function fakeServer(mode, cwd, calls) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const send = (obj) => child.stdout.write(JSON.stringify(obj) + "\n");
  let initialized = false;
  const tool = (name, props = []) => ({
    name,
    _meta: { connector_id: "connector_openai_audiogen" },
    inputSchema: { properties: Object.fromEntries(props.map((key) => [key, {}])) },
  });
  createInterface({ input: child.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    const ok = (result) => send({ id, result });
    if (method === "initialize") {
      assert.equal(params.capabilities.experimentalApi, true);
      send({ method: "notification", params: { value: "private server notice" } });
      return ok({});
    }
    if (method === "initialized") {
      assert.equal(id, undefined);
      initialized = true;
      return;
    }
    assert.ok(initialized);
    if (method === "account/read")
      return ok({
        account: { type: mode === "key" ? "apiKey" : "chatgpt", email: "private@example.invalid" },
        userId: mode === "other-user" ? "user2" : "user1",
        workspaceRouting: { chatgptAccountId: mode === "other-workspace" ? "workspace2" : "workspace1" },
      });
    if (method === "plugin/installed") {
      const plugin = {
        id: mode === "lookalike" ? "audiogen@unknown" : "audiogen@openai-curated-remote",
        installed: true,
        enabled: mode !== "disabled",
        availability: "AVAILABLE",
      };
      return ok({ marketplaces: [{ plugins: [plugin] }] });
    }
    if (method === "thread/start") {
      assert.deepEqual(params, { ephemeral: true, cwd, sandbox: "read-only", approvalPolicy: "never" });
      return ok({ thread: { id: "ephemeral" } });
    }
    if (method === "mcpServerStatus/list") {
      assert.equal(params.detail, "toolsAndAuthOnly");
      const tools = {
        [generate]: tool(generate),
        [lookup]: tool(lookup),
        [extend]: tool(extend, ["voice_id", "caption", "seconds", "transcript", "source_state"]),
        [list]: tool(list, ["source", "after", "limit"]),
        [get]: tool(get, ["voice_id", "include_preview"]),
        [create]: tool(create, ["description", "script_hint"]),
      };
      if (!params.cursor) return ok({ data: [{ name: "other", tools }], nextCursor: "next" });
      assert.equal(params.cursor, "next");
      if (mode === "missing") delete tools[lookup];
      if (mode === "wrong") tools[generate]._meta.connector_id = "other";
      if (mode === "no-create") delete tools[create];
      if (mode === "bad-get") tools[get]._meta.connector_id = "another_connector";
      if (mode === "no-voice") delete tools[extend].inputSchema.properties.voice_id;
      if (mode === "no-preview") delete tools[get].inputSchema.properties.include_preview;
      return ok({ data: [{ name: "codex_apps", tools }] });
    }
    assert.equal(method, "mcpServer/tool/call");
    assert.equal(params.threadId, "ephemeral");
    assert.equal(params.server, "codex_apps");
    calls.push(params.tool);
    if (mode === "broken") return send({ id, error: { message: "https://private.invalid/?signed=secret" } });
    if (mode === "approval") return send({ id, method: "requestApproval", params: {} });
    if (mode === "disconnect") return child.emit("close");
    if (mode === "hang") return;
    return ok({ content: [], structuredContent: params.arguments, isError: false });
  });
  return child;
}

async function fixture(t) {
  const cwd = await tempDir(t, "hub-sound-rpc-");
  const exe = path.join(cwd, IS_WINDOWS ? "codex.exe" : "codex");
  await fs.writeFile(exe, "", { mode: 0o755 });
  process.env.LLM_ROUTER_MCP_PATH_PREFIX = cwd;
  let scenario;
  const calls = [];
  const mocked = t.mock.method(childProcess, "spawn", (command, argv, options) => {
    assert.equal(command, IS_WINDOWS ? exe : "codex");
    assert.deepEqual(argv, ["app-server", "--listen", "stdio://"]);
    assert.equal(options.env.CODEX_API_KEY, undefined);
    assert.equal(options.env.CODEX_HOME, path.join(cwd, "profile", ".codex"));
    assert.equal(options.stdio[2], "ignore");
    return fakeServer(scenario, cwd, calls);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
    delete process.env.LLM_ROUTER_MCP_PATH_PREFIX;
  });
  const open = async (mode, signal, requiredTools) => {
    scenario = mode;
    const session = await withAccount(
      { profiles: cwd },
      { provider: "codex", mode: "profile", id: "profile" },
      () => openSound({ cwd, signal, requiredTools }),
    );
    t.after(() => session.close());
    return session;
  };
  return { open, calls };
}

test("Sound confines the ephemeral Codex connection to generation and lookup", async (t) => {
  const { open, calls } = await fixture(t);
  const session = await open("ready");
  for (const [name, input] of [
    ["sound.extend_audio", args],
    ["account/read", {}],
    [generate, { ...args, voice_id: "other" }],
    [generate, { ...args, retry_task_id: "wrong" }],
    [lookup, { task_id, source_state: "file" }],
    [lookup, { task_id: "bad" }],
    [generate, { toJSON: () => ({ ...args, transcript: [] }) }],
  ])
    await assert.rejects(session.call(name, input), /Invalid Sound/);
  for (const [name, input] of [
    [generate, args],
    [lookup, { task_id }],
    [generate, { ...args, retry_task_id: task_id }],
  ]) {
    assert.deepEqual(await session.call(name, input), {
      content: [],
      structuredContent: input,
      isError: false,
    });
  }
  await Promise.all([session.close(), session.close()]);
  await assert.rejects(session.call(generate, args), /unavailable/);
  assert.deepEqual(calls, [generate, lookup, generate]);
});

test("Sound binds recovery to the ChatGPT user and workspace", async (t) => {
  const { open } = await fixture(t);
  const identities = [];
  for (const scenario of ["ready", "ready", "other-user", "other-workspace"]) {
    const session = await open(scenario);
    assert.match(session.identity, /^[a-f0-9]{64}$/);
    identities.push(session.identity);
    await session.close();
  }
  assert.equal(identities[0], identities[1]);
  assert.equal(new Set(identities).size, 3);
});

test("Sound verifies exactly the requested voice capabilities before any RPC", async (t) => {
  const { open, calls } = await fixture(t);
  for (const mode of ["no-create", "bad-get", "no-voice", "no-preview"]) {
    const standard = await open(mode);
    await standard.close();
    await assert.rejects(open(mode, undefined, speech), /Official Sound tools/);
  }
  for (const invalid of [[], ["account/read"], ["sound.other"], list])
    await assert.rejects(open("ready", undefined, invalid), /Invalid Sound capabilities/);
  const allow = [list];
  const catalog = await open("missing", undefined, allow);
  allow.push(create);
  await assert.rejects(catalog.call(create, { description: "test", script_hint: "test" }), /Invalid Sound/);
  await catalog.call(list, { source: "voicecaster" });
  assert.deepEqual(calls, [list]);
});

test("Sound permits catalog, private voice and speech inputs but never direct file continuation", async (t) => {
  const { open, calls } = await fixture(t);
  const session = await open("ready", undefined, speech);
  const voice_id = "voice_example";
  const script = { ...args, voice_id, transcript: [{ start: 0, end: 2, text: "Welcome." }] };
  for (const [name, input] of [
    [list, { source: "voicecaster", limit: 15 }],
    [list, { source: "secret" }],
    [get, { voice_id, include_preview: "true" }],
    [create, { description: "test" }],
    [create, { description: "test", script_hint: "test", arbitrary: true }],
    [extend, { ...args, voice_id }],
    [extend, { ...script, source_state: "private.dat" }],
    [extend, { ...script, voice_id: undefined, source_state: "private.dat" }],
    [extend, { ...script, retry_task_id: "bad" }],
    [generate, args],
  ])
    await assert.rejects(session.call(name, input), /Invalid Sound/);
  assert.deepEqual(calls, []);
  for (const [name, input] of [
    [list, { source: "voicecaster" }],
    [list, {}],
    [list, { source: "personal", after: "next", limit: 10 }],
    [get, { voice_id, include_preview: true }],
    [create, { description: "fictional", script_hint: "example" }],
    [extend, script],
    [extend, { ...script, retry_task_id: task_id }],
    [lookup, { task_id }],
  ])
    assert.deepEqual((await session.call(name, input)).structuredContent, input);
  assert.deepEqual(calls, [list, list, list, get, create, extend, extend, lookup]);
});

test("Sound fails closed when the login, official plugin or connector is missing", async (t) => {
  const { open, calls } = await fixture(t);
  await assert.rejects(openSound({ cwd: process.cwd() }), /Codex login profile/);
  await assert.rejects(open("key"), /ChatGPT login/);
  for (const mode of ["lookalike", "disabled"]) await assert.rejects(open(mode), /official Sound plugin/);
  for (const mode of ["missing", "wrong"]) await assert.rejects(open(mode), /Official Sound tools/);
  assert.deepEqual(calls, []);
});

test("Sound sanitizes failures, declines server requests, and never replays on disconnect or abort", async (t) => {
  const { open, calls } = await fixture(t);
  for (const mode of ["broken", "approval", "disconnect", "hang"]) {
    const ac = new AbortController();
    const session = await open(mode, ac.signal);
    const request = session.call(generate, args);
    if (mode === "hang") {
      await assert.rejects(session.call(generate, args), /unavailable/);
      ac.abort(Error("private cancellation details"));
    }
    await assert.rejects(request, (e) => {
      assert.match(e.message, /RPC failed|requires interaction|connection closed|cancelled/);
      assert.doesNotMatch(String(e.stack), /private|confidential|signed=|secret/);
      return true;
    });
    await session.close();
  }
  assert.deepEqual(calls, [generate, generate, generate, generate]);
});
