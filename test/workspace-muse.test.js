import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { current, withAccount } from "../src/hub/context.js";
import { childEnv } from "../src/process.js";
import { museLaunch, museEvent } from "../src/hub/workspace-muse.js";

async function fixture(t, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-muse-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const run = path.join(root, "launcher");
  await fs.mkdir(run);
  await withAccount(
    { profiles: path.join(root, "profiles") },
    { id: "fixture", provider: "muse", mode: "isolated" },
    async () => {
      const config = path.join(childEnv().XDG_CONFIG_HOME, "muse");
      await fs.mkdir(config, { recursive: true });
      const server = { command: process.execPath, args: ["bridge.js", "project", "audit"] };
      await fn({
        run,
        config,
        launch: (overrides) =>
          museLaunch({
            run,
            model: "muse-spark-1.2",
            effort: "high",
            prompt: "private\nprompt",
            server,
            ...overrides,
          }),
      });
    },
  );
}

test("Muse key mode leaves login credentials and custom login servers behind", async (t) => {
  await fixture(t, async ({ run, config, launch }) => {
    current().env.META_API_KEY = "dummy-key-for-testing";
    await fs.writeFile(path.join(config, "auth.json"), "stale-login");
    await fs.writeFile(path.join(config, "settings.json"), JSON.stringify({ mcpServers: { foreign: {} } }));
    const { env, cleanup } = await launch();
    assert.equal(env.MUSE_AUTH_PATH, path.join(env.HOME, ".config", "muse", "auth.json"));
    assert.notEqual(env.MUSE_AUTH_PATH, current().env.MUSE_AUTH_PATH);
    assert.doesNotMatch(await fs.readFile(path.join(run, ".mcp.json"), "utf8"), /dummy-key|stale-login/);
    await cleanup();
  });
});

test("Muse trusts only its disposable launcher with a required Hub bridge and no native tools", async (t) => {
  await fixture(t, async ({ run, config, launch }) => {
    const login = path.join(config, "auth.json");
    await fs.writeFile(login, "do-not-copy");
    current().env.HTTPS_PROXY = "https://do-not-copy@example.invalid";
    current().env.NODE_EXTRA_CA_CERTS = "private-certificate-path";
    await fs.writeFile(path.join(config, "settings.json"), JSON.stringify({ schema_version: 1, tui: {} }));
    const { args, env, cleanup } = await launch();
    const value = (flag) => args[args.indexOf(flag) + 1];
    assert.deepEqual(args.slice(0, 2), ["exec", "--json"]);
    for (const flag of [
      "--no-session-log",
      "--disable-shell",
      "--disable-write",
      "--no-foreign-personal-context",
      "--disable-request-user-input",
      "--disable-web-tools",
      "--disable-reminders",
      "--trust-workspace",
    ])
      assert.ok(args.includes(flag), flag);
    assert.equal(value("--workspace"), run);
    assert.equal(value("--approval-mode"), "never");
    assert.equal(value("--preset"), "empty");
    assert.equal(value("--model"), "muse-spark-1.2");
    assert.equal(value("--reasoning-effort"), "high");
    assert.equal(value("--provider"), "meta");
    assert.equal(path.join(env.XDG_CONFIG_HOME, "muse"), config);
    assert.equal(env.MUSE_AUTH_PATH, path.join(config, "auth.json"));
    assert.equal(path.dirname(env.HOME), path.dirname(run));
    assert.equal(path.dirname(env.XDG_DATA_HOME), env.HOME);
    const prompt = value("--prompt-file");
    assert.equal(path.dirname(prompt), path.dirname(run));
    assert.equal(await fs.readFile(prompt, "utf8"), "private\nprompt");
    await fs.stat(path.join(run, ".git", "HEAD"));
    const file = path.join(run, ".mcp.json");
    const { mcpServers } = JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(Object.keys(mcpServers), ["account_hub"]);
    assert.equal(mcpServers.account_hub.required, true);
    assert.deepEqual(mcpServers.account_hub.args, ["bridge.js", "project", "audit"]);
    const names = Object.keys(mcpServers.account_hub.env).map((n) => n.toUpperCase());
    assert.ok(names.includes("PATH"));
    if (process.platform === "win32") assert.ok(names.includes("SYSTEMROOT"));
    assert.doesNotMatch(names.join(" "), /KEY|TOKEN|MUSE|HOME|PROXY/);
    assert.ok(mcpServers.account_hub.env_vars.includes("HTTPS_PROXY"));
    assert.ok(mcpServers.account_hub.env_vars.includes("NODE_EXTRA_CA_CERTS"));
    assert.doesNotMatch(JSON.stringify(mcpServers), /do-not-copy|private-certificate-path/);
    assert.doesNotMatch(JSON.stringify([args, env, mcpServers]), /do-not-copy|private\\nprompt/);
    await cleanup();
    for (const name of [prompt, file]) await assert.rejects(fs.stat(name), { code: "ENOENT" });
    assert.equal(await fs.readFile(login, "utf8"), "do-not-copy");
  });
});

