import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { current, withAccount } from "../src/hub/context.js";
import { museChatLaunch, museChatEvent } from "../src/hub/workspace-muse.js";

async function fixture(t, fn) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "hub-muse-chat-"));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const run = path.join(base, "run");
  const version = "1.5.5-R11585.1";
  const active = path.join(base, "muse-bin-" + version + ".exe");
  const marker = path.join(base, ".muse-version");
  await fs.mkdir(run);
  const prior = process.env.LLM_ROUTER_MCP_PATH_PREFIX;
  t.after(() => {
    if (prior === undefined) delete process.env.LLM_ROUTER_MCP_PATH_PREFIX;
    else process.env.LLM_ROUTER_MCP_PATH_PREFIX = prior;
  });
  process.env.LLM_ROUTER_MCP_PATH_PREFIX = base;
  await fs.writeFile(path.join(base, "muse.cmd"), "@exit /b 1");
  await fs.writeFile(marker, version + "\n");
  await fs.writeFile(active, "fixture");
  await withAccount(
    { profiles: path.join(base, "profiles") },
    { id: "fixture", provider: "muse", mode: "isolated" },
    async () => {
      const config = path.join(current().env.XDG_CONFIG_HOME, "muse");
      await fs.mkdir(config, { recursive: true });
      const launch = () =>
        museChatLaunch({
          run,
          model: "muse-spark-1.3",
          effort: "high",
          prompt: "private\nprompt",
          // Caller options cannot turn this into a trusted agent.
          server: { command: "no" },
          persistent: true,
          session: randomUUID(),
        });
      await fn({ run, base, config, launch, active, marker });
    },
  );
}

test("Muse chat is ephemeral and untrusted, even under a trusted parent", async (t) => {
  await fixture(t, async ({ run, base, config, active, launch }) => {
    const trust = path.join(config, "trust.json");
    const content = JSON.stringify({
      schema_version: 1,
      projects: { [path.toNamespacedPath(base)]: { decision: "trusted" } },
    });
    await fs.writeFile(trust, content);
    const { args, command, cleanup, env } = await launch();
    assert.equal(command, process.platform === "win32" ? await fs.realpath(active) : "muse");
    const value = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(value("--preset"), "empty");
    assert.equal(value("--approval-mode"), "untrusted");
    assert.equal(value("--approval-judge"), "off");
    assert.equal(value("--model"), "muse-spark-1.3");
    assert.equal(value("--reasoning-effort"), "high");
    for (const flag of [
      "--no-session-log",
      "--disable-shell",
      "--disable-write",
      "--disable-request-user-input",
      "--disable-web-tools",
      "--disable-reminders",
      "--no-foreign-personal-context",
    ])
      assert.ok(args.includes(flag), flag);
    for (const flag of [
      "--trust-workspace",
      "--session-id",
      "--yolo",
      "--disable-sandbox",
      "--disable-approval",
    ])
      assert.ok(!args.includes(flag), flag);
    assert.deepEqual(await fs.readdir(run), [".git"]);
    assert.equal(path.dirname(env.MUSE_AUTH_PATH), config);
    assert.equal(env.TEMP, path.join(env.HOME, "tmp"));
    assert.equal(env.TMPDIR, env.TEMP);
    assert.equal(env.TMP, env.TEMP);
    assert.doesNotMatch(JSON.stringify([args, env]), /private\\nprompt/);
    const prompt = value("--prompt-file");
    assert.equal(await fs.readFile(prompt, "utf8"), "private\nprompt");
    await cleanup();
    await assert.rejects(fs.stat(prompt), { code: "ENOENT" });
    assert.equal(await fs.readFile(trust, "utf8"), content);
  });
});

