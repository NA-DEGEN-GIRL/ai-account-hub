import { leaseAlive, ownerAlive } from "./locks.js";
import { createJournal } from "./jobs.js";
import { ensureHome } from "./private.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, lstatSync, chmodSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

export const providers = ["codex", "claude", "antigravity", "grok", "muse"];
export const purposes = ["chat", "image", "analysis", "video", "search"];
export const accountId = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,47}$/)
  .refine((s) => !/^(?:con|aux|prn|nul|com\d|lpt\d)$/.test(s), "Reserved account name");
export const accountInput = z
  .object({
    id: accountId,
    provider: z.enum(providers),
    mode: z.enum(["profile", "system", "key"]).default("profile"),
    priority: z.number().int().min(0).max(9999).default(100),
    enabled: z.boolean().default(true),
    keyRef: z
      .string()
      .regex(/^HUB_KEY_[A-Z0-9_]{1,72}$/)
      .optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (
      a.mode === "key" ? !a.keyRef || !["codex", "claude", "grok", "muse"].includes(a.provider) : !!a.keyRef
    )
      ctx.addIssue({
        code: "custom",
        message: "API keys require codex, claude, muse or grok and a HUB_KEY_* environment reference",
      });
  });
export const accountPatch = z
  .object({ enabled: z.boolean().optional(), priority: z.number().int().min(0).max(9999).optional() })
  .strict();
export const routeInput = z
  .object({ provider: z.enum(providers), purpose: z.enum(purposes), order: z.array(accountId).max(128) })
  .strict();
export const defaultHome = () =>
  path.resolve(process.env.AI_HUB_HOME || path.join(homedir(), ".local", "state", "ai-account-hub"));

export function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error("Unsafe state directory");
  if (process.platform !== "win32") {
    if (st.uid !== process.getuid()) throw Error("State directory must belong to current user");
    if (st.mode & 0o077) chmodSync(dir, 0o700);
  }
  return realpathSync(dir);
}

export function supports(a, purpose) {
  switch (purpose) {
    case "analysis":
      return a.provider === "codex" && a.mode !== "key";
    case "image":
      return a.provider === "codex";
    case "video":
      return ["grok", "muse"].includes(a.provider);
    case "search":
      return a.provider === "grok";
    case "chat":
      return true;
    default:
      return false;
  }
}

// Disabling a login must not silently switch traffic to paid API calls.
// A disabled key, however, should not block remaining login profiles.
function defaultGroup(compatible) {
  let login = Infinity,
    api = Infinity;
  for (const a of compatible) {
    if (a.mode !== "key") login = Math.min(login, a.priority);
    else if (a.enabled) api = Math.min(api, a.priority);
  }
  if (api < login) return "api";
  return login < Infinity ? "login" : null;
}

