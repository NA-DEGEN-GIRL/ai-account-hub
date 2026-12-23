import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { acquire, BusyError } from "./locks.js";

const prefix = "HUB_KEY_PRIVATE_";
const fresh = () => randomBytes(16).toString("hex").toUpperCase();
const keyPattern = /^[!-~]{1,8192}$/;
export const storedKeyValue = z.string().regex(keyPattern);
const keyInput = z.string().trim().pipe(storedKeyValue);
const registration = z.string().regex(/^[a-f0-9]{32}$/);
const revision = z.number().int().nonnegative();
const change = z.strictObject({
  id: z.string(),
  confirm: z.literal(true),
  expectedRevision: revision.optional(),
  expectedRegistration: registration.optional(),
});
const replace = change.extend({ key: keyInput });
const convert = replace.extend({ expectedRegistration: registration, expectedRevision: revision });
export const isPrivateKeyRef = (ref) => typeof ref === "string" && /^HUB_KEY_PRIVATE_[A-F0-9]{32}$/.test(ref);

// The Hub establishes an inheritable, user-only ACL on its Windows state home.
// Check each component below that boundary, including on read and removal.
function ownerOnly(stat) {
  return process.platform === "win32" || (stat.uid === process.getuid() && !(stat.mode & 0o077));
}
function location(hub, a, create = false) {
  if (a.mode !== "key" || !isPrivateKeyRef(a.keyRef)) throw Error("Invalid private reference");
  const home = lstatSync(hub.home);
  if (!home.isDirectory() || !ownerOnly(home)) throw Error("Unsafe home");
  const dir = path.join(hub.home, ".private");
  if (create) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat && !create) return;
  if (!stat?.isDirectory() || !ownerOnly(stat)) throw Error("Unsafe private directory");
  return path.join(dir, a.keyRef + ".key");
}
function verify(stat) {
  if (!stat.isFile() || stat.nlink !== 1 || !ownerOnly(stat)) throw Error("Unsafe key file");
  return stat;
}
function inspect(file) {
  const stat = file && lstatSync(file, { throwIfNoEntry: false });
  return stat && verify(stat);
}
function sameFile(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}
function bounded(stat) {
  return !!stat && stat.size > 0 && stat.size <= 8192;
}
export function hasPrivateKey(hub, a) {
  try {
    return bounded(inspect(location(hub, a)));
  } catch {
    return false;
  }
}

// A missing, deleted or unsafe private key must never resolve through process.env.
export function resolveApiKey(hub, a, source = process.env) {
  if (a.mode !== "key" || !a.keyRef) return;
  if (!isPrivateKeyRef(a.keyRef)) return source[a.keyRef]?.trim() || undefined;
  try {
    const registered = hub.get(a.id);
    if (registered.keyRef !== a.keyRef || registered.provider !== a.provider) return;
    const file = location(hub, a);
    const before = inspect(file);
    if (!bounded(before)) return;
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const opened = verify(fstatSync(fd));
      if (!sameFile(before, opened) || !bounded(opened)) return;
      const bytes = Buffer.alloc(opened.size + 1);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== opened.size) return;
      const value = bytes.toString("utf8", 0, opened.size);
      if (keyPattern.test(value)) return value;
    } finally {
      closeSync(fd);
    }
  } catch {
    // Do not include the storage path, key or underlying error in a probe.
  }
}