test("Muse chat rejects custom profiles, exact launcher trust and stale project settings before writing a prompt", async (t) => {
  await fixture(t, async ({ run, base, config, launch }) => {
    const settings = path.join(config, "settings.json");
    const trust = path.join(config, "trust.json");
    const rejects = async () => {
      await assert.rejects(launch(), { code: "MUSE_PROFILE_UNSUPPORTED" });
      assert.deepEqual(await fs.readdir(run), []);
      assert.equal(
        (await fs.readdir(base)).some((file) => file.endsWith(".prompt")),
        false,
      );
    };
    await fs.writeFile(settings, JSON.stringify({ hooks: { start: ["no"] } }));
    await rejects();
    await fs.writeFile(settings, JSON.stringify({ mcpServers: { foreign: { command: "no" } } }));
    await rejects();
    await fs.rm(settings);
    for (const key of [run, path.toNamespacedPath(await fs.realpath(run))]) {
      await fs.writeFile(
        trust,
        JSON.stringify({
          schema_version: 1,
          projects: { [key]: { decision: "trusted" } },
        }),
      );
      await rejects();
    }
    await fs.rm(trust);
    await fs.writeFile(path.join(run, ".mcp.json"), "do not replace");
    await assert.rejects(launch(), /empty launch folder/);
    assert.equal(await fs.readFile(path.join(run, ".mcp.json"), "utf8"), "do not replace");
  });
});

test("Muse refuses linked login directories and hard-linked config files", async (t) => {
  await fixture(t, async ({ base, config, launch }) => {
    const settings = path.join(config, "settings.json");
    await fs.writeFile(settings, "{}");
    await fs.link(settings, path.join(base, "other.json"));
    await assert.rejects(launch(), { code: "MUSE_PROFILE_UNSUPPORTED" });
    await fs.rm(settings);
    for (const folder of [config, path.dirname(config)]) {
      const other = folder + "-other";
      await fs.rename(folder, other);
      await fs.symlink(other, folder, process.platform === "win32" ? "junction" : "dir");
      await assert.rejects(launch(), { code: "MUSE_PROFILE_UNSUPPORTED" });
      await fs.unlink(folder);
      await fs.rename(other, folder);
    }
  });
});

test(
  "Muse chat never falls back to cmd when native release metadata is absent or malformed",
  {
    skip: process.platform !== "win32",
  },
  async (t) => {
    await fixture(t, async ({ marker, launch }) => {
      await fs.writeFile(marker, "../../untrusted");
      await assert.rejects(launch(), /native Muse executable/);
      await fs.rm(marker);
      await assert.rejects(launch(), /native Muse executable/);
    });
  },
);

const id = randomUUID();
const command_id = randomUUID();
const task_id = randomUUID();
const entry = (payload_type, payload, kind = "session") => ({
  stream: { kind, id },
  payload_type,
  payload: { command_id, ...payload },
});
const task = (kind, extra, id = task_id) =>
  entry("task.lifecycle." + kind, {
    task_id: id,
    event: { task_id: id, kind, ...extra },
  });
const configured = entry("run.model.configured", {
  provider_id: "meta",
  model_id: "muse-spark-1.3",
});
const completed = entry("run.terminal.completed", {
  terminal: "completed",
  text: "ok",
});

test("Muse chat allows a single Meta response task and its usage events", () => {
  const state = {};
  const read = (data) => museChatEvent(data, state);
  assert.deepEqual(read(entry("runtime.command.accepted", { command_kind: "turn.submit" })), {});
  assert.deepEqual(read(configured), { confirmedModel: "muse-spark-1.3" });
  for (const event of [
    task("proposed", { task_kind: "model.meta.response" }),
    task("accepted"),
    task("side_effect_intent", {
      operation: "model.meta.response",
      parent_task_id: null,
    }),
    task("started"),
    task("status"),
    entry("run.output.delta", { text: "tool.result" }),
    task("completed"),
    entry("run.usage", { children: { models: [] } }, "exec.usage"),
  ])
    assert.deepEqual(read(event), {});
  assert.deepEqual(read(completed), {
    complete: true,
    answer: "ok",
    session: id,
  });
  assert.deepEqual(read(entry("run.usage", {}, "exec.usage")), {});
  assert.deepEqual(read(completed), { invalid: true });
});

