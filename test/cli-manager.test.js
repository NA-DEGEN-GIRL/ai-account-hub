import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createCliManager } from "../src/hub/cli-manager.js";

const win = process.platform === "win32";
const suffix = win ? ".exe" : "";

function fixture(t) {
  const state = mkdtempSync(path.join(tmpdir(), "hub-cli-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const files = {},
    calls = [],
    requests = [];
  const write = (file, content = "") => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, { mode: 0o700 });
    return file;
  };
  for (const name of ["agy", "claude", "grok", "codex"])
    files[name] = write(path.join(state, "bin", name + suffix));
  const ctrl = new AbortController();
  const mock = {
    state,
    files,
    calls,
    requests,
    write,
    ctrl,
    claudeSettings: path.join(state, ".claude", "settings.json"),
    output: "2.1.9 (Claude Code)",
    release: "2.1.10",
    async run(command, args, options) {
      calls.push({ command, args, options });
      return typeof mock.output === "function" ? mock.output(command, args, options) : mock.output;
    },
    async fetch(url, options) {
      requests.push({ url, options });
      mock.onFetch?.();
      if (mock.release instanceof Error) throw mock.release;
      return new Response(typeof mock.release === "string" ? mock.release : JSON.stringify(mock.release));
    },
    find(name) {
      return files[name] ?? null;
    },
  };
  return Object.assign(mock, createCliManager({ state, stopping: ctrl }, mock));
}

test("local checks do not fetch releases or inherit account variables", async (t) => {
  const mock = fixture(t);
  const key = "HUB_KEY_SECRET_FOR_CLI_TEST";
  process.env[key] = "private-data";
  t.after(() => {
    delete process.env[key];
  });
  const result = await mock.check("claude");
  assert.equal(result.installed, "2.1.9");
  assert.equal(result.latest, null);
  assert.equal(result.updateAvailable, null);
  assert.equal(result.canUpdate, true);
  assert.equal(mock.requests.length, 0);
  assert.equal(mock.calls.length, 1);
  const { command, args, options } = mock.calls[0];
  assert.equal(command, mock.files.claude);
  assert.deepEqual(args, ["--version"]);
  assert.equal(options.env[key], undefined);
  assert.equal(options.env.HOME, homedir());
  assert.equal(options.env.NODE_OPTIONS, undefined);
  assert.equal(options.env.DISABLE_AUTOUPDATER, "1");
  assert.equal(path.basename(options.cwd), "cli-maintenance");
  assert.ok(options.timeoutMs <= 15000);
  assert.equal(options.signal, mock.ctrl.signal);
});

test("unsupported requests, unknown CLI and invalid metadata never select an updater", async (t) => {
  const mock = fixture(t);
  for (const p of ["__proto__", "constructor", "agy", "claude update", null, ["grok"]])
    await assert.rejects(mock.check(p), /Unknown CLI provider/);
  assert.equal(mock.calls.length, 0);
  delete mock.files.claude;
  const missing = await mock.check("claude", { latest: true });
  assert.equal(missing.installed, null);
  assert.equal(missing.canUpdate, false);
  assert.equal(missing.updateAvailable, null);
  assert.equal(missing.latest, "2.1.10");
  mock.output = "remote key sk-PRIVATE\\n2.1.3";
  mock.release = { version: "https://invalid.test/PRIVATE" };
  const invalid = await mock.check("antigravity", { latest: true });
  assert.equal(invalid.installed, null);
  assert.equal(invalid.canUpdate, false);
  assert.equal(invalid.latest, null);
  assert.doesNotMatch(JSON.stringify(invalid), /PRIVATE|invalid\.test/);
});

