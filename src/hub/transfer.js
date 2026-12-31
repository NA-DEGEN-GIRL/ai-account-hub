import { mkdirSync, readdirSync, rmdirSync } from "node:fs";
import path from "node:path";
import { setImmediate as pollIO } from "node:timers/promises";
import { z } from "zod";
import { identityTimeoutMs, readIdentity } from "./identity.js";
import { accountId, accountInput, cliProviders as providers } from "./store.js";
import { acquire, BusyError, serialized, withStableLogin, withCliUse } from "./locks.js";
import { emailKey, fingerprint, installLogin, loginDescriptor, selectedLogin } from "./transfer-login.js";
import { snapshotTransferSettings, applyTransferSettings } from "./transfer-settings.js";
import { importPrivateKey, isPrivateKeyRef, resolveApiKey, storedKeyValue } from "./private-keys.js";
import {
  compareSettings,
  digest,
  exportSettings,
  importSettings,
  settingsIdentity,
  settingsPacket,
  settingsRequest,
  summaries,
  summarizeSettings,
} from "./transfer-existing.js";

// Leave room for the probe lease and cleanup around an identity CLI call.
const identitySignal = (hub) =>
  AbortSignal.any([hub.stopping.signal, AbortSignal.timeout(identityTimeoutMs + 8000)]);

