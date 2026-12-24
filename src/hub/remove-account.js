import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { readJson } from "../runtime.js";
import { AuthError, checkPins } from "./auth.js";
import { acquire, leaseAlive } from "./locks.js";
import { stagePrivateKeyRemoval } from "./private-keys.js";
import { accountId, supports } from "./store.js";

const request = z.strictObject({
  id: accountId,
  expectedCallId: accountId,
  expectedRegistration: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  confirm: z.literal(true),
});
const busy = () => new AuthError("진행 중인 계정 작업이 있습니다. 완료 후 다시 시도하세요.");
const changed = () => new AuthError("계정 정보가 변경됐습니다. 새로고침한 뒤 다시 확인하세요.");

function directory(target) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(target) !== target))
    throw Error("Unsafe directory");
  return stat;
}

// Quarantine on the same filesystem before releasing the ID. A failed SQL
// transaction restores the original directory and never touches a replacement.
function stageProfile(hub, account) {
  if (account.mode === "system" || account.mode === "local") return null;
  const root = path.join(hub.home, "profiles");
  const original = path.join(root, account.id);
  const parent = directory(root);
  if (root !== hub.profiles || !parent) throw Error("Unsafe profiles root");
  const stat = directory(original);
  if (!stat) return null;
  if (stat.dev !== parent.dev) throw Error("Unexpected profile volume");
  const staged = path.join(root, ".removed-" + randomUUID());
  renameSync(original, staged);
  function verify() {
    const current = directory(staged);
    if (!current || current.dev !== stat.dev || current.ino !== stat.ino) throw Error("Profile changed");
  }
  return {
    rollback() {
      verify();
      if (lstatSync(original, { throwIfNoEntry: false })) throw Error("Profile replaced");
      renameSync(staged, original);
    },
    commit() {
      verify();
      rmSync(staged, { recursive: true, maxRetries: 3, retryDelay: 60 });
    },
  };
}

function removeFromRoutes(hub, account) {
  const { provider, id } = account;
  const before = hub.defaultBilling(provider);
  const remaining = hub.list().filter((a) => a.provider === provider && a.id !== id);
  const after = hub.defaultBilling(provider, remaining);
  const manual = hub.routes().filter((r) => r.provider === provider);
  for (const [purpose, group] of Object.entries(before)) {
    const explicit = manual.find((r) => r.purpose === purpose);
    let order;
    if (explicit) {
      if (!explicit.order.includes(id)) continue;
      order = explicit.order.filter((value) => value !== id);
    } else {
      // Losing a login (even a disabled one) must not opt into paid fallback.
      if (group !== "login" || after[purpose] !== "api") continue;
      order = remaining.filter((a) => a.mode !== "key" && supports(a, purpose)).map((a) => a.id);
      if (order.length > 128) order = [];
    }
    // Persist [] as an explicit exclusion, never as a reset to automatic.
    hub.db
      .prepare("INSERT OR REPLACE INTO route VALUES(?,?,?)")
      .run(provider, purpose, JSON.stringify(order));
  }
}

// Video journals are shared with the CLI. Index their immutable nonces rather
// than rewriting any receipt or idempotency reservation on disk.
async function videoHistory(hub, a, signal) {
  if (!["grok", "muse"].includes(a.provider)) return [];
  const folder = path.join(hub.state, "video-jobs");
  if (!directory(folder)) return [];
  const archived = hub.db.prepare("SELECT 1 FROM archived_video WHERE nonce=?");
  const nonces = [];
  for (const name of await readdir(folder)) {
    signal.throwIfAborted();
    if (!/^[A-Za-z0-9_-]{6,96}\.json$/.test(name)) continue;
    const nonce = name.slice(0, -5);
    if (archived.get(nonce)) continue;
    const record = await readJson(path.join(folder, name));
    if (record?.accountId !== a.id || record.nonce !== nonce) continue;
    if (record.status === "running" && leaseAlive({ pid: record.pid, expires: record.deadline }))
      throw busy();
    nonces.push(nonce);
  }
  return nonces;
}

