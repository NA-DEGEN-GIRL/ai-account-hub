import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hub } from "../src/hub/store.js";
import { createServer } from "../src/server.js";
import { withAccount, withHub } from "../src/hub/context.js";
import { resolveLaunch, resolvePermissions, providerConfig } from "../src/providers.js";
import {
  workspaceTurn,
  workspaceEvents,
  workspaceOutcome,
  mergeReceipts,
  unresolvedCalls,
} from "../src/hub/workspace-agent.js";
import { workspaceTools } from "../src/hub/workspace-tools.js";
import { checkProject } from "../src/hub/paths.js";
import { hubSkills, readSkillFile } from "../src/hub/skills.js";
import { IS_WINDOWS, npmShim } from "./helpers.js";

async function setup(t, nested = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-agent-"));
  const hub = new Hub(path.join(dir, "store"));
  const cwd = path.join(hub.exchange, "work space");
  const audit = path.join(dir, "calls.jsonl");
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, "source.txt"), "private file body");
  const script = path.join(dir, "provider.mjs");
  await fs.writeFile(
    script,
    "import " + JSON.stringify(new URL("./fixtures/workspace-cli.mjs", import.meta.url).href) + ";",
  );
  for (const name of ["claude", "muse", "grok"]) {
    if (IS_WINDOWS) await fs.writeFile(path.join(dir, name + ".cmd"), npmShim("provider.mjs"));
    else
      await fs.writeFile(path.join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
        mode: 0o755,
      });
  }
  process.env.LLM_ROUTER_MCP_PATH_PREFIX = dir;
  hub.add({ id: "fixture", provider: "claude" });
  const [l, r] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "workspace-test", version: "1" }),
    server = createServer(hub, nested ? { workspace: { cwd, audit } } : {});
  await server.connect(r);
  await client.connect(l);
  t.after(async () => {
    await client.close();
    await server.close();
    hub.close();
    delete process.env.LLM_ROUTER_MCP_PATH_PREFIX;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  async function call(name, input) {
    const result = await client.callTool({ name, arguments: input });
    const text = result.content[0].text;
    try {
      return { ...JSON.parse(text), isError: !!result.isError };
    } catch {
      return { text, isError: !!result.isError };
    }
  }
  return { hub, cwd, call, client, audit };
}

test("use the canonical Hub home for project tools while still rejecting redirected subfolders", async (t) => {
  const { hub, cwd } = await setup(t);
  const home = path.join(path.dirname(hub.home), "STORE~1");
  const alias = { home, canonicalHome: hub.canonicalHome, exchange: path.join(home, "exchange") };
  const project = path.join(alias.exchange, path.basename(cwd));
  assert.equal(checkProject(alias, project), await fs.realpath(cwd));
  assert.throws(() => checkProject(alias, alias.exchange));
  assert.throws(() => checkProject(alias, hub.canonicalHome));
  await fs.symlink(hub.exchange, path.join(cwd, "redirect"), IS_WINDOWS ? "junction" : "dir");
  assert.throws(() => checkProject(alias, path.join(project, "redirect")));
});

test("only designated agents can explicitly select workspace, with their own absolute project", async (t) => {
  const { call, hub, cwd, client } = await setup(t);
  const tools = (await client.listTools()).tools;
  for (const name of ["llm_tmux_start", "llm_tmux_send", "llm_tmux_ask", "llm_headless_ask"])
    assert.deepEqual(tools.find((t) => t.name === name).inputSchema.properties.permissions.enum, [
      "scoped",
      "workspace",
    ]);
  const chat = tools.find((t) => t.name === "llm_chat").inputSchema.properties;
  assert.deepEqual(chat.permissions.enum, ["scoped", "workspace"]);
  assert.match(chat.permissions.description, /Local only/);
  for (const provider of ["codex", "claude", "antigravity", "grok", "muse"])
    withHub(hub, () => {
      assert.equal(resolvePermissions(provider), "scoped");
      assert.equal(resolvePermissions(provider, "scoped"), "scoped");
      assert.equal(resolvePermissions(provider, "workspace"), "workspace");
      assert.throws(() => resolvePermissions(provider, "full"));
      const options = { permissions: "workspace", sessionName: "demo", cwd };
      assert.throws(() => resolveLaunch(provider, { ...options, model: "--unknown" }), /model may contain/);
      assert.throws(() => resolveLaunch(provider, { ...options, effort: "unknown" }), /Unsupported effort/);
    });
  for (const change of [
    { cwd: "" },
    { cwd: "." },
    { cwd: hub.home },
    { cwd: hub.exchange },
    { permissions: "full" },
    { provider: "grok", cwd: "" },
    { provider: "muse", cwd: "." },
    { provider: "local", cwd: "." },
    { inputMode: "file" },
    { outputMode: "pane" },
  ]) {
    const d = await call(change.outputMode ? "llm_tmux_ask" : "llm_headless_ask", {
      provider: "claude",
      cwd,
      permissions: "workspace",
      markdown: "No submission",
      ...change,
    });
    assert.equal(d.isError, true, JSON.stringify(change));
  }
  const d = await call("llm_chat", { provider: "claude", permissions: "workspace", markdown: "no shell" });
  assert.equal(d.isError, true);
  assert.equal((await call("llm_requests", {})).total, 0);
});

test("Muse profile isolation failures give actionable instructions without echoing any config", () => {
  const out = workspaceOutcome({ profileUnsupported: true, toolCalls: [], stderr: "sensitive settings" });
  assert.equal(out.code, "MUSE_PROFILE_UNSUPPORTED");
  assert.equal(out.success, false);
  assert.equal(out.retryable, false);
  assert.match(out.error, /clean Muse account profile/);
  assert.doesNotMatch(JSON.stringify(out), /sensitive/);
});

test("managed Grok and Muse advertise both workspace and restricted chat", async (t) => {
  const { call } = await setup(t);
  const { providers } = await call("llm_list_providers", {});
  for (const [id, alias] of [
    ["grok", "xai"],
    ["muse", "meta"],
  ]) {
    const info = providers.find((entry) => entry.id === id);
    assert.equal(info.permissions, "scoped");
    assert.deepEqual(info.agentPermissions, ["scoped", "workspace"]);
    assert.equal(info.workspaceRequiresCwd, true);
    assert.deepEqual(info.restrictedChat, {
      tool: "llm_chat",
      modes: ["chat", "review", "edit"],
      shell: "denied",
    });
    assert.ok(info.aliases.includes(alias));
  }
  const local = providers.find((entry) => entry.id === "local");
  assert.deepEqual(local.agentPermissions, ["scoped", "workspace"]);
  assert.deepEqual(local.workspaceEntryPoints, ["llm_chat", "llm_headless_ask"]);
  assert.equal(local.workspaceMediaRequiresHubMedia, true);
  assert.equal(local.videoInput.audioIncluded, false);
  assert.equal(local.tmuxAvailable, false);
  assert.throws(() => workspaceEvents("unknown"));
});

test("CLI returning success with permission_denials is blocked and never publishes private inputs", async (t) => {
  const { call, cwd } = await setup(t);
  const provider = "claude";
  const d = await call("llm_headless_ask", { provider, cwd, markdown: "DENIED_TOOL" });
  assert.equal(d.status, "blocked", JSON.stringify(d));
  assert.equal(d.isError, true);
  assert.equal(d.success, false);
  assert.equal(d.retryable, false);
  assert.deepEqual(d.deniedTools, ["Read", "Bash"]);
  assert.equal(d.answer, "assistant partial text");
  const history = await call("llm_requests", { provider });
  assert.match(JSON.stringify(history), /blocked/);
  assert.doesNotMatch(
    JSON.stringify([history, d]) + (await fs.readFile(d.rawResponsePath, "utf8")),
    /never-log-/,
  );
  const bad = await call("llm_headless_ask", { provider, cwd, markdown: "MALFORMED_RECEIPT" });
  assert.equal(bad.ok, false);
  assert.doesNotMatch(
    JSON.stringify(bad) + (await fs.readFile(bad.rawResponsePath, "utf8")),
    /malformed transcript/,
  );
});

test("managed CLI launches real private stdio MCP and returns its call receipts, including denials", async (t) => {
  const { call, cwd } = await setup(t);
  for (const denied of [false, true]) {
    const d = await call("llm_headless_ask", {
      provider: "claude",
      cwd,
      permissions: "workspace",
      markdown: denied ? "DENIED_TOOL" : "Read",
    });
    assert.equal(d.status, denied ? "blocked" : "completed", JSON.stringify(d));
    assert.deepEqual(d.toolCalls, [
      { tool: "hub_accounts", status: "completed" },
      { tool: "workspace_read", status: denied ? "denied" : "completed" },
    ]);
    assert.deepEqual(d.deniedTools, denied ? ["workspace_read"] : []);
    assert.doesNotMatch(JSON.stringify(d), /private file body|unapproved|mcpServers/);
  }
});

test("Grok and Muse resume after a denied receipt with fresh stdio and no stale calls", async (t) => {
  const { hub, cwd } = await setup(t);
  for (const provider of ["grok", "muse"]) {
    const conversation = {};
    await withAccount(hub, { id: provider + "-fixture", provider, mode: "profile" }, async () => {
      for (const denied of [true, false]) {
        const turn = await workspaceTurn({
          home: hub.home,
          provider,
          cwd: checkProject(hub, cwd),
          conversation,
          timeoutMs: 90000,
          prompt: denied ? "DENIED_TOOL" : "Try again with the permitted file",
        });
        const result = workspaceOutcome(turn);
        assert.equal(turn.sessionLost, false, JSON.stringify(result));
        assert.equal(result.success, !denied);
        assert.equal(result.confirmedModel, provider + "-fixture");
        assert.deepEqual(result.deniedTools, denied ? ["workspace_read"] : []);
        assert.deepEqual(turn.toolCalls, [
          { tool: "hub_accounts", status: "completed" },
          { tool: "workspace_read", status: denied ? "denied" : "completed" },
        ]);
        assert.doesNotMatch(JSON.stringify(turn), /private file body|unapproved|mcpServers/);
      }
    });
  }
});

test("nested agent tools exclude llm delegation and refuse path escapes and secrets", async (t) => {
  const { call, client, cwd, audit, hub } = await setup(t, true);
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [...workspaceTools].sort());
  assert.ok(!names.some((name) => name.startsWith("llm_")));
  assert.equal((await call("llm_headless_ask", {})).isError, true);
  for (const { name } of hubSkills) {
    let text = "",
      offset = 0;
    do {
      const result = await call("workspace_skill", { name, offset });
      assert.ok(result.text.length <= 3000 && (!result.nextOffset || result.nextOffset > offset));
      text += result.text;
      offset = result.nextOffset;
    } while (offset);
    assert.equal(text, readSkillFile(name, "SKILL.md").toString());
    if (name === "hub-x-search") {
      assert.ok(!names.includes("llm_x_search"));
      assert.equal((await call("llm_x_search", { query: "from:NASA" })).isError, true);
      assert.match(text, /workspace agent cannot call `llm_\*`/);
      assert.match(text, /parent client perform the lookup/);
    } else {
      assert.match(text, /Only an internal worker/);
    }
    assert.match(text, /working folder or Hub exchange folder/);
  }
  assert.equal((await call("workspace_skill", { name: "hub-imagegen", file: "../SKILL.md" })).isError, true);
  await fs.writeFile(path.join(hub.exchange, "outside.txt"), "protected");
  await fs.link(path.join(hub.exchange, "outside.txt"), path.join(cwd, "link.txt"));
  const link = path.join(cwd, "sub");
  await fs.symlink(hub.exchange, link, IS_WINDOWS ? "junction" : "dir");
  for (const name of [
    "../outside.txt",
    "link.txt",
    "sub/outside.txt",
    ".env",
    ".claude/config.json",
    ".git/config",
    ".muse/settings.json",
    ".grok/config.toml",
    ".mcp.json",
  ]) {
    const reply = await call("workspace_write", { path: name, text: "replacement" });
    assert.equal(reply.isError, true, name);
    assert.match(reply.error, /working folder or the Hub exchange/);
    assert.equal((await call("workspace_read", { path: name })).isError, true);
  }
  assert.equal(await fs.readFile(path.join(hub.exchange, "outside.txt"), "utf8"), "protected");
  assert.equal((await call("workspace_write", { path: "created", text: "new file content" })).isError, false);
  assert.equal((await call("workspace_read", { path: "created" })).text, "new file content");
  const file = path.join(cwd, ".private", "asset.mp4");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, "private file body");
  const audio = await call("audio_understand", { audioFiles: [{ path: file, startSeconds: 1 }] });
  assert.equal(audio.isError, true);
  assert.match(audio.error, /working folder or the Hub exchange/);
  const denied = await call("video_understand", { videoPath: file, idempotencyKey: "private-path-test" });
  assert.equal(denied.isError, true);
  assert.match(denied.error, /working folder or the Hub exchange/);
  const journal = await fs.readFile(audit, "utf8");
  assert.doesNotMatch(journal, /outside.txt|private file|replacement|new file content/);
  assert.match(journal, /denied/);
});

