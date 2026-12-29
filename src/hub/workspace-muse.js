import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { childEnv } from "../process.js";
import { isolateWorkspaceProfile } from "./workspace-profile.js";
import { effortArgs } from "../providers.js";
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
async function checkLoginConfig(config) {
  const dir = path.join(config, "muse");
  const entries = await readdir(dir, { withFileTypes: true }).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const unsafe = () =>
    Object.assign(Error("Muse workspace requires a profile without custom settings, hooks or MCP servers"), {
      code: "MUSE_PROFILE_UNSUPPORTED",
    });
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !/^(?:auth|settings|trust)\.json$|^\.(?:auth|settings|trust)\.json\.lock$/.test(entry.name)
    )
      throw unsafe();
    if (entry.name !== "settings.json") continue;
    let settings;
    try {
      settings = JSON.parse(await readFile(path.join(dir, entry.name), "utf8"));
    } catch {
      // Parse diagnostics can contain private fragments of the settings file.
      throw unsafe();
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw unsafe();
    for (const [key, value] of Object.entries(settings)) {
      if (preferences.has(key)) continue;
      if (key === "mcpServers" && value && typeof value === "object" && !Object.keys(value).length) continue;
      throw unsafe();
    }
  }
}

export async function museLaunch({ model, effort, server, run, session, persistent, prompt }) {
  if (session && (!persistent || !sessionId.test(session))) throw Error("Invalid Muse workspace session");
  const source = childEnv();
  const base = path.dirname(run);
  const home = path.join(base, "muse");
  const config = source.META_API_KEY
    ? path.join(home, ".config")
    : source.XDG_CONFIG_HOME || path.join(source.HOME || source.USERPROFILE || homedir(), ".config");
  await checkLoginConfig(config);
  await mkdir(home, { mode: 0o700, recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    MUSE_AUTH_PATH: path.join(config, "muse", "auth.json"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    ...(process.platform === "win32" && {
      APPDATA: path.join(home, "roaming"),
      LOCALAPPDATA: path.join(home, "local"),
      HOMEDRIVE: path.parse(home).root.slice(0, 2),
      HOMEPATH: home.slice(2),
    }),
  };
  await isolateWorkspaceProfile(run, home);
  const bridge = {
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
    await Promise.all([file, mcp].map((name) => rm(name, { force: true, recursive: true, maxRetries: 3 })));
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
    "--trust-workspace",
    "--workspace",
    run,
    "--approval-mode",
    "never",
    "--preset",
    "empty",
    "--prompt-file",
    file,
  ];
  await writeFile(mcp, JSON.stringify({ mcpServers: { account_hub: bridge } }), { flag: "wx", mode: 0o600 });
  try {
    await writeFile(file, prompt, { flag: "wx", mode: 0o600 });
    return { args, env, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

export function museEvent(e, state = {}) {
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
  if (e.payload_type.startsWith("run.terminal.")) return { invalid: true };
  return {};
}
