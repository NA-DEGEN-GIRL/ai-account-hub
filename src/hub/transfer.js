import { mkdirSync, readdirSync, rmdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readIdentity } from "./identity.js";
import { accountId, accountInput, providers } from "./store.js";
import { acquire, serialized, withStableLogin, withCliUse } from "./locks.js";
import { emailKey, fingerprint, installLogin, loginDescriptor, selectedLogin } from "./transfer-login.js";
import { snapshotTransferSettings, applyTransferSettings } from "./transfer-settings.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const options = z.strictObject({
  names: z.boolean(),
  credentials: z.boolean(),
  routes: z.boolean(),
  defaults: z.boolean(),
});
export const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview") }),
  z.strictObject({
    action: z.literal("apply"),
    stamp: digest,
    ids: z
      .array(accountId)
      .min(1)
      .max(64)
      .refine((ids) => new Set(ids).size === ids.length),
    options,
  }),
]);

export class TransferError extends Error {}
function check(value) {
  if (!value) throw new TransferError("changed");
}
function reserved(hub) {
  return [
    ...new Set([
      ...hub.db
        .prepare("SELECT id FROM account")
        .all()
        .map((a) => a.id),
      ...hub.db
        .prepare("SELECT callId FROM account_call_id")
        .all()
        .map((a) => a.callId),
      ...readdirSync(hub.profiles)
        .map((id) => id.toLowerCase())
        .filter((id) => accountId.safeParse(id).success),
    ]),
  ].sort();
}
function settingsState(hub) {
  return fingerprint(
    hub.routes(),
    hub.db.prepare("SELECT provider,revision FROM model_defaults ORDER BY provider").all(),
  );
}
function state(hub) {
  return fingerprint(
    hub.home,
    reserved(hub),
    settingsState(hub),
    hub.db.prepare("SELECT id,provider,mode,priority,enabled FROM account ORDER BY id").all(),
    hub.db.prepare("SELECT * FROM account_registration ORDER BY accountId").all(),
    hub.db.prepare("SELECT * FROM account_alias ORDER BY accountId").all(),
    hub.db.prepare("SELECT * FROM account_call_id ORDER BY callId").all(),
    hub.db.prepare("SELECT * FROM login_revision ORDER BY accountId").all(),
  );
}
function pending(hub) {
  if (!hub.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transfer_pending'").get())
    return new Map();
  return new Map(
    hub.db
      .prepare(
        "SELECT p.* FROM transfer_pending p LEFT JOIN login_revision r ON p.accountId=r.accountId WHERE r.revision IS NULL",
      )
      .all()
      .map((row) => [row.accountId, row.identityHash]),
  );
}
export async function inventory(hub, source = false) {
  const prior = state(hub);
  const waiting = source ? new Map() : pending(hub);
  const aliases = new Map(
    hub.db
      .prepare("SELECT * FROM account_alias")
      .all()
      .map((row) => [row.accountId, row.alias]),
  );
  const accounts = await Promise.all(
    hub.list().map(async (a) => {
      let identity = null,
        busy = false;
      if (a.mode !== "key") {
        const signal = AbortSignal.timeout(20000);
        try {
          identity = await withStableLogin(hub, a, () =>
            serialized(hub, "probe:" + a.id, signal, () => readIdentity(hub, a, signal), 2500),
          );
        } catch {
          busy = true;
        }
      }
      const key = emailKey(a.provider, identity);
      const { portable, subject } = key ? loginDescriptor(hub, a, key) : { portable: false, subject: null };
      const row = {
        id: a.id,
        callId: hub.callId(a.id),
        provider: a.provider,
        mode: a.mode,
        busy,
        key: key ?? waiting.get(a.id) ?? null,
        subject,
      };
      return source
        ? { ...row, identity, portable, alias: aliases.get(a.id) ?? "", enabled: a.enabled }
        : row;
    }),
  );
  check(prior === state(hub));
  const blocked = providers.filter((provider) => billingConflict(hub, provider));
  return { version: 1, revision: prior, accounts, blocked, reserved: reserved(hub) };
}
function billingConflict(hub, provider) {
  const before = hub.defaultBilling(provider);
  const after = hub.defaultBilling(provider, [
    ...hub.list(),
    { provider, mode: "profile", priority: 9999, enabled: false },
  ]);
  return Object.keys(before).some((p) => before[p] === "api" && after[p] !== "api");
}
const targetSchema = z.strictObject({
  version: z.literal(1),
  blocked: z.array(z.enum(providers)),
  revision: digest,
  reserved: z.array(accountId),
  accounts: z.array(
    z.strictObject({
      id: accountId,
      callId: accountId,
      provider: z.enum(providers),
      mode: z.enum(["profile", "system", "key"]),
      busy: z.boolean(),
      key: digest.nullable(),
      subject: digest.nullable(),
    }),
  ),
});
function nextId(names, preferred) {
  let id = preferred;
  for (let n = 2; names.has(id); n++) {
    const suffix = "-" + n;
    id = preferred.slice(0, 48 - suffix.length) + suffix;
  }
  names.add(id);
  return id;
}
export function preview(source, target, destination) {
  const remote = targetSchema.parse(target);
  const used = new Set(remote.reserved);
  const rows = source.accounts.map((a) => {
    const same = remote.accounts.filter((b) => b.mode !== "key" && b.provider === a.provider);
    const found = same.find((b) => (a.subject && b.subject === a.subject) || (a.key && b.key === a.key));
    const repeated =
      source.accounts.filter(
        (b) =>
          b.provider === a.provider && ((a.key && a.key === b.key) || (a.subject && a.subject === b.subject)),
      ).length > 1;
    const status =
      a.mode === "key"
        ? "unsupported"
        : a.busy
          ? "busy"
          : !a.key
            ? "unknown"
            : found
              ? "duplicate"
              : remote.blocked.includes(a.provider)
                ? "billing"
                : repeated || same.some((b) => !b.key || b.busy)
                  ? "unknown"
                  : "new";
    return {
      id: a.callId,
      provider: a.provider,
      identity: a.identity,
      alias: a.alias,
      status,
      targetId: found?.callId ?? (status === "new" ? nextId(used, a.callId) : ""),
      portable: a.portable && status === "new",
    };
  });
  return { stamp: fingerprint(destination, source, remote), rows };
}

// Only the selected login profiles are read under exclusive leases. No
// credential is present in a preview, a result, a CLI argument, or an event.
export async function prepare(hub, source, target, destination, request) {
  const { ids, options: opts, stamp } = requestSchema.parse(request);
  const plan = preview(source, target, destination);
  check(stamp === plan.stamp && state(hub) === source.revision);
  const items = [],
    used = new Set(target.reserved);
  for (const id of ids) {
    const row = plan.rows.find((row) => row.id === id);
    check(row?.status === "new");
    const a = source.accounts.find((a) => a.callId === id);
    const targetId = opts.names ? row.targetId : nextId(used, a.provider + "-import");
    const item = {
      sourceId: a.id,
      id,
      provider: a.provider,
      key: a.key,
      subject: a.subject,
      enabled: a.enabled,
      targetId,
      alias: opts.names ? a.alias : "",
    };
    if (opts.credentials && row.portable) {
      const release = acquire(hub, "auth:" + a.id, { excludes: "use:" + a.id + ":*" });
      if (!release) throw new TransferError("busy");
      try {
        if (hub.db.prepare("SELECT 1 FROM pin WHERE accountId=?").get(a.id)) throw new TransferError("busy");
        await serialized(
          hub,
          "probe:" + a.id,
          hub.stopping.signal,
          async () => {
            check(state(hub) === source.revision);
            try {
              item.login = selectedLogin(hub, a, a);
            } catch {
              throw new TransferError("changed");
            }
          },
          2000,
        );
      } finally {
        release();
      }
    }
    items.push(item);
  }
  const selected = [...new Set(items.map((a) => a.provider))];
  const settings = snapshotTransferSettings(hub, selected).map((s) => ({
    ...s,
    routes: opts.routes ? s.routes : [],
    defaults: opts.defaults ? s.defaults : {},
  }));
  // Only use stable subjects when mapping an existing destination account.
  const existing = source.accounts
    .filter(
      (a) =>
        selected.includes(a.provider) &&
        a.subject &&
        target.accounts.filter((b) => a.provider === b.provider && a.subject === b.subject && a.key === b.key)
          .length === 1,
    )
    .map(({ id, provider, subject, key }) => ({ id, provider, subject, key }));
  check(state(hub) === source.revision);
  return { revision: target.revision, options: opts, items, settings, existing };
}

const packet = z.strictObject({
  revision: digest,
  options,
  settings: z.array(z.unknown()).max(providers.length),
  existing: z.array(
    z.strictObject({ id: accountId, provider: z.enum(providers), subject: digest, key: digest }),
  ),
  items: z
    .array(
      z.strictObject({
        sourceId: accountId,
        id: accountId,
        targetId: accountId,
        alias: z.string().max(50),
        provider: z.enum(providers),
        key: digest,
        subject: digest.nullable(),
        enabled: z.boolean(),
        login: z.unknown().optional(),
      }),
    )
    .min(1)
    .max(64),
});
function createPending(hub, item) {
  const { targetId: id, provider, alias, key } = item;
  const data = accountInput.parse({ id, provider, alias, enabled: false, mode: "profile", priority: 9999 });
  const folder = path.join(hub.profiles, id);
  let created = false;
  try {
    return hub.add(data, {
      initialize() {
        mkdirSync(folder, { mode: 0o700 });
        created = true;
        hub.db.exec(
          "CREATE TABLE IF NOT EXISTS transfer_pending(accountId TEXT PRIMARY KEY REFERENCES account(id),identityHash TEXT NOT NULL) STRICT",
        );
        hub.db.prepare("INSERT INTO transfer_pending VALUES(?,?)").run(id, key);
      },
    });
  } catch (e) {
    if (created) rmdirSync(folder);
    throw e;
  }
}

async function receiveOne(hub, item) {
  const id = item.targetId;
  const release = acquire(hub, "auth:" + id, { excludes: "use:" + id + ":*" });
  if (!release) return "busy";
  try {
    return await withCliUse(hub, item.provider, () =>
      serialized(hub, "probe:" + id, hub.stopping.signal, async () => {
        const a = createPending(hub, item);
        if (!item.login) return "login";
        const ok = await installLogin(hub, a, item.login, item);
        if (!ok) {
          hub.recordProbe(id, "login-required");
          return "login";
        }
        hub.transaction(() => {
          hub.db.prepare("DELETE FROM transfer_pending WHERE accountId=?").run(id);
          hub.markLoginChange(id);
          hub.update(id, { enabled: item.enabled });
        });
        return "copied";
      }),
    );
  } finally {
    release();
  }
}

export async function receive(hub, target, input) {
  const { revision, items, existing, settings, options: opts } = packet.parse(input);
  check(revision === target.revision && state(hub) === revision);
  const used = new Set(target.reserved);
  const seen = [...target.accounts].filter((a) => a.mode !== "key");
  const mapping = new Map(),
    results = [],
    held = [];
  const priorSettings = settingsState(hub);
  const accepted = new Set();
  for (const item of items) {
    check(
      !used.has(item.targetId) &&
        !seen.some(
          (a) =>
            a.provider === item.provider &&
            (a.busy || !a.key || a.key === item.key || (item.subject && item.subject === a.subject)),
        ),
    );
    check(
      item.login === undefined ||
        (opts.credentials && item.subject && ["codex", "claude"].includes(item.provider)),
    );
    check(!billingConflict(hub, item.provider));
    used.add(item.targetId);
    seen.push(item);
  }
  try {
    for (const a of target.accounts) {
      if (a.mode === "key" || !items.some((i) => i.provider === a.provider)) continue;
      const unlock = acquire(hub, "use:" + a.id + ":transfer", { excludes: "auth:" + a.id });
      if (!unlock) throw new TransferError("busy");
      held.push(unlock);
      if (a.subject && a.key)
        for (const e of existing)
          if (e.provider === a.provider && e.subject === a.subject && e.key === a.key)
            mapping.set(e.id, a.id);
    }
    check(state(hub) === revision);
    for (const item of items) {
      hub.stopping.signal.throwIfAborted();
      let status;
      try {
        status = await receiveOne(hub, item);
      } catch {
        status = "failed";
      }
      if (status === "copied") {
        mapping.set(item.sourceId, item.targetId);
        accepted.add(item.provider);
      }
      results.push({ id: item.id, targetId: item.targetId, status });
    }
    hub.stopping.signal.throwIfAborted();
    const allowed = settings.filter(
      (s) =>
        accepted.has(s?.provider) && items.every((a) => a.provider !== s.provider || mapping.has(a.sourceId)),
    );
    let counts = { routes: 0, defaults: 0, skipped: 0 };
    if (opts.routes || opts.defaults) {
      counts =
        priorSettings === settingsState(hub)
          ? applyTransferSettings(hub, allowed, mapping, opts)
          : { ...counts, skipped: allowed.length };
      counts.skipped += settings.length - allowed.length;
    }
    return { results, ...counts };
  } finally {
    for (const unlock of held) unlock();
  }
}