const options = z.strictObject({
  names: z.boolean(),
  credentials: z.boolean(),
  apiKeys: z.boolean().optional(),
  routes: z.boolean(),
  defaults: z.boolean(),
});
export const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview") }),
  settingsRequest,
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
// The provider-scoped comparison value stays between the two helpers. The
// desktop only gets a transfer status and a stamp for the whole preview.
function apiKeyDigest(provider, value) {
  return fingerprint("hub-api-key-v2", provider, value);
}
function readApiKey(hub, account, env) {
  const parsed = storedKeyValue.safeParse(resolveApiKey(hub, account, env));
  return parsed.success ? parsed.data : undefined;
}
function currentKeyDigest(hub, account, env) {
  const value = readApiKey(hub, account, env);
  // A missing private key can reappear under the same registration. Never
  // approve a duplicate check while that stored value is unavailable.
  check(value || !isPrivateKeyRef(account.keyRef));
  return value ? apiKeyDigest(account.provider, value) : null;
}
export async function inventory(hub, source = false, env = process.env, includeSettings = true) {
  const prior = state(hub);
  const waiting = source ? new Map() : pending(hub);
  const aliases = new Map(
    hub.db
      .prepare("SELECT * FROM account_alias")
      .all()
      .map((row) => [row.accountId, row.alias]),
  );
  // Loopback URLs point at this machine. Keep IDs reserved to avoid collisions,
  // but never include the model, address or local settings in a transfer.
  const transferable = hub.list().filter((a) => a.mode !== "local");
  const accounts = await Promise.all(
    transferable.map(async (a) => {
      let identity = null,
        busy = false;
      let key = null;
      const callId = hub.callId(a.id);
      let alias = aliases.get(a.id) ?? "";
      if (a.mode === "key") {
        try {
          key = await withStableLogin(hub, a, () => {
            const value = readApiKey(hub, a, env);
            if (!value) {
              if (!source && isPrivateKeyRef(a.keyRef)) busy = true;
              return null;
            }
            // An old label can contain a subsequently assigned key. Never
            // echo the value in a preview, target ID, result, or saved label.
            if (alias.includes(value)) alias = "";
            if (a.id.includes(value) || callId.includes(value)) throw new TransferError("names");
            return apiKeyDigest(a.provider, value);
          });
        } catch (error) {
          if (error instanceof TransferError) throw error;
          busy = true;
        }
      } else {
        const signal = identitySignal(hub);
        try {
          identity = await withStableLogin(hub, a, () =>
            serialized(hub, "probe:" + a.id, signal, () => readIdentity(hub, a, signal), 2500),
          );
        } catch {
          busy = true;
        }
      }
      const isKey = a.mode === "key";
      if (!isKey) key = emailKey(a.provider, identity);
      const { portable, subject } =
        !isKey && key ? loginDescriptor(hub, a, key) : { portable: !!key, subject: null };
      const row = {
        id: a.id,
        callId,
        provider: a.provider,
        mode: a.mode,
        busy,
        key: key ?? waiting.get(a.id) ?? null,
        subject,
      };
      if (includeSettings) row.settingsId = key ? settingsIdentity(row) : null;
      return source ? { ...row, identity, portable, alias, enabled: a.enabled } : row;
    }),
  );
  check(prior === state(hub));
  const blocked = providers.filter((provider) => billingConflict(hub, provider));
  const result = { version: 2, revision: prior, accounts, blocked, reserved: reserved(hub) };
  if (includeSettings) result.settings = summarizeSettings(hub);
  check(prior === state(hub));
  return result;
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
  version: z.union([z.literal(1), z.literal(2)]),
  settings: summaries.optional(),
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
      settingsId: digest.nullable().optional(),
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
  const seenKeys = new Set();
  const rows = source.accounts.map((a) => {
    const apiKey = a.mode === "key";
    const same = remote.accounts.filter((b) => (b.mode === "key") === apiKey && b.provider === a.provider);
    const found = same.find((b) => (a.subject && b.subject === a.subject) || (a.key && b.key === a.key));
    let status = "new";
    if (apiKey && remote.version < 2) status = "update";
    else if (a.busy) status = "busy";
    else if (!a.key) status = apiKey ? "missing-key" : "unknown";
    else if (found) status = "duplicate";
    else if (apiKey) {
      if (same.some((b) => b.busy)) status = "busy";
      else if (seenKeys.has(a.key)) status = "repeated-key";
      else seenKeys.add(a.key);
    } else if (remote.blocked.includes(a.provider)) status = "billing";
    else if (
      same.some((b) => !b.key || b.busy) ||
      source.accounts.some(
        (b) =>
          b !== a &&
          b.mode !== "key" &&
          b.provider === a.provider &&
          (a.key === b.key || (a.subject && a.subject === b.subject)),
      )
    )
      status = "unknown";
    return {
      id: a.callId,
      provider: a.provider,
      apiKey,
      identity: a.identity,
      alias: a.alias,
      status,
      targetId: found?.callId ?? (status === "new" ? nextId(used, a.callId) : ""),
      portable: a.portable && status === "new",
    };
  });
  const settings = compareSettings(source, remote);
  return { stamp: fingerprint(destination, source, remote), rows, ...(settings ? { settings } : {}) };
}

// Lock credentials during each local snapshot or write. The SSH round trip
// never holds the database write lock. Recheck the destination inside it.
async function existingSettings(hub, inv, selection, env, operation) {
  const held = [];
  try {
    const rows = inv.accounts.filter((a) => selection.providers.includes(a.provider));
    for (const a of rows) {
      check(a.settingsId && !a.busy);
      const unlock = acquire(hub, "use:" + a.id + ":settings", { excludes: "auth:" + a.id });
      if (!unlock) throw new TransferError("busy");
      held.push(unlock);
    }
    // External CLI logins can change without touching the hub database.
    // Finish every probe before releasing any of the account leases.
    const probes = await Promise.allSettled(
      rows
        .filter((a) => a.mode !== "key" && !a.subject)
        .map(async (a) => {
          const signal = identitySignal(hub);
          const email = await serialized(
            hub,
            "probe:" + a.id,
            signal,
            () => readIdentity(hub, hub.get(a.id), signal),
            2500,
          );
          check(emailKey(a.provider, email) === a.key);
        }),
    );
    check(probes.every((p) => p.status === "fulfilled"));
    return hub.transaction(() => {
      hub.stopping.signal.throwIfAborted();
      check(inv.revision === state(hub));
      for (const a of rows) {
        const current = hub.get(a.id);
        if (a.mode === "key") check(currentKeyDigest(hub, current, env) === a.key);
        else if (a.subject) check(loginDescriptor(hub, current, a.key).subject === a.subject);
      }
      const result = operation();
      hub.stopping.signal.throwIfAborted();
      return result;
    });
  } catch (error) {
    if (error instanceof TransferError || hub.stopping.signal.aborted) throw error;
    throw new TransferError("changed");
  } finally {
    for (const release of held) release();
  }
}

