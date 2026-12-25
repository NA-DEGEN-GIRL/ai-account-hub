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
import { invoke } from "../src/hub/invoke.js";
import { Hub } from "../src/hub/store.js";
import { openSound } from "../src/hub/sound-rpc.js";

const generate = "sound.generate_audio";
const lookup = "sound.get_audio_result";
const extend = "sound.extend_audio";
const list = "sound.list_voices";
const get = "sound.get_voice";
const create = "sound.create_voice";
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
      return ok({ data: [{ name: "codex_apps", tools }] });
    }
    assert.equal(method, "mcpServer/tool/call");
    assert.equal(params.threadId, "ephemeral");
    assert.equal(params.server, "codex_apps");
    calls.push(params.tool);
    if (typeof mode === "function") return mode(ok);
    if (mode === "broken") return send({ id, error: { message: "https://private.invalid/?signed=secret" } });
    if (mode === "approval") return send({ id, method: "requestApproval", params: {} });
    if (mode === "disconnect") return child.emit("close");
    if (mode === "hang") return;
    return ok({ content: [], structuredContent: params.arguments, isError: false });
  });
  return child;
}

async function fixture(t, { hub, scenario } = {}) {
  const cwd = await tempDir(t, "hub-sound-rpc-");
  const exe = path.join(cwd, IS_WINDOWS ? "codex.exe" : "codex");
  await fs.writeFile(exe, "", { mode: 0o755 });
  process.env.LLM_ROUTER_MCP_PATH_PREFIX = cwd;
  const calls = [];
  const mocked = t.mock.method(childProcess, "spawn", (command, argv, options) => {
    assert.equal(command, IS_WINDOWS ? exe : "codex");
    if (hub && argv[0] === "login") {
      assert.deepEqual(argv, ["login", "status"]);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      queueMicrotask(() => {
        child.stdout.end("Logged in using ChatGPT");
        child.emit("close", 0, null);
      });
      return child;
    }
    assert.deepEqual(argv, ["app-server", "--listen", "stdio://"]);
    assert.equal(options.env.CODEX_API_KEY, undefined);
    assert.equal(options.env.CODEX_HOME, path.join(hub?.profiles ?? cwd, "profile", ".codex"));
    assert.equal(options.stdio[2], "ignore");
    return fakeServer(scenario, hub?.exchange ?? cwd, calls);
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

test("one-shot CLI waits past the MCP progress timer until the pending receipt is durable", async (t) => {
  const home = await tempDir(t, "hub-sound-call-");
  const hub = new Hub(home);
  try {
    hub.add({ provider: "codex", id: "profile", mode: "profile" });
    const { calls } = await fixture(t, {
      hub,
      scenario(ok) {
        t.mock.timers.tick(31000);
        setImmediate(() => ok({ structuredContent: { task_id, status: "pending" }, content: [] }));
      },
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const reply = await invoke(hub, "sound_generate", {
      kind: "sfx",
      prompt: "a door closes",
      seconds: 2,
      idempotencyKey: "one-shot",
    });
    assert.deepEqual(calls, [generate]);
    assert.equal(reply.status, "pending");
    assert.equal(hub.activeRequests.size, 0);
    assert.doesNotMatch(JSON.stringify(reply), /ag_1111/);
  } finally {
    hub.close();
  }
  const reopened = new Hub(home);
  try {
    const row = reopened.db.prepare("SELECT state,details FROM job JOIN recovery USING(nonce)").get();
    assert.equal(row.state, "pending");
    assert.equal(JSON.parse(row.details).id, task_id);
  } finally {
    reopened.close();
  }
});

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

test("Sound refuses voice capabilities even when the native plugin advertises them", async (t) => {
  const { open, calls } = await fixture(t);
  for (const invalid of [
    [],
    ["account/read"],
    ["sound.other"],
    list,
    [list],
    [get],
    [create],
    [extend],
    [lookup, extend],
  ])
    await assert.rejects(open("ready", undefined, invalid), /Invalid Sound capabilities/);
  const allow = [lookup];
  const recovery = await open("ready", undefined, allow);
  allow.push(generate);
  for (const tool of [list, get, create, extend, generate])
    await assert.rejects(recovery.call(tool, args), /Invalid Sound/);
  await recovery.call(lookup, { task_id });
  assert.deepEqual(calls, [lookup]);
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