test("release requests use bounded HTTPS sources without following metadata links", async (t) => {
  const mock = fixture(t);
  mock.output = "1.6.2";
  mock.release = { version: "1.6.3", url: "https://invalid.test/PRIVATE" };
  const result = await mock.check("antigravity", { latest: true });
  assert.equal(mock.calls[0].options.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(result.updateAvailable, true);
  assert.equal(result.latest, "1.6.3");
  assert.equal(mock.requests.length, 1);
  const { url, options } = mock.requests[0];
  assert.match(
    url,
    /^https:\/\/antigravity-cli-auto-updater-974169037036\.us-central1\.run\.app\/manifests\/(windows|linux)_(amd64|arm64)\.json$/,
  );
  assert.equal(options.redirect, "error");
  assert.equal(options.credentials, "omit");
  assert.ok(options.signal instanceof AbortSignal);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  mock.release = " ".repeat(65537) + "1.2.3";
  assert.equal((await mock.check("claude", { latest: true })).latest, null);
  mock.release = Error("cannot fetch https://PRIVATE");
  const failed = await mock.update("antigravity", "1.6.2");
  assert.equal(failed.outcome, "failed");
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE/);
  assert.ok(mock.calls.every((c) => c.args[0] === "--version"));
});

test("Claude tracks the user's channel, preserves the native default, and hides unrelated settings", async (t) => {
  const mock = fixture(t);
  for (const [settings, channel] of [
    [undefined, "latest"],
    [{ env: { API_KEY: "PRIVATE" } }, "latest"],
    [{ autoUpdatesChannel: "stable", env: { API_KEY: "PRIVATE" } }, "stable"],
    [{ autoUpdatesChannel: "latest" }, "latest"],
  ]) {
    if (settings) mock.write(mock.claudeSettings, JSON.stringify(settings));
    const result = await mock.check("claude", { latest: true });
    assert.equal(result.canUpdate, true);
    assert.equal(result.method, "claude update · " + channel);
    assert.equal(mock.requests.at(-1).url, "https://downloads.claude.ai/claude-code-releases/" + channel);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|API_KEY|settings.json/);
  }
  const count = mock.requests.length;
  for (const text of ["bad-json", JSON.stringify({ autoUpdatesChannel: "../../PRIVATE" })]) {
    mock.write(mock.claudeSettings, text);
    const result = await mock.update("claude", "2.1.9");
    assert.equal(result.outcome, "manual");
    assert.equal(result.installed, "2.1.9");
    assert.equal(result.latest, null);
    assert.equal(result.canUpdate, false);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|bad-json/);
  }
  assert.equal(mock.requests.length, count);
  assert.ok(mock.calls.every((c) => c.args[0] === "--version"));
});

test("changing the Claude channel during a check prevents the old release from being installed", async (t) => {
  const mock = fixture(t);
  mock.output = () => {
    mock.write(mock.claudeSettings, JSON.stringify({ autoUpdatesChannel: "stable" }));
    return "2.1.9";
  };
  const result = await mock.update("claude", "2.1.9");
  assert.equal(result.outcome, "failed");
  assert.equal(result.method, "claude update · stable");
  assert.ok(mock.calls.every((c) => c.args[0] === "--version"));
});

