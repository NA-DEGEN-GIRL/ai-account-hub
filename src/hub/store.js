import { BusyError, leaseAlive, ownerAlive } from "./locks.js";
import { aliasKey, localBaseUrl, localEffort, localModel, localModelAlias } from "./local-config.js";
import { createJournal } from "./jobs.js";
import { ensureHome } from "./private.js";
import { isPrivateKeyRef } from "./private-keys.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, lstatSync, chmodSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

export const cliProviders = ["codex", "claude", "antigravity", "grok", "muse"];
export const providers = [...cliProviders, "local"];
export const purposes = ["chat", "image", "analysis", "audio", "sound", "video", "search"];
export const accountId = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,47}$/)
  .refine((s) => !/^(?:con|aux|prn|nul|com\d|lpt\d)$/.test(s), "Reserved account name");
export const registrationId = z.string().regex(/^[0-9a-f]{32}$/);
export class RegistrationChangedError extends Error {
  constructor() {
    super("계정 등록 정보가 변경되었습니다. 새로고침한 뒤 다시 시도하세요.");
  }
}
const accountAlias = z
  .string()
  .trim()
  .max(50)
  .regex(/^[^\p{Cc}\p{Cf}]*$/u);
const namesInput = z
  .object({
    alias: accountAlias.optional(),
    callId: accountId.optional(),
    expectedAlias: accountAlias.optional(),
    expectedCallId: accountId.optional(),
    expectedRegistration: registrationId.optional(),
  })
  .strict()
  .refine((names) => names.alias !== undefined || names.callId !== undefined, "Provide an alias or call ID");
export const accountInput = z
  .object({
    id: accountId,
    alias: accountAlias.optional(),
    provider: z.enum(providers),
    mode: z.enum(["profile", "system", "key", "local"]).default("profile"),
    baseUrl: localBaseUrl.optional(),
    model: localModel.optional(),
    modelAlias: localModelAlias.optional(),
    effort: localEffort.nullish(),
    priority: z.number().int().min(0).max(9999).default(100),
    enabled: z.boolean().default(true),
    keyRef: z
      .string()
      .regex(/^HUB_KEY_[A-Z0-9_]{1,72}$/)
      .optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    const local = a.provider === "local";
    if (!local && a.modelAlias !== undefined)
      ctx.addIssue({ code: "custom", path: ["modelAlias"], message: "Local models only" });
    if (!local && a.effort !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["effort"],
        message: "Use model defaults for CLI accounts",
      });
    if (local !== (a.mode === "local") || local !== !!a.baseUrl || local !== !!a.model)
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "Local models require local mode, a loopback /v1 URL and a model ID",
      });
    if (
      a.mode === "key" ? !a.keyRef || !["codex", "claude", "grok", "muse"].includes(a.provider) : !!a.keyRef
    )
      ctx.addIssue({
        code: "custom",
        message: "API keys require codex, claude, muse or grok and a HUB_KEY_* environment reference",
      });
  });
export const accountPatch = z.strictObject({
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(9999).optional(),
  baseUrl: localBaseUrl.optional(),
  model: localModel.optional(),
  modelAlias: localModelAlias.optional(),
  effort: localEffort.nullish(),
});
export const routeInput = z
  .object({
    provider: z.enum(providers),
    purpose: z.enum(purposes),
    order: z.array(accountId).max(128),
    excludeAll: z.boolean().optional(),
  })
  .strict()
  .refine(
    (r) =>
      !r.excludeAll || (!r.order.length && supports({ provider: r.provider, mode: "profile" }, r.purpose)),
  );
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
    case "audio":
      return ["codex", "antigravity"].includes(a.provider) && ["profile", "system"].includes(a.mode);
    case "sound":
    case "analysis":
      return a.provider === "codex" && ["profile", "system"].includes(a.mode);
    case "image":
      return (
        a.provider === "codex" || (a.provider === "antigravity" && ["profile", "system"].includes(a.mode))
      );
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

// Only selection exhaustion is safe to distinguish from an exception thrown
// by the provider, the database, or a cancelled request.
export class NoAvailableAccount extends Error {
  constructor(provider, message, options) {
    super(message, options);
    this.provider = provider;
  }
}

