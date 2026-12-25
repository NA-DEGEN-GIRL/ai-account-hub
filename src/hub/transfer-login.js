import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, lstatSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { probeUnderLock } from "./accounts.js";
import { identityTimeoutMs, readIdentity } from "./identity.js";
import { privateDir } from "./store.js";

// This is a one-time file-login migration between two trusted personal hosts.
// Only the active first-party login goes over SSH, never a CLI home or keyring.
const field = z.string().min(1).max(65536);
const account = z.object({
  accountUuid: z.string().uuid(),
  organizationUuid: z.string().uuid(),
  emailAddress: z.string().max(254),
});
const codex = z.object({
  auth_mode: z.literal("chatgpt"),
  OPENAI_API_KEY: z.null().optional(),
  tokens: z.object({ id_token: field, access_token: field, refresh_token: field, account_id: field }),
  last_refresh: z.string().max(100).optional(),
});
const claude = z.object({
  claudeAiOauth: z.object({
    accessToken: field,
    refreshToken: field,
    expiresAt: z.number().positive(),
    scopes: z.array(z.string().max(128)).max(64),
    subscriptionType: z.string().max(128).nullish(),
    rateLimitTier: z.string().max(128).nullish(),
  }),
  oauthAccount: account,
});
export function fingerprint(...items) {
  return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}
export const emailKey = (provider, email) =>
  email ? fingerprint(provider, email.trim().toLowerCase()) : null;
function location(hub, a) {
  if (!["claude", "codex"].includes(a.provider) || a.mode === "key") throw Error("Unsupported login");
  const home = a.mode === "system" ? homedir() : path.join(hub.profiles, a.id);
  const dir = path.join(home, "." + a.provider);
  for (const folder of [home, dir]) if (!lstatSync(folder).isDirectory()) throw Error("Invalid profile");
  return {
    file: path.join(dir, a.provider === "codex" ? "auth.json" : ".credentials.json"),
    config: path.join(a.mode === "system" ? home : dir, ".claude.json"),
  };
}
function regular(file, limit = 1024 * 1024) {
  const s = lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.size > limit || !s.size) throw Error("Invalid login file");
  return file;
}
function read(file, limit) {
  return JSON.parse(readFileSync(regular(file, limit), "utf8"));
}
function owner(provider, data) {
  if (provider === "codex") {
    const { account_id, id_token } = data.tokens;
    const claims = JSON.parse(Buffer.from(id_token.split(".")[1], "base64url").toString("utf8"));
    if (!account_id || !claims.sub || !claims.email) throw Error("Unknown login");
    return { key: emailKey(provider, claims.email), subject: fingerprint(provider, account_id, claims.sub) };
  }
  const info = account.parse(data.oauthAccount);
  return {
    key: emailKey(provider, info.emailAddress),
    subject: fingerprint(provider, info.organizationUuid, info.accountUuid),
  };
}
// An email is only a conservative duplicate veto. Never use it alone to put
// an existing account on an imported route, or as evidence of authorization.
export function loginDescriptor(hub, a, key) {
  try {
    const { file, config } = location(hub, a);
    const raw = read(file);
    if (a.provider === "claude") raw.oauthAccount = read(config, 8 * 1024 * 1024).oauthAccount;
    const identity = owner(a.provider, raw);
    const portable = (a.provider === "codex" ? codex : claude).safeParse(raw).success;
    if (key && identity.key === key) return { portable, subject: identity.subject };
  } catch {}
  return { portable: false, subject: null };
}
function normalized(a, data, expected) {
  const login = (a.provider === "codex" ? codex : claude).parse(data);
  const { key, subject } = owner(a.provider, login);
  if (!subject || subject !== expected.subject || key !== expected.key) throw Error("Login changed");
  return login;
}
export function selectedLogin(hub, a, expected) {
  const { file, config } = location(hub, a);
  const raw = read(file);
  if (a.provider === "claude") raw.oauthAccount = read(config, 8 * 1024 * 1024).oauthAccount;
  return normalized(a, raw, expected);
}

// The receiving profile is already registered, locked and disabled. Even a
// process interruption cannot leave an unregistered, routable login behind.
export async function installLogin(hub, a, data, expected) {
  if (a.mode !== "profile" || a.enabled || !["claude", "codex"].includes(a.provider))
    throw Error("Invalid destination");
  const login = normalized(a, data, expected);
  const folder = path.join(hub.profiles, a.id, "." + a.provider);
  privateDir(folder);
  const { file, config } = location(hub, a);
  const created = [];
  function save(name, value) {
    const fd = openSync(name, "wx", 0o600);
    created.push(name);
    try {
      writeFileSync(fd, value);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  try {
    if (a.provider === "codex") {
      save(path.join(folder, "config.toml"), 'cli_auth_credentials_store = "file"\n');
      save(file, JSON.stringify(login));
    } else {
      save(config, JSON.stringify({ oauthAccount: login.oauthAccount }));
      save(file, JSON.stringify({ claudeAiOauth: login.claudeAiOauth }));
    }
    // Allow both the 25 s status probe and the subsequent identity lookup.
    const signal = AbortSignal.any([hub.stopping.signal, AbortSignal.timeout(33000 + identityTimeoutMs)]);
    const status = await probeUnderLock(hub, a, "chat", signal);
    const key = emailKey(a.provider, await readIdentity(hub, a, signal));
    if (
      status !== "ready" ||
      key !== expected.key ||
      loginDescriptor(hub, a, key).subject !== expected.subject
    )
      throw Error("Unverified login");
  } catch {
    for (const name of created.reverse()) {
      try {
        unlinkSync(name);
      } catch (e) {
        if (e.code !== "ENOENT") throw Error("Cleanup failed");
      }
    }
    return false;
  }
  return true;
}
