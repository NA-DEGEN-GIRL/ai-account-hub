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
import { workspaceTools, workspaceRegistry } from "../src/hub/workspace-tools.js";
import { performJob } from "../src/hub/jobs.js";
import { NotSubmitted } from "../src/hub/accounts.js";
import { commandDenied } from "../src/hub/workspace-run.js";
import { checkProject } from "../src/hub/paths.js";
import { hubSkills, readSkillFile } from "../src/hub/skills.js";
import { IS_WINDOWS, npmShim } from "./helpers.js";

async function setup(t, nested = false, host = false, local = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-agent-"));
  if (host) {
    const initial = new Hub(path.join(dir, "store"));
    initial.setWorkspaceExecution("host");
    initial.close();
  }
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
    server = createServer(hub, nested ? { workspace: { cwd, audit, local } } : {});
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

for (const local of [false, true]) {
  test(`project skill documents are read-only and isolated from profile data (${local ? "local" : "CLI"})`, async (t) => {
    const { cwd, call, audit } = await setup(t, true, true, local);
    const read = (file) => call("workspace_read", { path: file });
    const skill = "nested/.agents/skills/props";
    const main = skill + "/SKILL.md";
    const reference = skill + "/references/three/guide.md";
    const put = async (file, text) => {
      await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
      await fs.writeFile(path.join(cwd, file), text);
    };
    await put(main, "project guidance");
    await put(reference, "first\nsecond\n");
    await put(skill + "/references/three/private.json", "private");
    await put(skill + "/hooks/setup.md", "hook");
    await put(skill + "/scripts/run.js", "executable");
    assert.equal((await read(main)).text, "project guidance");
    assert.equal((await read(path.join(cwd, reference))).text, "first\nsecond\n");
    assert.equal((await call("workspace_read", { path: reference, find: "second" })).matchLine, 2);
    const contents = await call("workspace_list", { path: skill });
    assert.deepEqual(contents.entries.map((e) => path.basename(e.path)).sort(), ["SKILL.md", "references"]);
    const refs = await call("workspace_list", { path: skill + "/references/three" });
    assert.deepEqual(refs.entries.map((e) => path.basename(e.path)), ["guide.md"]);
    for (const root of [".claude", ".codex", ".gemini", ".grok", ".muse"]) {
      const doc = root + "/skills/props/SKILL.md";
      await put(doc, "named guide");
      assert.equal((await read(doc)).text, "named guide");
    }
    for (const p of ["nested/.agents", "nested/.agents/skills", skill + "/hooks"])
      assert.ok((await call("workspace_list", { path: p })).isError);
    for (const file of [
      ".private/" + main, ".agents/skills/.ssh/SKILL.md", ".env/skills/props/SKILL.md",
      ".agents/skills/props/references/.private/secret.md", ".agents/skills/props/references/.env.md",
      ".agents/settings.json", ".agents/skills/props/config.md", skill + "/hooks/setup.md",
      skill + "/scripts/run.js", skill + "/references/three/private.json", main + ":hidden",
    ]) {
      if (!file.includes(":")) await put(file, "must not appear");
      const resp = await read(file);
      assert.ok(resp.isError, file);
      assert.doesNotMatch(JSON.stringify(resp), /must not appear/);
    }
    for (const f of [main, reference]) {
      assert.ok((await call("workspace_write", { path: f, text: "replacement" })).isError);
      const arg = { audioFiles: [{ path: path.join(cwd, f) }] };
      assert.match((await call("audio_understand", arg)).error, /Protected project path/);
    }
    assert.equal(await fs.readFile(path.join(cwd, main), "utf8"), "project guidance");
    await fs.link(path.join(cwd, "source.txt"), path.join(cwd, skill, "references/hard.md"));
    assert.ok((await read(skill + "/references/hard.md")).isError);
    await fs.symlink(path.join(cwd, skill), path.join(cwd, "nested/.agents/skills/redirect"), IS_WINDOWS ? "junction" : "dir");
    assert.ok((await read("nested/.agents/skills/redirect/SKILL.md")).isError);
    assert.doesNotMatch(await fs.readFile(audit, "utf8"), /project guidance|SKILL\.md|three\/guide/);
  });
}

test("only a denied project read with confirmed work can return partial results", () => {
  const write = { tool: "workspace_write", status: "completed" };
  const command = { tool: "workspace_run", status: "completed", exitCode: 0 };
  for (const tool of ["workspace_read", "workspace_list"]) {
    const denial = { tool, status: "denied" };
    for (const work of [write, command]) {
      const run = { code: 0, finishedResponse: true, toolCalls: [denial, work] };
      const result = workspaceOutcome(run);
      assert.equal(result.status, "partial");
      assert.equal(result.ok, false);
      assert.equal(result.retryable, false);
      assert.deepEqual(result.deniedTools, [tool]);
      assert.equal(workspaceOutcome(result).status, "partial");
      for (const patch of [{ sessionLost: true }, { finishedResponse: false }, { toolCalls: [denial] }])
        assert.equal(workspaceOutcome({ ...run, ...patch }).status, "blocked");
      for (const other of ["workspace_write", "workspace_run", "sound_generate"]) {
        const mixed = workspaceOutcome({ ...run, permissionDenials: { count: 1, tools: [tool] },
          toolCalls: [...run.toolCalls, { tool: other, status: "denied" }] });
        assert.equal(mixed.status, "blocked");
        assert.deepEqual(mixed.deniedTools, [tool, other]);
      }
    }
  }
});

test("use the canonical Hub home for project tools while still rejecting redirected subfolders", async (t) => {
  const { hub, cwd } = await setup(t);
  const home = path.join(path.dirname(hub.home), "STORE~1");
  const alias = { home, canonicalHome: hub.canonicalHome, exchange: path.join(home, "exchange") };
  const project = path.join(alias.exchange, path.basename(cwd));
  assert.equal(checkProject(alias, project), await fs.realpath(cwd));
  assert.throws(() => checkProject(alias, alias.exchange));
  assert.throws(() => checkProject(alias, hub.canonicalHome));
  assert.throws(() => checkProject(hub, path.join(hub.canonicalHome, "state")), /specific permitted/);
  await fs.symlink(hub.exchange, path.join(cwd, "redirect"), IS_WINDOWS ? "junction" : "dir");
  assert.throws(() => checkProject(alias, path.join(project, "redirect")));
});

test("permission resolution honors explicit restrictions and normalizes managed aliases", async (t) => {
  const { hub } = await setup(t);
  assert.equal(resolvePermissions("codex", "scoped"), "scoped");
  assert.throws(() => resolvePermissions("codex", "workspace"), /managed Hub/);
  withHub(hub, () => {
    for (const id of ["agy", "openai", "local"]) {
      assert.equal(resolvePermissions(id), "scoped");
      assert.equal(resolvePermissions(id, "workspace"), "workspace");
      assert.throws(() => resolvePermissions(id, "full"));
    }
  });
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

test("tmux never silently drops local media restrictions or attachments", async (t) => {
  const { call, cwd } = await setup(t);
  for (const tool of ["llm_tmux_start", "llm_tmux_send", "llm_tmux_ask"]) {
    for (const [key, value] of [["hubMedia", false], ["hub_media", false], ["images", ["ref.png"]]]) {
      const result = await call(tool, {
        provider: "codex",
        permissions: "workspace",
        cwd,
        markdown: "No submission",
        [key]: value,
      });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result), new RegExp(key));
    }
  }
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
  assert.equal(local.workspaceMediaRequiresHubMedia, false);
  assert.equal(local.workspaceMediaDefault, true);
  assert.equal(local.videoInput, undefined);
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

test("workspace_list pages through regular project files, skips secrets and never follows links", async (t) => {
  const { call, cwd, hub, audit } = await setup(t, true);
  const nested = path.join(cwd, "media folder");
  await fs.mkdir(nested);
  await fs.writeFile(path.join(nested, "assets.bin"), Buffer.from([0, 1, 254, 255]));
  await fs.writeFile(path.join(cwd, ".env.local"), "never reveal");
  await fs.mkdir(path.join(cwd, ".private"));
  const other = path.join(hub.exchange, "outside.mp4");
  await fs.writeFile(other, "outside");
  await fs.link(other, path.join(cwd, "hardlink.mp4"));
  await fs.symlink(hub.exchange, path.join(cwd, "escape"), IS_WINDOWS ? "junction" : "dir");
  for (let i = 0; i < 82; i++) await fs.writeFile(path.join(cwd, "file " + i + ".txt"), "hello");
  const all = [];
  let offset = 0,
    pages = 0;
  do {
    const page = await call("workspace_list", { offset });
    assert.equal(page.isError, false);
    assert.ok(!page.nextOffset || page.nextOffset > offset);
    all.push(...page.entries);
    pages++;
    offset = page.nextOffset;
  } while (offset);
  assert.ok(pages > 1);
  assert.equal(all.length, 84);
  assert.equal(new Set(all.map((x) => x.path)).size, 84);
  assert.ok(all.some((x) => x.kind === "directory" && x.path === "media folder"));
  assert.doesNotMatch(JSON.stringify(all), /private|\.env|escape|hardlink/);
  for (const dir of ["..", "escape", ".private", hub.exchange, "source.txt"])
    assert.equal((await call("workspace_list", { path: dir })).isError, true);
  assert.match((await call("workspace_list", { path: "missing" })).error, /No such project directory/);
  assert.match((await call("workspace_read", { path: "media folder" })).error, /Expected a file/);
  const file = path.join("media folder", "assets.bin");
  assert.deepEqual((await call("workspace_list", { path: "media folder" })).entries, [
    { kind: "file", path: file, bytes: 4 },
  ]);
  const binary = await call("workspace_read", { path: file });
  assert.equal(binary.binary, true);
  assert.equal(binary.text, undefined);
  for (const videoPath of [other, path.join(cwd, "hardlink.mp4"), path.join(cwd, "escape", "outside.mp4")]) {
    const result = await call("video_understand", { videoPath });
    assert.equal(result.isError, true);
    assert.match(result.error, /outside the permitted workspace/);
  }
  assert.doesNotMatch(await fs.readFile(audit, "utf8"), /assets\.bin|file 31|outside\.mp4/);
});

test("local paging covers 512 KiB with exact Unicode boundaries and detects mid-read edits", async (t) => {
  const { call, cwd } = await setup(t, true, false, true);
  const source = "A".repeat(65535) + "😀" + "Z".repeat(524288 - 65539);
  const file = path.join(cwd, "long.txt");
  await fs.writeFile(file, source);
  const args = { path: "long.txt", maxChars: 65536 };
  let offset = 0, read = "", revision, pages = 0;
  do {
    const page = await call("workspace_read", { ...args, revision, offset });
    assert.ok(page.text.isWellFormed());
    assert.equal(page.totalChars, source.length);
    assert.ok(!page.nextOffset || page.nextOffset > offset);
    read += page.text;
    revision = page.revision;
    offset = page.nextOffset;
    pages++;
  } while (offset);
  assert.equal(pages, 8);
  assert.equal(read, source);
  assert.match((await call("workspace_read", { ...args, offset: 65536 })).error, /splits/);
  assert.ok((await call("workspace_read", { ...args, maxChars: 1 })).isError);
  assert.equal((await call("workspace_read", { ...args, maxChars: 65537 })).text.length, 65537);
  await fs.writeFile(file, "B" + source.slice(1));
  assert.match((await call("workspace_read", { ...args, offset: 65535, revision })).error, /changed/);
});

test("workspace media records its reserved job before provider work, without storing the key", async (t) => {
  const { hub, cwd, audit } = await setup(t);
  const handlers = new Map();
  const register = workspaceRegistry({ registerTool: (name, _spec, handler) => handlers.set(name, handler) }, hub, { cwd, audit });
  const events = async () => (await fs.readFile(audit, "utf8")).trim().split("\n").map(JSON.parse);
  let during, reserved;
  register("image_generate", {}, () => withAccount(hub, hub.get("fixture"), async () => {
    const job = await performJob("image", "private-key-123", "fixture", 60000, async (nonce) => {
      reserved = nonce;
      during = mergeReceipts(await events());
      return { path: "private-output" };
    });
    return { content: [{ type: "text", text: JSON.stringify(job) }] };
  }));
  await handlers.get("image_generate")({}, {});
  assert.ok(reserved);
  assert.deepEqual(during, [{ tool: "image_generate", status: "started", nonce: reserved }]);
  assert.deepEqual(mergeReceipts(await events()), [{ tool: "image_generate", status: "completed", nonce: reserved }]);
  assert.doesNotMatch(await fs.readFile(audit, "utf8"), /private-key|private-output/);
});

test("a journal-confirmed rejection resolves only on retry of the same media operation", async (t) => {
  const { hub, cwd, audit } = await setup(t);
  const handlers = new Map();
  const register = workspaceRegistry({ registerTool: (name, _spec, handler) => handlers.set(name, handler) }, hub, { cwd, audit });
  let reject = true;
  register("image_generate", {}, ({ idempotencyKey }) => withAccount(hub, hub.get("fixture"), async () => {
    const job = await performJob("image", idempotencyKey, "same", 60000, async () => {
      if (reject) throw new NotSubmitted("not accepted");
      return { path: "private-output" };
    });
    return { content: [{ type: "text", text: JSON.stringify(job) }] };
  }));
  const generate = (idempotencyKey) => handlers.get("image_generate")({ idempotencyKey }, {});
  const calls = async () => mergeReceipts((await fs.readFile(audit, "utf8")).trim().split("\n").map(JSON.parse));
  await generate("private-first");
  reject = false;
  await generate("private-second");
  const failed = await calls();
  assert.equal(failed[0].notSubmitted, true);
  assert.ok(failed[0].nonce);
  assert.equal(unresolvedCalls(failed), true);
  await generate("private-first");
  const fixed = await calls();
  assert.notEqual(fixed[0].nonce, fixed[2].nonce);
  assert.equal(unresolvedCalls(fixed), false);
  assert.equal(unresolvedCalls([{ ...fixed[0], notSubmitted: false }, fixed[2]]), true);
  assert.doesNotMatch(await fs.readFile(audit, "utf8"), /private-/);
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

test("the owner selects host execution once, with one command policy for new project agents", async (t) => {
  const { hub, cwd, client, audit, call } = await setup(t, true, true);
  const other = new Hub(path.join(path.dirname(hub.home), "other"));
  try {
    assert.equal(other.workspaceExecution, "sandbox");
    assert.throws(() => other.setWorkspaceExecution("unknown"));
  } finally {
    other.close();
  }
  assert.equal(hub.workspaceExecution, "host");
  const { tools } = await client.listTools();
  assert.match(tools.find((x) => x.name === "workspace_run").description, /directly on the Hub host/);
  assert.ok(!tools.some((x) => x.name.startsWith("llm_")));
  process.env.HUB_KEY_COMMAND_TEST = "must-never-be-forwarded";
  t.after(() => { delete process.env.HUB_KEY_COMMAND_TEST; });
  const argv = [process.execPath, "-e", `
    const fs = require("node:fs");
    const server = require("node:http").createServer((_, res) => res.end("listening"));
    if (process.env.HUB_KEY_COMMAND_TEST) throw Error("inherited credential");
    server.listen(0, "127.0.0.1", async () => {
      const r = await fetch("http://127.0.0.1:" + server.address().port);
      fs.writeFileSync("proof.txt", await r.text());
      server.close();
    });
  `];
  const result = await call("workspace_run", { argv });
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.execution, "host");
  assert.equal(await fs.readFile(path.join(cwd, "proof.txt"), "utf8"), "listening");
  const log = await fs.readFile(audit, "utf8");
  assert.match(log, /"execution":"host"/);
  assert.doesNotMatch(log, /proof.txt|127\.0\.0\.1|HUB_KEY/);
  assert.equal((await call("workspace_run", { argv, execution: "sandbox" })).isError, true);
  const bad = ["node", "-e", "process.exitCode=1"];
  await call("workspace_run", { argv: bad });
  await call("workspace_run", { argv: ["node", "--version"] });
  await call("workspace_run", { argv: bad });
  const lines = (await fs.readFile(audit, "utf8")).trim().split("\n").map(JSON.parse);
  const runs = mergeReceipts(lines);
  assert.equal(runs.at(-3).targetId, runs.at(-1).targetId);
  assert.notEqual(runs.at(-2).targetId, runs.at(-1).targetId);
  assert.equal(unresolvedCalls(runs.slice(-3, -1)), true);
  hub.setWorkspaceExecution("sandbox");
  const stopped = await call("workspace_run", { argv: ["node", "--version"] });
  assert.equal(stopped.isError, true);
  assert.match(stopped.error, /Restart Hub/);
});

test("workspace access cannot be enabled by an MCP caller", async (t) => {
  const { hub, call } = await setup(t);
  assert.equal((await call("llm_list_providers", {})).workspaceExecution, "sandbox");
  for (const name of ["llm_headless_ask", "llm_chat"]) {
    const bad = await call(name, { provider: "claude", markdown: "task", workspaceExecution: "host" });
    assert.equal(bad.isError, true);
  }
  assert.equal(hub.readWorkspaceExecution(), "sandbox");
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
      const scratch = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "test-"));
      fs.rmdirSync(scratch);
      assert.equal(fs.readdirSync(".").some(name => name.startsWith(".hub-tmp-")), false);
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
    assert.equal((await fs.readdir(cwd)).some((file) => file.startsWith(".hub-tmp-")), false);
    assert.equal(await fs.readFile(path.join(cwd, "result.txt"), "utf8"), "private file body");
    assert.equal(await fs.readFile(outside, "utf8"), "sentinel");
    assert.equal(await fs.readFile(path.join(cwd, "nested", ".env"), "utf8"), "protected");
    if (process.platform === "linux") {
      const original = (await fs.stat(cwd)).mode & 0o777;
      try {
        await fs.chmod(cwd, 0o500);
        const read = await call("workspace_run", {
          argv: ["node", "-e", "require('node:fs').readFileSync('source.txt')"],
        });
        assert.equal(read.exitCode, 0, JSON.stringify(read));
      } finally {
        await fs.chmod(cwd, original);
      }
    }
  },
);

test("command output must contain a diagnostic, not just a quoted permission or errno", () => {
  const check = (stdout, exitCode = 1) => commandDenied({ stdout, stderr: "", exitCode });
  assert.equal(check("not ok 1 - maps EACCES to 403"), false);
  assert.equal(check("test failed: permission denied is translated"), false);
  assert.equal(check("Error: EPERM: operation not permitted, open 'foo'"), true);
  assert.equal(check("Error: EACCES: permission denied, open 'foo'"), true);
  assert.equal(check("cat: file: Permission denied"), true);
  assert.equal(check("open /forbidden: permission denied"), true);
  assert.equal(check("[Error: EACCES: permission denied, open 'file'] {"), true);
  assert.equal(check("Error: listen EPERM: operation not permitted 127.0.0.1"), true);
  assert.equal(check("npm error code EPERM"), true);
  assert.equal(check("npm ERR! code EACCES"), true);
  assert.equal(check("Read-only file system (os error 30)"), true);
  assert.equal(check("error: opening file: Permission denied (os error 13)"), true);
  assert.equal(check("java.io.FileNotFoundException: /forbidden (Permission denied)"), true);
  assert.equal(check("not ok 1 - handles open /file: permission denied"), false);
  assert.equal(check("cat: file: Permission denied", 0), false);
});

test("workspace_write enforces its UTF-8 write limit before opening the destination", async (t) => {
  const { call, cwd } = await setup(t, true);
  for (const file of ["source.txt", "absent.txt"]) {
    const result = await call("workspace_write", { path: file, text: "한".repeat(200000) });
    assert.equal(result.isError, true);
    assert.match(result.error, /512 KiB/);
  }
  assert.equal(await fs.readFile(path.join(cwd, "source.txt"), "utf8"), "private file body");
  await assert.rejects(fs.stat(path.join(cwd, "absent.txt")), { code: "ENOENT" });
});

test("only a verified retry can supersede a failed write or a submitted job", async (t) => {
  const { call, audit } = await setup(t, true);
  await call("workspace_write", { path: "absent/file.txt", text: "one" });
  await call("workspace_write", { path: "output.txt", text: "two" });
  const log = await fs.readFile(audit, "utf8");
  assert.doesNotMatch(log, /absent|output\.txt/);
  const calls = mergeReceipts(log.trim().split("\n").map(JSON.parse));
  const run = { code: 0, finishedResponse: true, toolCalls: calls };
  assert.equal(workspaceOutcome(run).status, "partial");
  assert.equal(unresolvedCalls(calls.map(({ targetId, ...call }) => call)), true);
  const retry = { ...calls[0], status: "completed" };
  assert.equal(workspaceOutcome({ ...run, toolCalls: [...calls, retry] }).success, true);
  const launched = { tool: "image_generate", status: "pending", nonce: "demo-123" };
  const other = { tool: "video_status", status: "completed", nonce: "demo-123" };
  assert.equal(unresolvedCalls([launched, other]), true);
  assert.equal(unresolvedCalls([launched, { ...other, tool: "image_status" }]), false);
});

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
      { tool: "workspace_run", targetId: "same", status: "failed" },
      { tool: "workspace_run", targetId: "same", status: "completed" },
    ]),
    false,
  );
});