test("Grok reads structured update metadata only on explicit refresh", async (t) => {
  const mock = fixture(t);
  let installed = "2.0.21";
  mock.output = (_cmd, args) => {
    if (args[0] === "--version") return "grok " + installed + " (123abc, public 1.0.112) [unified]";
    if (args.includes("--check"))
      return JSON.stringify({
        currentVersion: installed,
        installedVersion: installed,
        latestVersion: "2.0.25",
        updateAvailable: true,
      });
    installed = "2.0.25";
    return "PRIVATE";
  };
  assert.equal((await mock.check("grok")).installed, "2.0.21");
  assert.equal(mock.calls.length, 1);
  const result = await mock.update("grok", "2.0.21");
  assert.equal(result.outcome, "updated");
  assert.equal(result.installed, "2.0.25");
  assert.equal(result.updateAvailable, false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.deepEqual(
    mock.calls.map((c) => c.args),
    [["--version"], ["--version"], ["update", "--check", "--json"], ["--version"], ["update"], ["--version"]],
  );
  assert.equal(mock.requests.length, 0);
});

test("updates require a matching local version even if it changed during release lookup", async (t) => {
  const mock = fixture(t);
  for (const expected of [undefined, null, 42, "2.1.9 --force", "2.1.8"])
    assert.equal((await mock.update("claude", expected)).outcome, "failed");
  const versions = ["2.1.9", "2.1.10"];
  mock.output = () => versions.shift();
  assert.equal((await mock.update("claude", "2.1.9")).outcome, "failed");
  assert.ok(mock.calls.every((c) => c.args[0] === "--version"));
});

test("native updates use only the resolved executable and verify the result even on zero exit", async (t) => {
  const mock = fixture(t);
  let installed = "1.6.2";
  mock.release = { version: "1.6.3", url: "https://invalid.test/anything" };
  mock.output = (_, args) => {
    if (args[0] === "update") installed = "1.6.3";
    return installed;
  };
  const result = await mock.update("antigravity", "1.6.2");
  assert.equal(result.outcome, "updated");
  assert.equal(result.installed, "1.6.3");
  const update = mock.calls.find(({ options }) => options.updating);
  assert.equal(update.command, mock.files.agy);
  assert.deepEqual(update.args, ["update"]);
  assert.equal(update.options.env.DISABLE_AUTOUPDATER, undefined);
  assert.equal(update.options.env.AGY_CLI_DISABLE_AUTO_UPDATE, undefined);
  assert.equal(update.options.timeoutMs, 30 * 60 * 1000);
  assert.deepEqual(mock.calls.at(-1).args, ["--version"]);
});

test("shutdown stops preflight but drains an installer and verifies it under the maintenance lease", async (t) => {
  const before = fixture(t);
  before.ctrl.abort();
  assert.equal((await before.update("claude", "2.1.9")).outcome, "failed");
  assert.ok(before.calls.every((c) => !c.options.updating));
  const during = fixture(t);
  during.output = (_, args, options) => {
    if (args[0] === "update") {
      during.ctrl.abort();
      assert.equal(options.signal, undefined);
    }
    return during.ctrl.signal.aborted ? "2.1.10" : "2.1.9";
  };
  assert.equal((await during.update("claude", "2.1.9")).outcome, "updated");
  const verify = during.calls.at(-1);
  assert.deepEqual(verify.args, ["--version"]);
  assert.equal(verify.options.signal, undefined);
  assert.equal(verify.options.timeoutMs, 12000);
});

test("local project bins and ambiguous Grok releases do not select update commands", async (t) => {
  const mock = fixture(t);
  mock.files.claude = mock.write(path.join(mock.state, "node_modules", ".bin", "claude" + suffix));
  assert.equal((await mock.check("claude")).canUpdate, false);
  assert.equal(mock.calls.length, 0);
  mock.output = (_, args) =>
    args[0] === "--version"
      ? "grok 2.0.21"
      : JSON.stringify({ currentVersion: "2.0.21", installedVersion: "2.0.23", latestVersion: "2.0.25" });
  const result = await mock.update("grok", "2.0.21");
  assert.equal(result.outcome, "failed");
  assert.equal(result.latest, null);
  assert.equal(mock.calls.filter(({ options }) => options.updating).length, 0);
});

test("do not downgrade installed versions or mistake a prompt or failed process for success", async (t) => {
  const mock = fixture(t);
  mock.release = "2.1.8";
  assert.equal((await mock.update("claude", "2.1.9")).outcome, "unchanged");
  assert.equal(mock.calls.length, 1);
  mock.release = "2.1.10";
  const unchanged = await mock.update("claude", "2.1.9");
  assert.equal(unchanged.outcome, "manual");
  assert.equal(unchanged.manualCommand, "claude update");
  mock.output = (_, args) => {
    if (args[0] === "update") throw Error("PRIVATE");
    return "2.1.9";
  };
  const failed = await mock.update("claude", "2.1.9");
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.installed, "2.1.9");
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE/);
  assert.deepEqual(
    mock.calls.slice(-2).map((c) => c.args),
    [["update"], ["--version"]],
  );
});