// Disabling a login must not silently switch traffic to paid API calls.
// A disabled key, however, should not block remaining login profiles.
function defaultGroup(compatible) {
  if (compatible[0]?.mode === "local") return "local";
  let login = Infinity,
    api = Infinity;
  for (const a of compatible) {
    if (a.mode !== "key") login = Math.min(login, a.priority);
    else if (a.enabled) api = Math.min(api, a.priority);
  }
  if (api < login) return "api";
  return login < Infinity ? "login" : null;
}

const selectAccounts =
  "SELECT a.*, l.baseUrl, l.model, e.effort, n.modelAlias FROM account a LEFT JOIN local_endpoint l ON l.accountId=a.id " +
  "LEFT JOIN local_effort e ON e.accountId=l.accountId LEFT JOIN local_model_alias n ON n.accountId=l.accountId";
function readAccount({ baseUrl, model, effort, modelAlias, ...row }) {
  const account = { ...row, enabled: !!row.enabled };
  return row.mode === "local" ? { ...account, baseUrl, model, effort, modelAlias: modelAlias ?? "" } : account;
}

export class ModelAliasConflict extends Error {
  constructor() {
    super("다른 모델의 ID나 모델 호출명과 겹칩니다. 다른 호출명을 입력하세요.");
  }
}