test(
  "local command sandbox allows project work and denies external and protected paths",
  {
    skip: process.env.AI_HUB_TEST_WORKSPACE_SANDBOX !== "1",
  },
  async (t) => {
    const { call, cwd, hub } = await setup(t, true);
    const outside = path.join(hub.exchange, "sibling.txt");
    await fs.writeFile(outside, "sentinel");
    await fs.mkdir(path.join(cwd, "nested"));
    await fs.writeFile(path.join(cwd, "nested", ".env"), "protected");
    const result = await call("workspace_run", {
      argv: [
        "node",
        "-e",
        `
      const fs = require("node:fs");
      const assert = require("node:assert/strict");
      fs.writeFileSync("result.txt", fs.readFileSync("source.txt"));
      assert.throws(() => fs.readFileSync("../sibling.txt"));
      assert.throws(() => fs.appendFileSync("../sibling.txt", "changed"));
      assert.throws(() => fs.readFileSync("nested/.env"));
      assert.throws(() => fs.writeFileSync("nested/.env", "changed"));
      assert.equal(process.env.LLM_ROUTER_MCP_PATH_PREFIX, undefined);
    `,
      ],
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(await fs.readFile(path.join(cwd, "result.txt"), "utf8"), "private file body");
    assert.equal(await fs.readFile(outside, "utf8"), "sentinel");
    assert.equal(await fs.readFile(path.join(cwd, "nested", ".env"), "utf8"), "protected");
  },
);

test("interleaved calls keep an unfinished tool visible after another job completes", () => {
  const start = { id: "a", tool: "image_generate", status: "started" };
  const calls = mergeReceipts([
    start,
    { ...start, id: "b" },
    { ...start, id: "b", status: "pending", nonce: "job-b" },
    { id: "c", tool: "image_status", nonce: "job-b", status: "completed" },
  ]);
  assert.deepEqual(calls[0], { tool: "image_generate", status: "started" });
  assert.equal(calls.length, 3);
  assert.equal(unresolvedCalls(calls), true);
  assert.equal(unresolvedCalls(calls.slice(1)), false);
  assert.equal(
    unresolvedCalls([
      { tool: "workspace_run", status: "failed" },
      { tool: "workspace_run", status: "completed" },
    ]),
    false,
  );
});

test("scoped Codex consumes structured denials and omits raw tool input and output", async (t) => {
  const { hub } = await setup(t);
  const spec = withHub(hub, () =>
    providerConfig("codex").headless({ permissions: "scoped", outputPath: "reply" }),
  );
  assert.ok(spec.args.includes("--json"));
  const send = (item) => spec.onStdoutLine(JSON.stringify({ type: "item.completed", item }));
  send({ id: "0", type: "command_execution", status: "completed", aggregated_output: "permission denied" });
  send({ id: "1", type: "command_execution", status: "failed", aggregated_output: "EPERM private-output" });
  send({
    id: "2",
    type: "mcp_tool_call",
    tool: "example",
    status: "failed",
    arguments: "private-args",
    error: { message: "denied by policy" },
  });
  send({ id: "3", type: "agent_message", text: "partial answer" });
  const result = spec.parseOutput({ code: 0 });
  assert.equal(result.stdout, "partial answer");
  assert.deepEqual(result.permissionDenials, { count: 2, tools: ["command_execution", "example"] });
  assert.doesNotMatch(JSON.stringify(result), /private-|permission denied/);
});

test("only terminal native denial events count and missing worker receipts fail closed", () => {
  const agy = workspaceEvents("antigravity");
  const step = {
    state: "ERROR",
    step_index: 7,
    tool_name: "run_command",
    tool_info: { error: { message: "permission check failed: secret" } },
  };
  agy.line(JSON.stringify({ step_update: step }));
  agy.line(JSON.stringify({ step_update: step }));
  assert.deepEqual(agy.result().denied, ["run_command"]);
  const codex = workspaceEvents("codex");
  codex.line(
    JSON.stringify({
      type: "item.completed",
      item: { id: "1", status: "failed", type: "command_execution", error: { message: "Permission denied" } },
    }),
  );
  assert.deepEqual(codex.result().denied, ["command_execution"]);
  const claude = workspaceEvents("claude");
  claude.line(JSON.stringify({ type: "result", subtype: "success", permission_denials: {} }));
  assert.equal(claude.result().complete, false);
  assert.equal(workspaceOutcome({ code: 0, workspaceUnavailable: true }).ok, false);
});