test("different command exits retain partial results only on a finished, verified turn", () => {
  const good = { tool: "workspace_run", targetId: "render", status: "completed", exitCode: 0 };
  const bad = { tool: "workspace_run", targetId: "check", status: "failed", exitCode: 1 };
  const run = { code: 0, finishedResponse: true, toolCalls: [bad, good] };
  const result = workspaceOutcome(run);
  assert.equal(result.status, "partial");
  assert.equal(result.code, "WORKSPACE_PARTIAL");
  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.match(result.error, /exit codes/);
  assert.deepEqual(result.toolSummary.workspace_run, { completed: 1, failed: 1 });
  assert.equal(workspaceOutcome(result).status, "partial");
  assert.equal(workspaceOutcome({ ...run, timedOut: true }).status, "timed_out");
  assert.equal(workspaceOutcome({ ...run, cancelled: true }).status, "cancelled");
  assert.equal(workspaceOutcome({ ...run, finishedResponse: false }).status, "failed");
  assert.equal(workspaceOutcome({ ...run, sessionLost: true }).status, "failed");
  assert.equal(workspaceOutcome({ ...run, toolCalls: [bad, good, { ...bad, status: "denied" }] }).status, "blocked");
  for (const toolCalls of [
    [bad], [bad, { ...good, exitCode: undefined }], [bad, { ...good, targetId: undefined }],
    [bad, good, { ...bad, targetId: "render" }], [bad, good, { ...good, status: "started" }],
    [bad, good, { tool: "image_generate", status: "failed" }],
    [bad, { tool: "workspace_read", status: "completed" }],
  ]) assert.equal(workspaceOutcome({ ...run, toolCalls }).status, "failed");
  const resolved = workspaceOutcome({ ...run, toolCalls: [bad, good, { ...good, targetId: "check" }] });
  assert.equal(resolved.success, true);
});