test("Muse reads active files without launching, and only explicitly updates the stable channel", async (t) => {
  const mock = fixture(t);
  const bin = path.join(mock.state, "bin");
  mock.files.muse = mock.write(
    path.join(bin, win ? "muse.cmd" : "muse"),
    win ? "@echo off\r\nrem Muse launcher\r\n" : "MUSE_SYNC_UPDATE",
  );
  if (win) mock.write(path.join(bin, ".muse-launcher.ps1"), "MUSE_SYNC_UPDATE");
  const active = (v) => {
    mock.write(path.join(bin, ".muse-version"), v + "\n");
    mock.write(path.join(bin, "muse-bin-" + v + suffix));
  };
  active("1.5.4-R9999.9");
  const metadata = path.join(bin, ".muse-release-info.json");
  mock.write(metadata, JSON.stringify({ channel: "muse-canary" }));
  mock.release = { channel: "muse-stable", version: "1.5.4-R10000.1" };
  assert.equal((await mock.update("muse", "1.5.4-R9999.9")).outcome, "manual");
  mock.write(metadata, JSON.stringify({ channel: "muse-stable" }));
  const status = await mock.check("muse", { latest: true });
  assert.equal(status.updateAvailable, true);
  assert.equal(status.installed, "1.5.4-R9999.9");
  assert.equal(mock.calls.length, 0);
  mock.output = () => active("1.5.4-R10000.1");
  const updated = await mock.update("muse", "1.5.4-R9999.9");
  assert.equal(updated.outcome, "updated");
  assert.equal(mock.calls.length, 1);
  const { args, options } = mock.calls[0];
  assert.match(args.join(" "), /--version/);
  assert.equal(options.env.MUSE_SYNC_UPDATE, "1");
  assert.equal(options.env.MUSE_LOGIN, "0");
  assert.equal(options.env.MUSE_CHANNEL, "muse-stable");
  mock.write(path.join(bin, ".muse-version"), "../../PRIVATE");
  assert.equal((await mock.check("muse")).installed, null);
  assert.equal(mock.calls.length, 1);
});