test("Muse resumes its native session with a fresh per-turn bridge", async (t) => {
  await fixture(t, async ({ run, launch }) => {
    const first = await launch({ persistent: true });
    const session = first.args[first.args.indexOf("--session-id") + 1];
    assert.match(session, /^[a-f0-9-]{36}$/);
    assert.equal(first.args.includes("--no-session-log"), false);
    await first.cleanup();
    const second = await launch({
      persistent: true,
      session,
      server: { command: process.execPath, args: ["bridge.js", "new-audit"] },
    });
    assert.equal(second.args[second.args.indexOf("--session-id") + 1], session);
    assert.equal(second.env.XDG_DATA_HOME, first.env.XDG_DATA_HOME);
    assert.match(await fs.readFile(path.join(run, ".mcp.json"), "utf8"), /new-audit/);
    await second.cleanup();
    await assert.rejects(
      launch({ persistent: true, session: "../escape" }),
      /Invalid Muse workspace session/,
    );
  });
});

test("Muse fails before launch on foreign servers, hooks, unrecognized profile files or a stale bridge", async (t) => {
  await fixture(t, async ({ run, config, launch }) => {
    const file = path.join(config, "settings.json");
    for (const settings of [
      { mcpServers: { foreign: { command: "no" } } },
      { mcpServers: { account_hub: { command: "no" } } },
      { hooks: { init: ["no"] } },
      { plugins: ["no"] },
    ]) {
      await fs.writeFile(file, JSON.stringify(settings));
      await assert.rejects(launch(), { code: "MUSE_PROFILE_UNSUPPORTED" });
    }
    await fs.writeFile(file, "do-not-log-invalid-settings");
    await assert.rejects(launch(), (error) => {
      assert.equal(error.code, "MUSE_PROFILE_UNSUPPORTED");
      assert.doesNotMatch(error.message, /do-not-log/);
      return true;
    });
    await fs.rm(file);
    const foreign = path.join(config, ".mcp.json");
    await fs.writeFile(foreign, "{}");
    await assert.rejects(launch(), /requires a profile/);
    await fs.rm(foreign);
    const existing = path.join(run, ".mcp.json");
    await fs.writeFile(existing, "unrelated");
    await assert.rejects(launch(), { code: "EEXIST" });
    assert.equal(await fs.readFile(existing, "utf8"), "unrelated");
  });
});

test("Muse accepts terminal events only and never treats tool content as authorization evidence", () => {
  const id = randomUUID();
  const state = {};
  const event = (payload_type, payload) =>
    museEvent({ stream: { kind: "session", id }, payload_type, payload }, state);
  const terminal = {
    stream: { kind: "session", id },
    payload_type: "run.terminal.completed",
    payload: { terminal: "completed", text: "ok" },
  };
  assert.deepEqual(museEvent(terminal, {}), { invalid: true });
  assert.deepEqual(museEvent(terminal, { id: randomUUID(), configured: true }), { invalid: true });
  assert.deepEqual(event("run.model.configured", { provider_id: "meta", model_id: "muse-spark-1.2" }), {
    confirmedModel: "muse-spark-1.2",
  });
  assert.deepEqual(event("run.output.delta", { text: "permission denied" }), {});
  assert.deepEqual(museEvent({ stream: { kind: "exec.usage", id }, payload_type: "run.usage" }, state), {});
  const tool = (tool_name, outcome) =>
    event("tool.result", { text: "denied, private payload", correlation_facts: { tool_name, outcome } });
  assert.deepEqual(tool("mcp__account_hub__workspace_read", "success"), {});
  assert.deepEqual(tool("mcp__account_hub__workspace_read", "denied"), { denied: ["workspace_read"] });
  for (const name of ["mcp__account_hub__llm_tmux_start", "mcp__other__workspace_read", "shell"]) {
    assert.deepEqual(tool(name, "success"), { invalid: true, denied: ["other"] });
  }
  assert.deepEqual(event("run.terminal.completed", { terminal: "completed", text: "ok" }), {
    complete: true,
    answer: "ok",
    session: id,
  });
  assert.deepEqual(museEvent({ stream: { kind: "exec.usage", id }, payload_type: "run.usage" }, state), {});
  assert.deepEqual(museEvent(terminal, state), { invalid: true });
  assert.deepEqual(event("run.output.delta", { text: "late" }), { invalid: true });
  const failed = { id, configured: true };
  museEvent(
    {
      stream: { kind: "session", id },
      payload_type: "tool.result",
      payload: {
        correlation_facts: { tool_name: "mcp__account_hub__image_status", outcome: "failure" },
      },
    },
    failed,
  );
  assert.deepEqual(museEvent(terminal, failed).failedTools, ["image_status"]);
  for (const malformed of [
    { payload: { terminal: "failed", text: "ok" } },
    { payload_type: "run.terminal.failed", payload: { text: "private" } },
    { payload: null },
  ])
    assert.deepEqual(museEvent({ ...terminal, ...malformed }, { configured: true }), { invalid: true });
});