test("native read denials preserve evidence of completed work without reporting success", () => {
  const run = {
    code: 0,
    finishedResponse: true,
    protocolError: true,
    permissionDenials: { count: 10, tools: ["read_file"], nativeTools: ["read_file"] },
    toolCalls: [
      { tool: "workspace_read", status: "completed" },
      { tool: "video_understand", status: "failed" },
      { tool: "video_understand", status: "completed" },
      { tool: "sound_generate", status: "completed" },
      { tool: "sound_generate", status: "completed" },
    ],
  };
  const result = workspaceOutcome(run);
  assert.equal(result.status, "partial");
  assert.equal(result.success, false);
  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.equal(result.code, "WORKSPACE_PARTIAL");
  assert.equal(result.permissionDenials.count, 10);
  assert.deepEqual(result.deniedTools, ["read_file"]);
  assert.match(result.error, /workspace_list.*workspace_read.*workspace_skill/);
  assert.deepEqual(result.toolSummary.sound_generate, { completed: 2 });
  assert.deepEqual(result.toolSummary.video_understand, { completed: 1, failed: 1 });
  assert.equal(workspaceOutcome({ ...run, finishedResponse: false }).status, "blocked");
  assert.equal(workspaceOutcome({ ...run, toolCalls: run.toolCalls.slice(0, 1) }).status, "blocked");
  assert.equal(workspaceOutcome({ ...run, timedOut: true }).status, "timed_out");
  assert.equal(workspaceOutcome({ ...run, cancelled: true }).status, "cancelled");
  assert.equal(workspaceOutcome({ ...run, timedOut: true }).code, undefined);
  assert.equal(workspaceOutcome({ ...run, cancelled: true }).code, undefined);
  assert.match(workspaceOutcome({ ...run, timedOut: true }).error, /Do not repeat/);
  assert.equal(workspaceOutcome({ ...run, status: "partial", finishedResponse: false }).status, "blocked");
  const denied = { tool: "workspace_read", status: "denied" };
  const mixed = workspaceOutcome({ ...run, toolCalls: [...run.toolCalls, denied] });
  assert.equal(mixed.status, "partial");
  assert.deepEqual(mixed.deniedTools, ["read_file", "workspace_read"]);
  assert.equal(mixed.permissionDenials.count, 11);
  assert.deepEqual(workspaceOutcome(mixed).permissionDenials, mixed.permissionDenials);
  const action = { tool: "workspace_write", status: "denied" };
  assert.equal(workspaceOutcome({ ...run, toolCalls: [...run.toolCalls, denied, action] }).status, "blocked");
  const launch = { tool: "video_generate", status: "pending", nonce: "job-123" };
  const checked = { tool: "video_status", status: "completed", nonce: "job-123" };
  assert.equal(workspaceOutcome({ ...run, toolCalls: [launch, checked] }).status, "partial");
  assert.equal(
    workspaceOutcome({ ...run, toolCalls: [launch, { ...checked, nonce: "other" }] }).status,
    "blocked",
  );
  assert.equal(workspaceOutcome({ code: 0, toolCalls: [denied] }).status, "blocked");
  assert.equal(workspaceOutcome({ code: 0, toolCalls: [launch] }).status, "failed");
  assert.equal(workspaceOutcome({ code: 0, finishedResponse: false }).status, "failed");
  const recovered = workspaceOutcome({ ...result, permissions: "workspace" });
  assert.equal(recovered.status, "partial");
  assert.equal(recovered.ok, false);
  assert.deepEqual(recovered.toolSummary, result.toolSummary);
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