export class Hub {
  constructor(home = defaultHome()) {
    this.home = privateDir(ensureHome(home));
    // Keep the spelling used by existing journals. Native file APIs expand
    // Windows 8.3 ancestors, so capture the equivalent trusted root once.
    this.canonicalHome = process.platform === "win32" ? realpathSync.native(this.home) : this.home;
    this.activeRequests = new Set();
    this.chats = new Map();
    this.stopping = new AbortController();
    this.stopping.signal.addEventListener("abort", () => this.closeChats(), { once: true });
    this.draining = false;
    this.state = privateDir(path.join(this.home, "state"));
    this.profiles = privateDir(path.join(this.home, "profiles"));
    this.exchange = privateDir(path.join(this.home, "exchange"));
    this.db = new DatabaseSync(path.join(this.home, "hub.sqlite"));
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
    );
    this.db.exec(ddl);
    createJournal(this.db);
    // Pin the owner setting for the lifetime of this service. Changing it
    // cannot silently grant a live chat broader access on its next turn.
    this.workspaceExecution = this.readWorkspaceExecution();
  }
  readWorkspaceExecution() {
    return this.db.prepare("SELECT mode FROM workspace_execution WHERE id=1").get()?.mode ?? "sandbox";
  }
  setWorkspaceExecution(mode) {
    if (!["sandbox", "host"].includes(mode)) throw Error("Choose sandbox or host");
    this.db.prepare("INSERT OR REPLACE INTO workspace_execution VALUES (1,?)").run(mode);
  }
  closeChats() {
    for (const session of this.chats.values()) session.stream.close();
  }
  close() {
    this.closeChats();
    this.db.close();
  }
  #writing = false;
  transaction(fn) {
    // A settings transfer holds one write lock across the preview check and
    // the existing route/default editors. Keep inner rollbacks local.
    const nested = this.#writing;
    this.db.exec(nested ? "SAVEPOINT hub_edit" : "BEGIN IMMEDIATE");
    this.#writing = true;
    try {
      const value = fn();
      this.db.exec(nested ? "RELEASE hub_edit" : "COMMIT");
      return value;
    } catch (e) {
      this.db.exec(nested ? "ROLLBACK TO hub_edit; RELEASE hub_edit" : "ROLLBACK");
      throw e;
    } finally {
      this.#writing = nested;
    }
  }
  add(data, { initialize, privateKey = false } = {}) {
    const a = accountInput.parse(data);
    if (isPrivateKeyRef(a.keyRef) && !privateKey) throw Error("Reserved private key reference");
    try {
      return this.transaction(() => {
        this.db
          .prepare("INSERT INTO account(id,provider,mode,priority,enabled,keyRef) VALUES(?,?,?,?,?,?)")
          .run(a.id, a.provider, a.mode, a.priority, +a.enabled, a.keyRef ?? null);
        if (a.mode === "local") {
          this.db.prepare("INSERT INTO local_endpoint VALUES(?,?,?)").run(a.id, a.baseUrl, a.model);
          this.#saveModelAlias(a.id, a.model, a.modelAlias);
        }
        if (a.effort) this.db.prepare("INSERT INTO local_effort VALUES(?,?)").run(a.id, a.effort);
        if (a.alias) this.#saveAlias(a.id, a.alias);
        // A transfer initializes a brand-new directory exclusively, before the
        // row becomes visible to another connection. Never reuse an orphan.
        if (initialize) initialize(a);
        if (a.mode === "profile" || a.mode === "key") privateDir(path.join(this.profiles, a.id));
        return this.get(a.id);
      });
    } catch (e) {
      if (e.message.includes("UNIQUE"))
        throw Error("Account name, system login or key reference already registered");
      throw e;
    }
  }
  get(id) {
    const row = this.db
      .prepare(selectAccounts + " WHERE a.id=? AND a.mode!='archived'")
      .get(accountId.parse(id));
    if (!row) throw Error("Unknown account");
    return readAccount(row);
  }
  list() {
    return this.db
      .prepare(selectAccounts + " WHERE a.mode!='archived' ORDER BY a.priority,a.mode='key',a.id")
      .all()
      .map(readAccount);
  }
  registration(id) {
    return this.db
      .prepare("SELECT registration FROM account_registration WHERE accountId=?")
      .get(accountId.parse(id))?.registration;
  }
  // Reused account IDs must not inherit actions from an older dashboard.
  // Call under a write transaction or lifecycle lease for mutations.
  assertRegistration(id, expected) {
    if (expected === undefined) return; // CLI and older clients have no snapshot.
    if (registrationId.parse(expected) !== this.registration(id)) throw new RegistrationChangedError();
  }
  #saveModelAlias(id, model, name) {
    // One public shortcut may cover several hosts serving the same exact model.
    // Reserve disabled registrations too, so enabling one cannot redirect a name.
    for (const other of this.list()) {
      if (other.provider !== "local" || other.id === id || other.model === model) continue;
      if ((name && aliasKey(name) === aliasKey(other.model)) ||
          (other.modelAlias && (aliasKey(other.modelAlias) === aliasKey(model) ||
            (name && aliasKey(other.modelAlias) === aliasKey(name)))))
        throw new ModelAliasConflict();
    }
    if (name) this.db.prepare("INSERT OR REPLACE INTO local_model_alias VALUES(?,?)").run(id, name);
    else this.db.prepare("DELETE FROM local_model_alias WHERE accountId=?").run(id);
  }
  update(id, patch, expectedRegistration) {
    const p = accountPatch.parse(patch);
    return this.transaction(() => {
      this.assertRegistration(id, expectedRegistration);
      const a = this.get(id);
      if (p.baseUrl !== undefined || p.model !== undefined || p.effort !== undefined || p.modelAlias !== undefined) {
        if (a.mode !== "local") throw Error("Incompatible account for local model");
        const baseUrl = p.baseUrl ?? a.baseUrl;
        const model = p.model ?? a.model;
        const changedEndpoint = baseUrl !== a.baseUrl || model !== a.model;
        const modelAlias = p.modelAlias ?? (model !== a.model ? "" : a.modelAlias);
        if (model !== a.model || modelAlias !== a.modelAlias) this.#saveModelAlias(id, model, modelAlias);
        // A different server or model may not support the previous selection.
        const effort = p.effort === undefined ? (changedEndpoint ? null : a.effort) : p.effort;
        if (changedEndpoint || effort !== a.effort) {
          // A probe or chat must stay on the endpoint it started with. The write
          // transaction also keeps new leases out until both changes commit.
          const leases = this.db
            .prepare("SELECT pid,expires FROM lease WHERE name IN (?,?) OR name GLOB ?")
            .all("auth:" + id, "probe:" + id, "use:" + id + ":*");
          if (leases.some(leaseAlive)) throw new BusyError("Local model in use");
          this.db
            .prepare("UPDATE local_endpoint SET baseUrl=?,model=? WHERE accountId=?")
            .run(baseUrl, model, id);
          if (effort !== a.effort) {
            if (effort === null) this.db.prepare("DELETE FROM local_effort WHERE accountId=?").run(id);
            else this.db.prepare("INSERT OR REPLACE INTO local_effort VALUES(?,?)").run(id, effort);
          }
          if (changedEndpoint) this.clearLoginState(id);
          this.markLoginChange(id);
        }
      }
      this.db
        .prepare("UPDATE account SET priority=coalesce(?,priority),enabled=coalesce(?,enabled) WHERE id=?")
        .run(p.priority ?? null, p.enabled === undefined ? null : +p.enabled, id);
      return this.get(id);
    });
  }
  recordProbe(id, status) {
    this.db.prepare("UPDATE account SET status=?,checkedAt=? WHERE id=?").run(status, Date.now(), id);
  }
  // Keep profiles, routes, session pins and history keyed by the original account.id.
  // Previously used call IDs always resolve directly to that same account.
  resolveId(value) {
    const name = accountId.parse(value);
    return (
      this.db.prepare("SELECT accountId FROM account_call_id WHERE callId=?").get(name)?.accountId ?? name
    );
  }
  callId(id) {
    const row = this.db
      .prepare("SELECT callId FROM account_call_id WHERE accountId=? AND active=1")
      .get(accountId.parse(id));
    return row?.callId ?? id;
  }
  callIds() {
    return new Map(
      this.db
        .prepare("SELECT accountId,callId FROM account_call_id WHERE active=1")
        .all()
        .map((r) => [r.accountId, r.callId]),
    );
  }
  #saveAlias(id, value) {
    if (value) this.db.prepare("INSERT OR REPLACE INTO account_alias VALUES (?,?)").run(id, value);
    else this.db.prepare("DELETE FROM account_alias WHERE accountId=?").run(id);
  }
  setAlias(id, alias, expectedRegistration) {
    this.setNames(id, { alias, expectedRegistration });
  }
  setNames(id, input) {
    const { alias, callId, expectedAlias, expectedCallId, expectedRegistration } = namesInput.parse(input);
    this.transaction(() => {
      this.assertRegistration(id, expectedRegistration);
      this.get(id);
      const current = this.callId(id);
      const label = this.db.prepare("SELECT alias FROM account_alias WHERE accountId=?").get(id)?.alias ?? "";
      if (
        (expectedCallId !== undefined && expectedCallId !== current) ||
        (expectedAlias !== undefined && expectedAlias !== label)
      )
        throw Error("Account names changed. Reload and try again.");
      if (alias !== undefined && alias !== label) this.#saveAlias(id, alias);
      if (callId === undefined || callId === current) return;
      this.db.prepare("UPDATE account_call_id SET active=0 WHERE accountId=? AND active=1").run(id);
      if (callId === id) return;
      const result = this.db
        .prepare(
          "INSERT INTO account_call_id(callId,accountId,active) VALUES(?,?,1) " +
            "ON CONFLICT(callId) DO UPDATE SET active=1 WHERE accountId=excluded.accountId",
        )
        .run(callId, id);
      if (!result.changes) throw Error("Account name already registered");
    });
  }
  loginRevision(id) {
    return this.db.prepare("SELECT revision FROM login_revision WHERE accountId=?").get(id)?.revision ?? 0;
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
    const { provider, purpose, order, excludeAll } = routeInput.parse(data);
    return this.transaction(() => {
      if (new Set(order).size !== order.length) throw Error("Duplicate account in route");
      for (const id of order) {
        const a = this.get(id);
        if (a.provider !== provider || !supports(a, purpose)) throw Error("Incompatible account in route");
      }
      this.db.prepare("DELETE FROM route WHERE provider=? AND purpose=?").run(provider, purpose);
      // The CLI and existing clients use [] to reset. Only an explicit opt-out
      // persists an empty route, which selects no accounts for automatic calls.
      if (order.length || excludeAll)
        this.db.prepare("INSERT INTO route VALUES(?,?,?)").run(provider, purpose, JSON.stringify(order));
      return { provider, purpose, order };
    });
  }
  routes() {
    return this.db
      .prepare("SELECT * FROM route ORDER BY provider,purpose")
      .all()
      .map((r) => ({
        provider: r.provider,
        purpose: r.purpose,
        order: JSON.parse(r.ids),
      }));
  }
  defaultBilling(provider, accounts = this.list()) {
    const own = accounts.filter((a) => a.provider === provider);
    const groupFor = (purpose) => defaultGroup(own.filter((a) => supports(a, purpose)));
    return Object.fromEntries(
      purposes
        .filter((purpose) => supports({ provider, mode: "profile" }, purpose))
        .map((purpose) => [purpose, groupFor(purpose)]),
    );
  }
  candidates(provider, purpose = "chat", account, { grokFallback = false } = {}) {
    const route = this.db
      .prepare("SELECT ids FROM route WHERE provider=? AND purpose=?")
      .get(provider, purpose);
    if (!account && route?.ids === "[]") {
      if (purpose === "analysis")
        throw new NoAvailableAccount(
          provider,
          "All analysis accounts excluded. Add a Codex login to the order or reset it to automatic.",
        );
      throw new NoAvailableAccount(
        provider,
        "All accounts excluded from automatic routing for " + provider + "/" + purpose +
          ". Add an account to this order or reset it to automatic.",
      );
    }
    const selected = account
      ? [this.get(account)]
      : route
        ? JSON.parse(route.ids).map((id) => this.get(id))
        : this.list();
    const compatible = selected.filter((a) => a.provider === provider && supports(a, purpose));
    if (purpose === "analysis" && !compatible.length)
      throw new NoAvailableAccount(provider, "Video analysis requires a Codex login");
    if (purpose === "audio" && !compatible.length)
      throw new NoAvailableAccount(provider, "Audio understanding requires a login for the selected provider");
    if (purpose === "sound" && !compatible.length)
      throw new NoAvailableAccount(provider, "Sound requires a Codex login with the official Sound plugin");
    let ready = compatible.filter((a) => a.enabled);
    // An implicit provider switch must never opt into key billing. Filter
    // before applying defaultGroup, even if a key normally ranks first.
    if (grokFallback && !route && !account && ready.some((a) => a.mode === "key")) {
      const logins = ready.filter((a) => a.mode !== "key");
      if (logins.length) return logins;
      throw new NoAvailableAccount(
        provider,
        "Automatic fallback to a Grok API key requires an explicit Grok video account order. No Grok request submitted.",
      );
    }
    // Mixed API/subscription billing is opt-in via an explicit purpose route.
    if (!account && !route && ready.length) {
      const useApi = defaultGroup(compatible) === "api";
      ready = ready.filter((a) => (a.mode === "key") === useApi);
      if (!ready.length)
        throw new NoAvailableAccount(
          provider,
          "No enabled login account. Select an explicit route to allow API billing.",
        );
    }
    if (!ready.length)
      throw new NoAvailableAccount(
        provider,
        "No enabled, compatible account for " + provider + "/" + purpose,
      );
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
        "SELECT pid,expires FROM lease WHERE name LIKE 'media:%' OR name LIKE 'session:%' OR name LIKE 'request:%' OR name LIKE 'auth:%' OR name LIKE 'cli-update:%'",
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
      workspaceExecution: this.workspaceExecution,
      accounts: accounts.map((a) => ({
        ...a,
        limits: this.limits(a.id),
        cooling: this.cooling(a.id),
      })),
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
CREATE TABLE IF NOT EXISTS local_endpoint(
  accountId TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  baseUrl TEXT NOT NULL, model TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS local_effort(
  accountId TEXT PRIMARY KEY REFERENCES local_endpoint(accountId) ON DELETE CASCADE, effort TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS local_model_alias(
  accountId TEXT PRIMARY KEY REFERENCES local_endpoint(accountId) ON DELETE CASCADE, modelAlias TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS account_registration(
  accountId TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE, registration TEXT NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS assign_registration AFTER INSERT ON account
BEGIN INSERT INTO account_registration VALUES(NEW.id,lower(hex(randomblob(16)))); END;
INSERT OR IGNORE INTO account_registration SELECT id,lower(hex(randomblob(16))) FROM account
 WHERE NOT EXISTS (SELECT 1 FROM account_registration WHERE accountId=account.id);
CREATE TABLE IF NOT EXISTS archived_video(nonce TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES account(id)) STRICT;
CREATE TABLE IF NOT EXISTS login_revision(accountId TEXT PRIMARY KEY REFERENCES account(id), revision INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS account_alias(accountId TEXT PRIMARY KEY REFERENCES account(id), alias TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS account_call_id(
  callId TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES account(id), active INTEGER NOT NULL CHECK(active IN (0,1))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS current_call_id ON account_call_id(accountId) WHERE active=1;
-- Enforce a shared namespace even if an older client registers an account.
CREATE TRIGGER IF NOT EXISTS reserve_call_id BEFORE INSERT ON account
WHEN EXISTS(SELECT 1 FROM account_call_id WHERE callId=NEW.id)
BEGIN SELECT RAISE(ABORT, 'Account name already registered'); END;
CREATE TRIGGER IF NOT EXISTS reserve_account_id BEFORE INSERT ON account_call_id
WHEN EXISTS(SELECT 1 FROM account WHERE id=NEW.callId)
BEGIN SELECT RAISE(ABORT, 'Account name already registered'); END;
CREATE TABLE IF NOT EXISTS limits(accountId TEXT PRIMARY KEY REFERENCES account(id),data TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS limit_backoff(accountId TEXT PRIMARY KEY REFERENCES account(id),retryAfter INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pin(provider TEXT,session TEXT,accountId TEXT REFERENCES account(id),PRIMARY KEY(provider,session)) STRICT;
CREATE TABLE IF NOT EXISTS lease(name TEXT PRIMARY KEY,owner TEXT NOT NULL,pid INTEGER NOT NULL,expires INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS cooldown(accountId TEXT PRIMARY KEY REFERENCES account(id),untilTime INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS route(provider TEXT,purpose TEXT,ids TEXT NOT NULL,PRIMARY KEY(provider,purpose)) STRICT;
-- Older versions allowed keys on explicit analysis routes. Keep login order
-- and retain a key-only route as [] so it cannot activate an unrelated login.
UPDATE route SET ids = (
  SELECT json_group_array(entry.value ORDER BY entry.key)
  FROM json_each(route.ids) AS entry JOIN account AS a ON a.id=entry.value
  WHERE a.provider='codex' AND a.mode IN ('profile','system')
) WHERE provider='codex' AND purpose='analysis' AND EXISTS (
  SELECT 1 FROM json_each(route.ids) AS entry JOIN account AS a ON a.id=entry.value WHERE a.mode='key'
);
CREATE TABLE IF NOT EXISTS workspace_execution(
  id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('sandbox','host'))
) STRICT;
CREATE TABLE IF NOT EXISTS model_defaults(provider TEXT PRIMARY KEY, revision INTEGER NOT NULL, settings TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS model_catalog(provider TEXT PRIMARY KEY, catalog TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS activity(sequence INTEGER PRIMARY KEY,accountId TEXT REFERENCES account(id),
  purpose TEXT NOT NULL,status TEXT NOT NULL,elapsed INTEGER NOT NULL,at INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS recent_activity ON activity(at);

-- Legacy request files have no registration stamp. Keep the earliest proof
-- for this registration before probes replace checkedAt or activity expires.
CREATE TABLE IF NOT EXISTS account_registration_seen(
  accountId TEXT PRIMARY KEY REFERENCES account_registration(accountId) ON DELETE CASCADE,
  at INTEGER NOT NULL CHECK(at>0)
) STRICT;
CREATE TRIGGER IF NOT EXISTS remember_registration AFTER INSERT ON account_registration
BEGIN
  INSERT INTO account_registration_seen VALUES(NEW.accountId,CAST(round(unixepoch('subsec')*1000) AS INTEGER));
END;
WITH migration(t) AS (SELECT CAST(round(unixepoch('subsec')*1000) AS INTEGER))
INSERT INTO account_registration_seen(accountId,at)
SELECT a.id,min(t,CASE WHEN a.checkedAt>0 THEN a.checkedAt ELSE t END,
  coalesce((SELECT min(at) FROM activity WHERE accountId=a.id AND at>0),t))
FROM account a CROSS JOIN migration
WHERE NOT EXISTS(SELECT 1 FROM account_registration_seen s WHERE s.accountId=a.id);
`;