function createKey(hub, a, value) {
  const file = location(hub, a, true);
  const fd = openSync(file, "wx", 0o600);
  let created;
  try {
    try {
      created = verify(fstatSync(fd));
      writeFileSync(fd, value, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return created;
  } catch (error) {
    if (created) removePrivateKeyFile(hub, a, created);
    throw error;
  }
}

// Removal and rotation hold an exclusive auth lease until the database commits.
// Rollback cannot overwrite a subsequently created key.
export function stagePrivateKeyRemoval(hub, a) {
  if (!isPrivateKeyRef(a.keyRef)) return null;
  const file = location(hub, a);
  const original = inspect(file);
  if (!original) return null;
  const staged = path.join(path.dirname(file), fresh() + ".pending.key");
  renameSync(file, staged);
  function check() {
    if (location(hub, a) !== file || !sameFile(original, inspect(staged))) throw Error("Key file changed");
  }
  return {
    commit() {
      check();
      unlinkSync(staged);
    },
    rollback() {
      check();
      linkSync(staged, file);
      unlinkSync(staged);
    },
  };
}

export function removePrivateKeyFile(hub, a, expected) {
  if (!isPrivateKeyRef(a.keyRef)) return false;
  const file = location(hub, a);
  const stat = inspect(file);
  if (!stat) return false;
  if (expected && !sameFile(expected, stat)) throw Error("Key file changed");
  unlinkSync(file);
  return true;
}

function add(hub, data, beforeCreate) {
  const { key, ...input } = data;
  const value = keyInput.parse(key);
  if (input.mode !== "key" || Object.hasOwn(input, "keyRef")) throw Error("Invalid key account");
  if (input.alias?.includes(value) || input.id?.includes(value)) throw Error("Key in public fields");
  const account = { ...input, keyRef: prefix + fresh() };
  let created;
  try {
    hub.add(account, {
      privateKey: true,
      initialize(a) {
        beforeCreate?.(a);
        created = createKey(hub, a, value);
        // A deleted registration can be recreated with the same ID. Do not let
        // an old dashboard's pending key change target the new registration.
        hub.db.prepare("INSERT INTO login_revision VALUES(?,?)").run(a.id, Date.now());
        hub.recordProbe(a.id, "key-present");
      },
    });
  } catch (error) {
    if (created) removePrivateKeyFile(hub, account, created);
    throw error;
  }
}

// Imported keys are never enabled by the sender. Recheck the destination
// inside Hub.add's write transaction, and do not adopt an orphaned CLI home.
export function importPrivateKey(hub, { targetId: id, provider, alias, apiKey }, verifyTarget) {
  const folder = path.join(hub.profiles, id);
  let created = false;
  try {
    add(hub, { id, provider, alias, mode: "key", key: apiKey, enabled: false, priority: 9999 }, () => {
      verifyTarget();
      mkdirSync(folder, { mode: 0o700 });
      created = true;
    });
  } catch (error) {
    if (created) rmdirSync(folder);
    throw error;
  }
}

export async function managePrivateKey(hub, action, data, checkPins) {
  if (hub.draining) throw new BusyError();
  if (action === "add") return add(hub, data);
  const converting = action === "convert";
  if (!converting && action !== "replace" && action !== "delete") throw Error("Invalid key action");
  const schema = converting ? convert : action === "replace" ? replace : change;
  const { id, expectedRevision, expectedRegistration, key } = schema.parse(data);
  const a = hub.get(id);
  if (a.mode !== "key" || isPrivateKeyRef(a.keyRef) === converting) throw Error("Invalid key storage");
  const next = converting ? { ...a, keyRef: prefix + fresh() } : a;
  const releases = [];
  try {
    for (const lease of ["auth:", "probe:", "media:"]) {
      const release = acquire(hub, lease + id, { excludes: "use:" + id + ":*" });
      if (!release) throw new BusyError();
      releases.push(release);
    }
    const rev =
      hub.db.prepare("SELECT revision FROM login_revision WHERE accountId=?").get(id)?.revision ?? 0;
    if (expectedRevision !== undefined && rev !== expectedRevision) throw new BusyError();
    if (
      expectedRegistration &&
      hub.db.prepare("SELECT registration FROM account_registration WHERE accountId=?").get(id)
        ?.registration !== expectedRegistration
    )
      throw new BusyError();
    await checkPins(hub, a, hub.stopping.signal);
    hub.stopping.signal.throwIfAborted();
    if (hub.draining) throw new BusyError();
    let staged, created;
    try {
      hub.transaction(() => {
        if (hub.get(id).keyRef !== a.keyRef) throw new BusyError();
        // Conversion only accepts a newly pasted value. Never copy the
        // referenced environment variable or change the host's environment.
        if (converting) hub.db.prepare("UPDATE account SET keyRef=? WHERE id=?").run(next.keyRef, id);
        hub.markLoginChange(id);
        hub.db.prepare("DELETE FROM cooldown WHERE accountId=?").run(id);
        hub.recordProbe(id, key ? "key-present" : "key-missing");
        staged = stagePrivateKeyRemoval(hub, a);
        if (key) created = createKey(hub, next, key);
      });
    } catch (error) {
      if (created) removePrivateKeyFile(hub, next, created);
      staged?.rollback();
      throw error;
    }
    staged?.commit();
  } finally {
    for (const release of releases.reverse()) release();
  }
}
