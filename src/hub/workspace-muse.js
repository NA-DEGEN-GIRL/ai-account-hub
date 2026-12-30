import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { childEnv, findExecutable, resolveSpawn } from "../process.js";
import { isolateWorkspaceProfile } from "./workspace-profile.js";
import { effortArgs, providerConfig } from "../providers.js";
import { workspaceTools } from "./workspace-tools.js";

const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const systemVar =
  /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|LANG|LC_ALL|USER|USERNAME|LOGNAME|SHELL|TZ)$/i;
const networkVar = /^(?:SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY)$/i;
const preferences = new Set([
  "schema_version",
  "reasoning_effort",
  "tui",
  "contributor_mode_enabled",
  "contributor_mode_disclosure_acknowledged",
]);

// This CLI reads login credentials from XDG_CONFIG_HOME even when
// MUSE_AUTH_PATH is set. Keep token refresh in the selected account. A trusted
// run also starts personal servers, so only accept the stock profile layout.
async function checkLoginConfig(config, chatRun) {
  const dir = path.join(config, "muse");
  const unsafe = () =>
    Object.assign(Error("Muse requires a profile without custom settings, hooks or MCP servers"), {
      code: "MUSE_PROFILE_UNSUPPORTED",
    });
  for (const root of [config, dir]) {
    const info = await lstat(root).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw unsafe();
    });
    if (!info) return;
    if (!info.isDirectory()) throw unsafe();
  }
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !/^(?:auth|settings|trust)\.json$|^\.(?:auth|settings|trust)\.json\.lock$/.test(entry.name)
    )
      throw unsafe();
    const file = path.join(dir, entry.name);
    const info = await lstat(file).catch((e) => {
      if (e.code === "ENOENT" && entry.name.endsWith(".lock")) return null;
      throw unsafe();
    });
    if (!info) continue;
    if (!info.isFile() || info.nlink !== 1) throw unsafe();
    if (entry.name !== "settings.json" && !(chatRun && entry.name === "trust.json")) continue;
    let settings;
    try {
      settings = JSON.parse(await readFile(file, "utf8"));
    } catch {
      // Parse diagnostics can contain private fragments of the settings file.
      throw unsafe();
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw unsafe();
    if (entry.name === "trust.json") {
      // Muse uses the exact Git root, with a namespaced path on Windows.
      // An already trusted root would enable MCP and agent delegation even
      // when --trust-workspace is absent. Never change the user's trust list.
      // A Windows launcher may have an 8.3 ancestor. Reject trust for
      // either spelling without probing arbitrary paths from trust.json.
      const targets = [chatRun, await realpath(chatRun)].map((p) => path.toNamespacedPath(p));
      const projects = settings.projects;
      if (
        settings.schema_version !== 1 ||
        !projects ||
        typeof projects !== "object" ||
        Array.isArray(projects)
      )
        throw unsafe();
      for (const [root, record] of Object.entries(projects)) {
        if (
          record?.decision === "trusted" &&
          targets.some((target) => path.relative(path.toNamespacedPath(root), target) === "")
        )
          throw unsafe();
      }
      continue;
    }
    for (const [key, value] of Object.entries(settings)) {
      if (preferences.has(key)) continue;
      if (
        key === "mcpServers" &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        !Object.keys(value).length
      )
        continue;
      throw unsafe();
    }
  }
}

// A Windows Muse installation uses a batch/PowerShell updater. For a
// restricted chat select its active native release directly, never cmd.exe.
async function chatCommand() {
  const executable = providerConfig("muse").executable;
  if (process.platform !== "win32") return executable;
  const env = childEnv();
  const file = findExecutable(executable, env);
  if (!file || resolveSpawn(file, [], env).via !== "cmd") return executable;
  const unsupported = () => Error("Restricted Muse chat requires an installed native Muse executable");
  const dir = path.dirname(await realpath(file));
  if (!path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) throw unsupported();
  try {
    const marker = path.join(dir, ".muse-version");
    const stat = await lstat(marker);
    if (!stat.isFile() || stat.size > 128) throw unsupported();
    const version = (await readFile(marker, "utf8")).trim();
    if (!/^\d+\.\d+\.\d+-R\d+(?:\.\d+)?$/.test(version)) throw unsupported();
    const command = path.join(dir, "muse-bin-" + version + ".exe");
    if (!(await lstat(command)).isFile()) throw unsupported();
    return command;
  } catch {
    throw unsupported();
  }
}

export async function museChatLaunch({ model, effort, run, prompt, signal }) {
  if ((await readdir(run)).length) throw Error("Restricted Muse chat requires an empty launch folder");
  const command = await chatCommand();
  return { command, ...(await launchMuse({ model, effort, run, prompt, signal })) };
}