export class Hub {
  constructor(home = defaultHome()) {
    this.home = privateDir(ensureHome(home));
    this.activeRequests = new Set();
    this.draining = false;
    this.stopping = new AbortController();
    this.state = privateDir(path.join(this.home, "state"));
    this.profiles = privateDir(path.join(this.home, "profiles"));
    this.exchange = privateDir(path.join(this.home, "exchange"));
    this.db = new DatabaseSync(path.join(this.home, "hub.sqlite"));
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
    );
    this.db.exec(ddl);
    createJournal(this.db);
  }
  close() {
    this.db.close();
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  add(data) {
    const a = accountInput.parse(data);
    if (a.mode !== "system") privateDir(path.join(this.profiles, a.id));
    try {
      this.db
        .prepare("INSERT INTO account(id,provider,mode,priority,enabled,keyRef) VALUES(?,?,?,?,?,?)")
        .run(a.id, a.provider, a.mode, a.priority, +a.enabled, a.keyRef ?? null);
    } catch (e) {
      if (e.message.includes("UNIQUE"))
        throw Error("Account name, system login or key reference already registered");
      throw e;
    }
    return this.get(a.id);
  }
  get(id) {
    const row = this.db.prepare("SELECT * FROM account WHERE id=?").get(accountId.parse(id));
    if (!row) throw Error("Unknown account");
    return { ...row, enabled: !!row.enabled };
  }
  list() {
    return this.db
      .prepare("SELECT * FROM account ORDER BY priority,mode='key',id")
      .all()
      .map((row) => ({ ...row, enabled: !!row.enabled }));
  }
  update(id, patch) {
    const p = accountPatch.parse(patch);
    this.db
      .prepare("UPDATE account SET priority=coalesce(?,priority),enabled=coalesce(?,enabled) WHERE id=?")
      .run(p.priority ?? null, p.enabled === undefined ? null : +p.enabled, accountId.parse(id));
    return this.get(id);
  }
  recordProbe(id, status) {
    this.db.prepare("UPDATE account SET status=?,checkedAt=? WHERE id=?").run(status, Date.now(), id);
  }
  setAlias(id, alias) {
    this.get(id);
    const value = z
      .string()
      .trim()
      .max(50)
      .regex(/^[^\p{Cc}\p{Cf}]*$/u)
      .parse(alias);
    if (value) this.db.prepare("INSERT OR REPLACE INTO account_alias VALUES (?,?)").run(id, value);
    else this.db.prepare("DELETE FROM account_alias WHERE accountId=?").run(id);
  }
  markLoginChange(id) {
    this.db
      .prepare(
        "INSERT INTO login_revision VALUES(?,1) ON CONFLICT(accountId) DO UPDATE SET revision=revision+1",
      )
      .run(id);
  }
  clearLoginState(id) {
    this.transaction(() => {
      for (const table of ["limits", "limit_backoff", "cooldown"])
        this.db.prepare("DELETE FROM " + table + " WHERE accountId=?").run(id);
      this.db.prepare("UPDATE account SET status='unchecked',checkedAt=NULL WHERE id=?").run(id);
    });
  }
  setRoute(data) {
    const { provider, purpose, order } = routeInput.parse(data);
    return this.transaction(() => {
      if (new Set(order).size !== order.length) throw Error("Duplicate account in route");
      for (const id of order) {
        const a = this.get(id);
        if (a.provider !== provider || !supports(a, purpose)) throw Error("Incompatible account in route");
      }
      this.db.prepare("DELETE FROM route WHERE provider=? AND purpose=?").run(provider, purpose);
      if (order.length)
        this.db.prepare("INSERT INTO route VALUES(?,?,?)").run(provider, purpose, JSON.stringify(order));
      return { provider, purpose, order };
    });
  }
  routes() {
    return this.db
      .prepare("SELECT * FROM route ORDER BY provider,purpose")
      .all()
      .map((r) => ({ provider: r.provider, purpose: r.purpose, order: JSON.parse(r.ids) }));
  }
  defaultBilling(provider, accounts = this.list()) {
    const own = accounts.filter((a) => a.provider === provider);
    return Object.fromEntries(
      purposes
        .filter((purpose) => supports({ provider, mode: "profile" }, purpose))
        .map((purpose) => [purpose, defaultGroup(own.filter((a) => supports(a, purpose)))]),
    );
  }
  candidates(provider, purpose = "chat", account) {
    const route = this.db
      .prepare("SELECT ids FROM route WHERE provider=? AND purpose=?")
      .get(provider, purpose);
    const selected = account
      ? [this.get(account)]
      : route
        ? JSON.parse(route.ids).map((id) => this.get(id))
        : this.list();
    const compatible = selected.filter((a) => a.provider === provider && supports(a, purpose));
    let ready = compatible.filter((a) => a.enabled);
    // Mixed API/subscription billing is opt-in via an explicit purpose route.
    if (!account && !route && ready.length) {
      const useApi = defaultGroup(compatible) === "api";
      ready = ready.filter((a) => (a.mode === "key") === useApi);
      if (!ready.length)
        throw Error("No enabled login account. Select an explicit route to allow API billing.");
    }
    if (!ready.length) throw Error("No enabled, compatible account for " + provider + "/" + purpose);
    return ready;
  }
  limits(id) {
    const row = this.db.prepare("SELECT data FROM limits WHERE accountId=?").get(id);
    return row ? JSON.parse(row.data) : null;
  }
  cooling(id) {
    return (
      this.db.prepare("SELECT untilTime FROM cooldown WHERE accountId=?").get(id)?.untilTime > Date.now()
    );
  }
  cool(id, ms) {
    this.db.prepare("INSERT OR REPLACE INTO cooldown VALUES(?,?)").run(id, Date.now() + ms);
  }
  event(id, purpose, status, elapsed = 0) {
    this.db
      .prepare("INSERT INTO activity(accountId,purpose,status,elapsed,at) VALUES(?,?,?,?,?)")
      .run(id, purpose, status, elapsed, Date.now());
    this.db.prepare("DELETE FROM activity WHERE at<?").run(Date.now() - 90 * 86400000);
  }
  snapshot() {
    const since = Date.now() - 86400000;
    const stats = this.db
      .prepare(
        "SELECT accountId,count(*) calls,sum(status='ok') succeeded,sum(status='skipped') skipped FROM activity WHERE at>=? GROUP BY accountId",
      )
      .all(since);
    const leases = this.db
      .prepare(
        "SELECT pid,expires FROM lease WHERE name LIKE 'media:%' OR name LIKE 'session:%' OR name LIKE 'request:%' OR name LIKE 'auth:%'",
      )
      .all()
      .filter(leaseAlive).length;
    const inProgress = this.db
      .prepare("SELECT owner FROM job WHERE state='running' AND deadline>?")
      .all(Date.now())
      .filter(({ owner }) => ownerAlive(owner)).length;
    const running = Math.max(leases, inProgress, this.activeRequests.size);
    const jobs = this.db
      .prepare(
        "SELECT nonce,kind,accountId,state,started,finished,owner,deadline FROM job ORDER BY started DESC LIMIT 30",
      )
      .all()
      .map(({ owner, deadline, ...job }) =>
        job.state === "running" && (deadline <= Date.now() || !ownerAlive(owner))
          ? { ...job, state: "unknown" }
          : job,
      );
    const accounts = this.list();
    return {
      running,
      jobs,
      home: this.home,
      platform: process.platform,
      accounts: accounts.map((a) => ({ ...a, limits: this.limits(a.id), cooling: this.cooling(a.id) })),
      defaultBilling: Object.fromEntries(providers.map((p) => [p, this.defaultBilling(p, accounts)])),
      routes: this.routes(),
      stats,
      recent: this.db.prepare("SELECT * FROM activity ORDER BY sequence DESC LIMIT 40").all(),
      since,
    };
  }
}