export async function prepareSettings(hub, source, target, destination, input, env = process.env) {
  const { stamp, ...request } = settingsRequest.parse(input);
  const plan = preview(source, target, destination);
  if (!plan.settings) throw new TransferError("update");
  check(
    plan.stamp === stamp &&
      request.providers.every((name) => plan.settings.some((row) => row.provider === name && row.matched)),
  );
  const packet = { ...request, revision: target.revision };
  if (request.direction === "push")
    packet.data = await existingSettings(hub, source, request, env, () =>
      exportSettings(hub, source, request),
    );
  return settingsPacket.parse(packet);
}

export async function receiveSettings(hub, target, input, env = process.env) {
  const result = settingsPacket.safeParse(input);
  check(result.success && target.settings && result.data.revision === target.revision);
  const request = result.data;
  await pollIO();
  return existingSettings(hub, target, request, env, () =>
    request.direction === "push"
      ? importSettings(hub, target, request, request.data)
      : exportSettings(hub, target, request),
  );
}

export function finishPull(hub, source, target, request, data, env = process.env) {
  check(request.direction === "pull" && target.settings);
  return existingSettings(hub, source, request, env, () =>
    importSettings(hub, source, request, data, target.settings),
  );
}

// Only explicitly selected credentials enter the SSH packet. Reread them
// under exclusive leases and reject any change since the preview.
export async function prepare(hub, source, target, destination, request, env = process.env) {
  check(request?.action === "apply");
  const { ids, options: opts, stamp } = requestSchema.parse(request);
  const plan = preview(source, target, destination);
  check(stamp === plan.stamp && state(hub) === source.revision);
  const items = [],
    used = new Set(target.reserved);
  for (const id of ids) {
    const row = plan.rows.find((row) => row.id === id);
    check(row?.status === "new");
    const a = source.accounts.find((a) => a.callId === id);
    if (row.apiKey) check(opts.apiKeys === true && opts.credentials && row.portable && target.version === 2);
    const targetId = opts.names ? row.targetId : nextId(used, a.provider + "-import");
    const item = {
      sourceId: a.id,
      id,
      provider: a.provider,
      key: a.key,
      subject: a.subject,
      enabled: row.apiKey ? false : a.enabled,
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
              if (row.apiKey) {
                const value = readApiKey(hub, hub.get(a.id), env);
                check(value && apiKeyDigest(a.provider, value) === a.key);
                item.kind = "key";
                item.apiKey = value;
              } else item.login = selectedLogin(hub, a, a);
            } catch {
              throw new TransferError("changed");
            }
          },
          2000,
        );
      } catch (error) {
        if (error instanceof BusyError) throw new TransferError("busy");
        throw error;
      } finally {
        release();
      }
    }
    items.push(item);
  }
  const selected = [...new Set(items.filter((a) => a.kind !== "key").map((a) => a.provider))];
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
  // Keep the login-only wire format usable with a 0.9.0 receiver.
  if (target.version === 1) delete opts.apiKeys;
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
        kind: z.literal("key").optional(),
        apiKey: storedKeyValue.optional(),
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