export async function museLaunch(options) {
  if (!options.server) throw Error("Missing Muse workspace bridge");
  return launchMuse(options);
}

async function launchMuse({ model, effort, server, run, session, persistent, prompt, signal }) {
  if (session && (!persistent || !sessionId.test(session))) throw Error("Invalid Muse workspace session");
  const source = childEnv();
  const base = path.dirname(run);
  const home = path.join(base, "muse");
  const config = source.META_API_KEY
    ? path.join(home, ".config")
    : source.XDG_CONFIG_HOME || path.join(source.HOME || source.USERPROFILE || homedir(), ".config");
  await checkLoginConfig(config, server ? null : run);
  await mkdir(home, { mode: 0o700, recursive: true });
  const temp = path.join(home, "tmp");
  if (!server) await mkdir(temp, { mode: 0o700 });
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    MUSE_AUTH_PATH: path.join(config, "muse", "auth.json"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    ...(!server && { TEMP: temp, TMP: temp, TMPDIR: temp, XDG_RUNTIME_DIR: temp }),
    ...(process.platform === "win32" && {
      APPDATA: path.join(home, "roaming"),
      LOCALAPPDATA: path.join(home, "local"),
      HOMEDRIVE: path.parse(home).root.slice(0, 2),
      HOMEPATH: home.slice(2),
    }),
  };
  Object.assign(env, await isolateWorkspaceProfile(run, home, signal));
  const bridge = server && {
    command: server.command,
    args: server.args,
    required: true,
    tool_timeout_sec: 1500,
    // Muse filters PATH and Windows MXC prerequisites when starting stdio.
    env: Object.fromEntries(Object.entries(source).filter(([key]) => systemVar.test(key))),
    // Muse resolves these names at spawn time. Proxy URLs can contain secrets.
    env_vars: Object.keys(source).filter((key) => networkVar.test(key)),
  };
  const file = path.join(base, randomUUID() + ".prompt");
  const mcp = path.join(run, ".mcp.json");
  const cleanup = async () => {
    // Node retries transient Windows file locks only in recursive mode.
    const files = server ? [file, mcp] : [file];
    await Promise.all(files.map((name) => rm(name, { force: true, recursive: true, maxRetries: 3 })));
  };
  const args = [
    "exec",
    "--json",
    ...(persistent ? ["--session-id", session || randomUUID()] : ["--no-session-log"]),
    "--provider",
    "meta",
    ...(model ? ["--model", model] : []),
    ...effortArgs("muse", effort),
    "--disable-shell",
    "--disable-write",
    "--no-foreign-personal-context",
    "--disable-request-user-input",
    "--disable-reminders",
    "--disable-web-tools",
    ...(server ? ["--trust-workspace"] : []),
    "--workspace",
    run,
    "--approval-mode",
    ...(server ? ["never"] : ["untrusted", "--approval-judge", "off"]),
    "--preset",
    "empty",
    "--prompt-file",
    file,
  ];
  if (server)
    await writeFile(mcp, JSON.stringify({ mcpServers: { account_hub: bridge } }), {
      flag: "wx",
      mode: 0o600,
    });
  try {
    await writeFile(file, prompt, { flag: "wx", mode: 0o600 });
    return { args, env, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

export function museEvent(e, state = {}, chat = false) {
  const id = e.stream?.id;
  if (
    (state.ended && !(e.stream?.kind === "exec.usage" && e.payload_type === "run.usage")) ||
    typeof e.payload_type !== "string" ||
    typeof id !== "string" ||
    !sessionId.test(id) ||
    (state.id && state.id !== id) ||
    (e.stream.kind !== "session" && !(e.stream.kind === "exec.usage" && e.payload_type === "run.usage"))
  )
    return { invalid: true };
  state.id = id;
  const p = e.payload;
  if (e.payload_type === "run.model.configured") {
    if (state.configured || p?.provider_id !== "meta" || typeof p.model_id !== "string" || !p.model_id)
      return { invalid: true };
    state.configured = true;
    return { confirmedModel: p.model_id };
  }
  if (e.payload_type === "tool.result") {
    const facts = p?.correlation_facts;
    const name = workspaceTools.find((t) => facts?.tool_name === "mcp__account_hub__" + t);
    if (!name) return { invalid: true, denied: ["other"] };
    if (/^(?:permission_denied|denied|blocked|rejected)$/.test(facts.outcome)) return { denied: [name] };
    if (facts.outcome === "success") state.failed?.delete(name);
    else (state.failed ??= new Set()).add(name);
  }
  if (e.payload_type === "run.terminal.completed") {
    state.ended = true;
    if (!state.configured || p?.terminal !== "completed" || typeof p.text !== "string")
      return { invalid: true };
    return {
      complete: true,
      answer: p.text,
      session: id,
      ...(state.failed?.size ? { failedTools: [...state.failed] } : {}),
    };
  }
  if (chat && (e.payload_type === "run.terminal.failed" || e.payload_type === "run.terminal.cancelled")) {
    if (e.payload_type !== "run.terminal." + p.terminal) return { invalid: true };
    state.ended = true;
    return { failed: true };
  }
  if (e.payload_type.startsWith("run.terminal.")) return { invalid: true };
  return {};
}

// An empty preset can still receive an invented tool request from the model.
// Muse emits its task before the unknown-tool rejection, then sometimes emits
// a normal final answer. Accept only the native Meta response task throughout.
const chatEvents = new Set([
  "runtime.command.accepted",
  "session.run.linked",
  "run.model.configured",
  "turn.input.user",
  "run.lifecycle.started",
  "task.stream.linked",
  "task.lifecycle.proposed",
  "task.lifecycle.accepted",
  "task.lifecycle.side_effect_intent",
  "task.lifecycle.started",
  "task.lifecycle.status",
  "task.lifecycle.failed",
  "task.lifecycle.completed",
  "run.output.delta",
  "run.usage",
  "run.terminal.completed",
  "run.terminal.failed",
  "run.terminal.cancelled",
]);

export function museChatEvent(e, state = {}) {
  const type = e?.payload_type;
  const p = e?.payload;
  if (!chatEvents.has(type) || !p || typeof p !== "object" || Array.isArray(p)) return { invalid: true };
  if (type === "runtime.command.accepted" && p.command_kind !== "turn.submit") return { invalid: true };
  if (p.command_id !== undefined) {
    if (
      typeof p.command_id !== "string" ||
      !sessionId.test(p.command_id) ||
      (state.command && state.command !== p.command_id)
    )
      return { invalid: true };
    state.command = p.command_id;
  }
  if (type === "task.stream.linked") {
    if (
      state.linked ||
      state.task ||
      state.modelCompleted ||
      typeof p.task_id !== "string" ||
      !sessionId.test(p.task_id) ||
      p.task_stream?.kind !== "task" ||
      p.task_stream.id !== p.task_id
    )
      return { invalid: true };
    state.linked = p.task_id;
  }
  if (type.startsWith("task.lifecycle.")) {
    const event = p.event;
    if (
      !event ||
      type !== "task.lifecycle." + event.kind ||
      typeof p.task_id !== "string" ||
      !sessionId.test(p.task_id) ||
      p.task_id !== event.task_id ||
      (p.task_stream !== undefined && (p.task_stream?.kind !== "task" || p.task_stream.id !== p.task_id))
    )
      return { invalid: true };
    if (event.kind === "proposed") {
      if (
        state.task ||
        state.modelCompleted ||
        event.parent_task_id != null ||
        (state.linked && state.linked !== p.task_id) ||
        event.task_kind !== "model.meta.response" ||
        state.resample === p.task_id
      )
        return { invalid: true };
      state.linked = undefined;
      state.task = p.task_id;
    } else if (state.task !== p.task_id) return { invalid: true };
    if (event.kind === "side_effect_intent") {
      if (event.operation !== "model.meta.response" || event.parent_task_id != null) return { invalid: true };
      state.intent = true;
    }
    if (event.kind === "started" && state.intent) state.started = true;
    if (event.kind === "failed" || event.kind === "completed") {
      if (!state.started) return { invalid: true };
      // The CLI sometimes resamples bilingual output internally. Discard
      // partial deltas, require another successful Meta task and use only
      // the authoritative run terminal. Never retry a request from Hub.
      if (
        event.kind === "failed" &&
        (event.reason !== "stream guard resample [foreign-script-guard]" || Object.keys(event).length !== 3)
      )
        return { invalid: true };
      state.resample = event.kind === "failed" ? p.task_id : undefined;
      state.modelCompleted = event.kind === "completed";
      state.intent = state.started = false;
      state.task = undefined;
    }
  }
  if (type === "run.usage" && p.children !== undefined) {
    const children = p.children;
    if (
      !children ||
      !Array.isArray(children.models) ||
      children.models.length ||
      Object.keys(children).length !== 1
    )
      return { invalid: true };
  }
  if (type === "run.terminal.completed" && (state.linked || state.task || !state.modelCompleted))
    return { invalid: true };
  return museEvent(e, state, true);
}