const ddl = String.raw`
CREATE TABLE IF NOT EXISTS account(
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, mode TEXT NOT NULL, priority INTEGER NOT NULL,
  enabled INTEGER NOT NULL, keyRef TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'unchecked', checkedAt INTEGER
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS system_login ON account(provider) WHERE mode='system';
CREATE TABLE IF NOT EXISTS login_revision(accountId TEXT PRIMARY KEY REFERENCES account(id), revision INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS account_alias(accountId TEXT PRIMARY KEY REFERENCES account(id), alias TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS limits(accountId TEXT PRIMARY KEY REFERENCES account(id),data TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS limit_backoff(accountId TEXT PRIMARY KEY REFERENCES account(id),retryAfter INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pin(provider TEXT,session TEXT,accountId TEXT REFERENCES account(id),PRIMARY KEY(provider,session)) STRICT;
CREATE TABLE IF NOT EXISTS lease(name TEXT PRIMARY KEY,owner TEXT NOT NULL,pid INTEGER NOT NULL,expires INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS cooldown(accountId TEXT PRIMARY KEY REFERENCES account(id),untilTime INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS route(provider TEXT,purpose TEXT,ids TEXT NOT NULL,PRIMARY KEY(provider,purpose)) STRICT;
CREATE TABLE IF NOT EXISTS activity(sequence INTEGER PRIMARY KEY,accountId TEXT REFERENCES account(id),
  purpose TEXT NOT NULL,status TEXT NOT NULL,elapsed INTEGER NOT NULL,at INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS recent_activity ON activity(at);
`;