async function receiveOne(hub, item, env) {
  const id = item.targetId;
  const release = acquire(hub, "auth:" + id, { excludes: "use:" + id + ":*" });
  if (!release) return "busy";
  try {
    return await withCliUse(hub, item.provider, () =>
      serialized(hub, "probe:" + id, hub.stopping.signal, async () => {
        if (item.kind === "key") {
          hub.stopping.signal.throwIfAborted();
          importPrivateKey(hub, item, () => {
            for (const a of hub.list()) {
              if (a.id !== id && a.mode === "key" && a.provider === item.provider)
                check(currentKeyDigest(hub, a, env) !== item.key);
            }
          });
          return "copied";
        }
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

export async function receive(hub, target, input, env = process.env) {
  const parsed = packet.safeParse(input);
  check(parsed.success);
  const { revision, items, existing, settings, options: opts } = parsed.data;
  check(revision === target.revision && state(hub) === revision);
  const used = new Set(target.reserved);
  const seen = [...target.accounts].filter((a) => a.mode !== "key");
  const keys = target.accounts.filter((a) => a.mode === "key");
  const seenKeys = new Set(keys.map((a) => a.key).filter(Boolean));
  const keyProviders = new Set();
  const sourceIds = new Set();
  const callIds = new Set();
  const mapping = new Map(),
    results = [],
    held = [];
  const priorSettings = settingsState(hub);
  const accepted = new Set();
  for (const item of items) {
    check(!used.has(item.targetId) && !sourceIds.has(item.sourceId) && !callIds.has(item.id));
    used.add(item.targetId);
    sourceIds.add(item.sourceId);
    callIds.add(item.id);
    if (item.kind === "key") {
      check(
        target.version === 2 &&
          opts.apiKeys === true &&
          opts.credentials &&
          item.apiKey &&
          ![item.alias, item.id, item.targetId, item.sourceId].some((field) => field.includes(item.apiKey)) &&
          !item.enabled &&
          item.subject === null &&
          item.login === undefined &&
          item.key === apiKeyDigest(item.provider, item.apiKey) &&
          !seenKeys.has(item.key) &&
          !keys.some((a) => a.provider === item.provider && a.busy),
      );
      check(
        accountInput.safeParse({
          id: item.targetId,
          provider: item.provider,
          mode: "key",
          alias: item.alias,
          keyRef: "HUB_KEY_IMPORT",
        }).success,
      );
      seenKeys.add(item.key);
      keyProviders.add(item.provider);
      continue;
    }
    check(item.apiKey === undefined);
    check(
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
    seen.push(item);
  }
  try {
    for (const a of target.accounts) {
      const apiKey = a.mode === "key";
      if (
        apiKey
          ? !keyProviders.has(a.provider)
          : !items.some((i) => i.kind !== "key" && i.provider === a.provider)
      )
        continue;
      const unlock = acquire(hub, "use:" + a.id + ":transfer", { excludes: "auth:" + a.id });
      if (!unlock) throw new TransferError("busy");
      held.push(unlock);
      if (apiKey) {
        check(currentKeyDigest(hub, hub.get(a.id), env) === a.key);
        continue;
      }
      if (a.subject && a.key)
        for (const e of existing)
          if (e.provider === a.provider && e.subject === a.subject && e.key === a.key)
            mapping.set(e.id, a.id);
    }
    check(state(hub) === revision);
    for (const item of items) {
      // Key installation is synchronous. Let a pending SSH EOF reach the
      // disconnect listener before each write, including the first one.
      if (item.kind === "key") await pollIO();
      hub.stopping.signal.throwIfAborted();
      let status;
      try {
        status = await receiveOne(hub, item, env);
      } catch {
        status = "failed";
      }
      if (status === "copied" && item.kind !== "key") {
        mapping.set(item.sourceId, item.targetId);
        accepted.add(item.provider);
      }
      results.push({ id: item.id, targetId: item.targetId, status });
    }
    hub.stopping.signal.throwIfAborted();
    const allowed = settings.filter(
      (s) =>
        accepted.has(s?.provider) &&
        items.every((a) => a.kind === "key" || a.provider !== s.provider || mapping.has(a.sourceId)),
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
