import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { readFileSync, lstatSync, writeFileSync } from "node:fs";
import { privateDir } from "./store.js";
import { resolveApiKey } from "./private-keys.js";

const active = new AsyncLocalStorage();
// A workspace call can switch provider accounts during fallback. Keep its
// journal callback scoped to the outer tool, independent of the account.
const jobObserver = new AsyncLocalStorage();
export const withJobObserver = (record, fn) => jobObserver.run(record, fn);
export const noteJob = (nonce, notSubmitted = false) => jobObserver.getStore()?.(nonce, notSubmitted);
export const current = () => active.getStore();
export const withHub = (hub, fn) =>
  active.run({ hub, env: environment(hub, { mode: "system", provider: "none" }) }, fn);
const safe =
  /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|LANG|LC_ALL|TERM|COLORTERM|NO_COLOR|USER|USERNAME|LOGNAME|SHELL|DISPLAY|WAYLAND_DISPLAY|SYSTEMDRIVE|TZ|SSL_CERT_FILE|SSL_CERT_DIR|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS)$/i;
export const keyNames = {
  codex: "CODEX_API_KEY",
  claude: "ANTHROPIC_API_KEY",
  grok: "XAI_API_KEY",
  muse: "META_API_KEY",
};

export function environment(hub, a, source = process.env, { localOnly = false } = {}) {
  // A loopback HTTP account never launches a CLI or borrows a login profile.
  if (a.mode === "local") return {};
  const isolated = a.mode !== "system";
  const home = isolated ? privateDir(path.join(hub.profiles, a.id)) : homedir();
  const env = Object.fromEntries(Object.entries(source).filter(([k, v]) => safe.test(k) && v !== undefined));
  const local = isolated ? path.join(home, "AppData", "Local") : source.LOCALAPPDATA;
  const tmp = isolated ? privateDir(path.join(home, "tmp")) : source.TEMP || source.TMPDIR || "/tmp";
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
  });
  if (process.platform === "win32") {
    env.APPDATA = isolated ? path.join(home, "AppData", "Roaming") : source.APPDATA;
    env.LOCALAPPDATA = local;
    env.HOMEDRIVE = path.parse(home).root.slice(0, 2);
    env.HOMEPATH = home.slice(2);
    if (isolated) {
      privateDir(env.APPDATA);
      privateDir(local);
    }
  }
  if (process.platform !== "win32") env.TMUX_TMPDIR = "/tmp";
  if (!isolated) {
    for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"])
      if (source[key]) env[key] = source[key];
  }
  switch (a.provider) {
    case "antigravity":
      if (isolated) {
        env.ANTIGRAVITY_GEMINI_DIR = privateDir(path.join(home, ".gemini"));
        env.ANTIGRAVITY_APP_DATA_DIR = privateDir(path.join(env.ANTIGRAVITY_GEMINI_DIR, "antigravity-cli"));
        env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
        env.ANTIGRAVITY_CREDENTIAL_SCOPE =
          "aihub-" + createHash("sha256").update(home).digest("hex").slice(0, 24);
      }
      break;
    case "codex":
      env.CODEX_HOME = path.join(home, ".codex");
      if (isolated) {
        privateDir(env.CODEX_HOME);
        const file = path.join(env.CODEX_HOME, "config.toml");
        try {
          writeFileSync(file, 'cli_auth_credentials_store = "file"\n', { flag: "wx", mode: 0o600 });
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        }
      }
      break;
    case "claude":
      if (isolated) env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
      break;
    case "grok":
      env.GROK_HOME = path.join(home, ".grok");
      break;
    case "muse":
      env.MUSE_AUTH_PATH = path.join(env.XDG_CONFIG_HOME, "muse", "auth.json");
      break;
  }
  if (a.mode === "key" && !localOnly) {
    const value = resolveApiKey(hub, a, source);
    if (!value) throw Error("Missing API key reference");
    env[keyNames[a.provider]] = value;
  }
  return env;
}

export function localAuthStatus(env, provider) {
  const file = provider === "grok" ? path.join(env.GROK_HOME, "auth.json") : env.MUSE_AUTH_PATH;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return "login-required";
    const data = JSON.parse(readFileSync(file, "utf8"));
    const entries = provider === "grok" ? Object.values(data) : [data?.providers?.meta];
    const set = (s) => typeof s === "string" && !!s.trim();
    if (
      entries.some(
        (x) =>
          x &&
          (set(x.access_token) ||
            set(x.refresh_token) ||
            (provider === "grok" && set(x.key) && x.expires_at)),
      )
    )
      return "file-present";
    if (entries.some((x) => x && (set(x.api_key) || set(x.key)))) return "api-login";
    return "login-required";
  } catch {
    return "login-required";
  }
}

export function withAccount(hub, a, fn, options) {
  return active.run({ hub, account: a, env: environment(hub, a, process.env, options) }, fn);
}