function archive(hub, a, nonces) {
  const db = hub.db;
  const jobs = db
    .prepare("SELECT owner pid,deadline expires FROM job WHERE accountId=? AND state='running'")
    .all(a.id);
  const inUse = db
    .prepare(
      "SELECT pid,expires FROM lease WHERE name GLOB ? OR name IN (SELECT 'recovery:' || nonce FROM job WHERE accountId=?)",
    )
    .all("cli-use:" + a.provider + ":*", a.id);
  if (
    jobs.some(leaseAlive) ||
    inUse.some(leaseAlive) ||
    db.prepare("SELECT 1 FROM pin WHERE accountId=?").get(a.id)
  )
    throw busy();
  if (
    !nonces.length &&
    !db.prepare("SELECT 1 FROM job WHERE accountId=?").get(a.id) &&
    !db.prepare("SELECT 1 FROM activity WHERE accountId=?").get(a.id)
  )
    return;
  // A separate inert identity keeps FK integrity and existing claims without
  // attributing a previous user's job to a reused ID or exposing old names.
  const archived = "removed-" + randomUUID();
  db.prepare("INSERT INTO account(id,provider,mode,priority,enabled) VALUES(?,?,'archived',9999,0)").run(
    archived,
    a.provider,
  );
  db.prepare("UPDATE job SET accountId=? WHERE accountId=?").run(archived, a.id);
  db.prepare("UPDATE activity SET accountId=? WHERE accountId=?").run(archived, a.id);
  for (const nonce of nonces) db.prepare("INSERT INTO archived_video VALUES(?,?)").run(nonce, archived);
}

function unregister(hub, a, expectedCallId, nonces) {
  const staged = [];
  try {
    hub.transaction(() => {
      if (hub.callId(a.id) !== expectedCallId || hub.get(a.id).keyRef !== a.keyRef) throw changed();
      archive(hub, a, nonces);
      removeFromRoutes(hub, a);
      if (a.mode === "key") staged.push(stagePrivateKeyRemoval(hub, a));
      staged.push(stageProfile(hub, a));
      for (const table of [
        "account_alias",
        "account_call_id",
        "login_revision",
        "limits",
        "limit_backoff",
        "cooldown",
      ])
        hub.db.prepare("DELETE FROM " + table + " WHERE accountId=?").run(a.id);
      if (hub.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transfer_pending'").get())
        hub.db.prepare("DELETE FROM transfer_pending WHERE accountId=?").run(a.id);
      if (!hub.db.prepare("DELETE FROM account WHERE id=?").run(a.id).changes) throw changed();
    });
  } catch (error) {
    finish(staged.reverse(), "rollback");
    throw error;
  }
  try {
    finish(staged, "commit");
    return { ok: true };
  } catch (error) {
    if (error instanceof AuthError) return { ok: true, warning: error.message };
    throw error;
  }
}

function finish(staged, action) {
  let failed = false;
  for (const file of staged) {
    try {
      file?.[action]();
    } catch {
      failed = true;
    }
  }
  if (failed)
    throw new AuthError(
      action === "commit"
        ? "계정 등록은 삭제됐지만 격리한 파일 일부가 남았습니다. 허브 저장 폴더의 권한을 확인하세요."
        : "계정 삭제를 취소했지만 격리한 파일을 복원하지 못했습니다. 허브 저장 폴더를 확인하세요.",
    );
}

export async function removeAccount(hub, data, signal = hub.stopping.signal) {
  const releases = [];
  try {
    const parsed = request.safeParse(data);
    if (!parsed.success) throw new AuthError("삭제할 계정과 확인 항목을 확인하세요.");
    const { id, expectedCallId, expectedRegistration } = parsed.data;
    if (hub.draining || signal.aborted) throw busy();
    for (const lease of ["auth:", "probe:", "media:"]) {
      const release = acquire(hub, lease + id, { excludes: "use:" + id + ":*" });
      if (!release) throw busy();
      releases.push(release);
    }
    // Resolve the registration only after taking its lifecycle lease. A
    // different process might just have removed and replaced the same ID.
    const a = hub.get(id);
    if (
      expectedRegistration &&
      hub.db.prepare("SELECT registration FROM account_registration WHERE accountId=?").get(id)
        ?.registration !== expectedRegistration
    )
      throw changed();
    if (hub.callId(id) !== expectedCallId) throw changed();
    try {
      await checkPins(hub, a, signal);
    } catch {
      throw new AuthError("tmux 세션 상태를 확인하고 연결된 세션을 종료한 뒤 다시 시도하세요.");
    }
    const videos = await videoHistory(hub, a, signal);
    if (signal.aborted || hub.draining) throw busy();
    return unregister(hub, a, expectedCallId, videos);
  } catch (error) {
    if (error instanceof AuthError) throw error;
    throw new AuthError("계정을 삭제하지 못했습니다. 계정 상태와 저장 폴더 권한을 확인하세요.");
  } finally {
    for (const release of releases.reverse()) release();
  }
}