test("Muse chat rejects attempted tools, delegation, approvals, unknown activities and switched commands", () => {
  for (const bad of [
    completed,
    entry("tool.result", {
      correlation_facts: {
        tool_name: "mcp__account_hub__hub_accounts",
        outcome: "success",
      },
    }),
    entry("tool.result", {
      correlation_facts: { tool_name: "read_file", outcome: "denied" },
    }),
    entry("tool.request", {}),
    entry("approval.required", {}),
    entry("unknown", {}),
    task("proposed", { task_kind: "tool.muse.read_file" }),
    task("proposed", { task_kind: "tool.muse.shell" }),
    task("proposed", { task_kind: "agent.spawn" }),
    task("proposed", { task_kind: "model.meta.response", parent_task_id: randomUUID() }),
    entry("task.stream.linked", { task_id, task_stream: { kind: "task", id: randomUUID() } }),
    task("started"),
    entry("run.usage", { children: { models: {} } }, "exec.usage"),
    entry("run.usage", { children: { models: ["other"] } }, "exec.usage"),
    entry("run.terminal.completed", {
      terminal: "completed",
      text: "ok",
      command_id: randomUUID(),
    }),
  ]) {
    const state = {};
    museChatEvent(configured, state);
    assert.equal(museChatEvent(bad, state).invalid, true, bad.payload_type);
  }
  const state = {};
  museChatEvent(configured, state);
  museChatEvent(task("proposed", { task_kind: "model.meta.response" }), state);
  assert.equal(
    museChatEvent(task("side_effect_intent", { operation: "tool.muse.shell" }), state).invalid,
    true,
  );
  assert.equal(museChatEvent(completed, state).invalid, true);
});

test("A matching failed or cancelled terminal is a CLI failure without an answer", () => {
  for (const terminal of ["failed", "cancelled"]) {
    const state = {};
    museChatEvent(configured, state);
    assert.deepEqual(museChatEvent(entry("run.terminal." + terminal, { terminal, text: "private" }), state), {
      failed: true,
    });
    assert.equal(museChatEvent(completed, state).invalid, true);
    assert.equal(
      museChatEvent(entry("run.terminal." + terminal, { terminal: "completed" }), {}).invalid,
      true,
    );
  }
});

test("A Muse bilingual stream guard resample requires a different successful model attempt", () => {
  const reason = "stream guard resample [foreign-script-guard]";
  const begin = (state, id) => {
    for (const event of [
      task("proposed", { task_kind: "model.meta.response" }, id),
      task("accepted", {}, id),
      task("side_effect_intent", { operation: "model.meta.response", parent_task_id: null }, id),
      task("started", {}, id),
    ])
      assert.deepEqual(museChatEvent(event, state), {});
  };
  const state = {};
  museChatEvent(configured, state);
  begin(state, task_id);
  museChatEvent(entry("run.output.delta", { text: "partial" }), state);
  for (const extra of [{ reason: "permission denied" }, { reason, tool: "read_file" }])
    assert.equal(museChatEvent(task("failed", extra), { ...state }).invalid, true);
  assert.deepEqual(museChatEvent(task("failed", { reason }), state), {});
  assert.equal(museChatEvent(completed, { ...state }).invalid, true);
  assert.equal(
    museChatEvent(task("proposed", { task_kind: "model.meta.response" }), { ...state }).invalid,
    true,
  );
  const next = randomUUID();
  assert.equal(
    museChatEvent(task("proposed", { task_kind: "tool.muse.shell" }, next), { ...state }).invalid,
    true,
  );
  begin(state, next);
  assert.equal(museChatEvent(completed, { ...state }).invalid, true);
  assert.deepEqual(museChatEvent(task("completed", {}, next), state), {});
  assert.equal(
    museChatEvent(task("proposed", { task_kind: "model.meta.response" }, randomUUID()), { ...state }).invalid,
    true,
  );
  assert.deepEqual(museChatEvent(completed, state), { complete: true, answer: "ok", session: id });
});