test("Codex uses a matching global package and prefix, never a guessed npm destination", async (t) => {
  const mock = fixture(t);
  let installed = "0.177.3";
  mock.release = { version: "0.180.0", name: "@openai/codex" };
  mock.output = (_, args) => {
    if (args.includes("install")) installed = "0.180.0";
    return "codex-cli " + installed;
  };
  assert.equal((await mock.update("codex", installed)).outcome, "manual");
  const prefix = path.join(mock.state, "global prefix");
  const pkg = path.join(prefix, win ? "" : "lib", "node_modules", "@openai", "codex");
  const entry = mock.write(path.join(pkg, "bin", "codex.js"));
  mock.write(path.join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex" }));
  if (win) {
    mock.files.codex = mock.write(
      path.join(prefix, "codex.cmd"),
      '@echo off\r\n"%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    );
  } else {
    mkdirSync(path.join(prefix, "bin"));
    mock.files.codex = path.join(prefix, "bin", "codex");
    symlinkSync(entry, mock.files.codex);
    mock.files.npm = mock.write(path.join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    if (process.getuid() !== 0) {
      for (const dir of [path.join(prefix, "bin"), path.dirname(path.dirname(pkg)), path.dirname(pkg)]) {
        chmodSync(dir, 0o555);
        try {
          const denied = await mock.update("codex", installed);
          assert.equal(denied.canUpdate, false);
          assert.equal(denied.outcome, "manual");
          assert.match(denied.message, /쓰기 권한/);
          assert.ok(!JSON.stringify(denied).includes(prefix));
          assert.ok(mock.calls.every((c) => !c.options.updating));
        } finally {
          chmodSync(dir, 0o755);
        }
      }
    }
  }
  const result = await mock.update("codex", installed);
  assert.equal(result.outcome, "updated");
  const calls = mock.calls.filter((c) => c.args.includes("install"));
  assert.equal(calls.length, 1);
  const { command, args } = calls[0];
  assert.equal(command, process.execPath);
  assert.equal(args[args.indexOf("--prefix") + 1], prefix);
  assert.ok(args.includes("--global"));
  assert.ok(args.includes("--ignore-scripts"));
  assert.ok(args.includes("--registry=https://registry.npmjs.org"));
  assert.equal(args.at(-1), "@openai/codex@latest");
  assert.ok(!JSON.stringify(result).includes(mock.state));
});

test(
  "Unix Codex follows a linked bin directory only to the matching global package",
  { skip: win },
  async (t) => {
    const mock = fixture(t);
    const prefix = path.join(mock.state, "node-global");
    const bin = path.join(prefix, "bin");
    const pkg = path.join(prefix, "lib", "node_modules", "@openai", "codex");
    const install = (dir) => {
      mock.write(path.join(dir, "package.json"), JSON.stringify({ name: "@openai/codex" }));
      return mock.write(path.join(dir, "bin", "codex.js"));
    };
    const entry = install(pkg);
    const other = path.join(mock.state, "other", "lib", "node_modules", "@openai", "codex");
    const unrelated = install(other);
    mkdirSync(bin);
    const shim = path.join(bin, "codex");
    symlinkSync(path.relative(bin, entry), shim);
    const alias = path.join(mock.state, "active-bin");
    symlinkSync(bin, alias);
    mock.files.codex = path.join(alias, "codex");
    mock.files.npm = mock.write(path.join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    mock.release = { name: "@openai/codex", version: "0.180.0" };
    let installed = "0.179.0";
    mock.output = (_, args) => {
      if (args.includes("install")) installed = "0.180.0";
      return "codex-cli " + installed;
    };
    const result = await mock.update("codex", installed);
    assert.equal(result.outcome, "updated");
    const action = mock.calls.find(({ options }) => options.updating);
    assert.equal(action.args[action.args.indexOf("--prefix") + 1], prefix);
    unlinkSync(shim);
    symlinkSync(unrelated, shim);
    assert.equal((await mock.check("codex")).canUpdate, false);
    unlinkSync(shim);
    rmSync(pkg, { recursive: true, force: true });
    symlinkSync(other, pkg);
    symlinkSync(entry, shim);
    assert.equal((await mock.check("codex")).canUpdate, false);
    assert.equal(mock.calls.filter(({ options }) => options.updating).length, 1);
  },
);

test(
  "Unix Muse reads the target of the launcher link without running it and detects a changed target",
  { skip: win },
  async (t) => {
    const mock = fixture(t);
    const versionFile = (launcher, v) => {
      mock.write(path.join(path.dirname(launcher), ".muse-version"), v);
      mock.write(path.join(path.dirname(launcher), "muse-bin-" + v));
    };
    function install(name) {
      const dir = path.join(mock.state, name);
      const launcher = mock.write(path.join(dir, "muse"), "MUSE_SYNC_UPDATE");
      mock.write(path.join(dir, ".muse-release-info.json"), JSON.stringify({ channel: "muse-stable" }));
      versionFile(launcher, "1.5.4-R11531.1");
      return launcher;
    }
    const first = install("release-a");
    const second = install("release-b");
    const alias = path.join(mock.state, "bin", "muse");
    const swap = (target) => {
      unlinkSync(alias);
      symlinkSync(target, alias);
    };
    symlinkSync(first, alias);
    mock.files.muse = alias;
    mock.release = { channel: "muse-stable", version: "1.5.5-R12000.1" };
    versionFile(alias, "0.0.1");
    const initial = await mock.check("muse", { latest: true });
    assert.equal(initial.installed, "1.5.4-R11531.1");
    assert.equal(initial.canUpdate, true);
    assert.equal(mock.calls.length, 0);
    swap(second);
    assert.equal((await mock.update("muse", initial.installed)).outcome, "failed");
    assert.equal(mock.calls.length, 0);
    swap(first);
    mock.onFetch = () => swap(second);
    assert.equal((await mock.update("muse", initial.installed)).outcome, "failed");
    assert.equal(mock.calls.length, 0);
    mock.onFetch = null;
    await mock.check("muse");
    mock.output = () => {
      versionFile(first, mock.release.version);
      swap(first);
    };
    assert.equal((await mock.update("muse", initial.installed)).outcome, "failed");
    assert.equal(mock.calls[0].command, second);
    assert.deepEqual(mock.calls[0].args, ["--version"]);
    assert.equal(mock.calls[0].options.env.MUSE_SYNC_UPDATE, "1");
    swap(second);
    mock.output = () => versionFile(second, mock.release.version);
    const updated = await mock.update("muse", initial.installed);
    assert.equal(updated.outcome, "updated");
    assert.equal(updated.installed, mock.release.version);
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.calls[1].command, second);
  },
);
