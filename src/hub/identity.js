import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { findExecutable, runCommand } from "../process.js";
import { PROVIDERS } from "../providers.js";
import { current, withAccount } from "./context.js";

// Only display an address from a specific identity field. Never forward the
// provider's full response, diagnostics, credential data or opaque account IDs.
function email(value) {
  if (typeof value !== "string" || value.length > 254) return null;
  return /^[\p{L}\p{N}._%+'-]{1,64}@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u.test(value) ? value : null;
}

const present = (value) => typeof value === "string" && value.trim().length > 0;

async function localLogin(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) return null;
  return JSON.parse(await readFile(file, "utf8"));
}

async function codexEmail(env) {
  const login = await localLogin(path.join(env.CODEX_HOME, "auth.json"));
  if (login?.auth_mode !== "chatgpt") return null;
  const tokens = login.tokens;
  if (!present(tokens?.access_token) && !present(tokens?.refresh_token)) return null;
  const parts = tokens.id_token?.split(".");
  if (parts?.length !== 3 || !/^[\w-]+$/.test(parts[1])) return null;
  // An unverified, display-only ID token claim. Never use it to authenticate,
  // check login status, choose an account, or decide routing.
  return email(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))?.email);
}

// Windows can cold-start an npm shim and its runtime under a busy desktop.
export const identityTimeoutMs = process.platform === "win32" ? 25000 : 12000;
const statusArgs = {
  claude: ["auth", "status", "--json"],
  antigravity: ["--no-server", "login", "--status"],
  // auth.json can contain multiple different users. Ask the CLI which is active.
  grok: ["whoami", "--format", "json"],
};

async function identity(hub, a, signal) {
  const { env } = current();
  if (a.provider === "codex") return codexEmail(env);
  if (a.provider === "muse") {
    const login = (await localLogin(env.MUSE_AUTH_PATH))?.providers?.meta;
    return present(login?.access_token) || present(login?.refresh_token) ? email(login.user_email) : null;
  }
  const command = PROVIDERS[a.provider]?.executable;
  const args = statusArgs[a.provider];
  if (!args || !command || !findExecutable(command)) return null;
  const result = await runCommand(command, args, {
    cwd: hub.state,
    allowFailure: true,
    signal,
    timeoutMs: identityTimeoutMs,
    killTree: true,
  });
  if (result.code !== 0) return null;
  if (a.provider === "antigravity") {
    return email(/^Signed in as (\S+)(?: \(Google [^\r\n]+\)\.?)?$/im.exec(result.stdout)?.[1]);
  }
  const info = JSON.parse(result.stdout);
  if (a.provider === "grok") return info?.isAuthenticated === true ? email(info.userInfo?.email) : null;
  if (info?.loggedIn !== true || /api.?key/i.test(info.authMethod || "") || info.apiKeySource) return null;
  return email(info.email);
}

export async function readIdentity(hub, a, signal) {
  signal?.throwIfAborted();
  if (a.mode === "key" || a.mode === "local") return null;
  let value = null;
  try {
    value = await withAccount(hub, a, () => identity(hub, a, signal));
  } catch {
    // Parse errors and CLI failures can contain raw credentials. Fail closed.
  }
  signal?.throwIfAborted();
  return value;
}
