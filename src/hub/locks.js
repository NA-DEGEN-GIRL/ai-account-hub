import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Heartbeats pause when the computer sleeps. An expired timestamp alone
// cannot authorize taking a lock from a process which is still running.
export function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}
// Only inspect process creation time for a late heartbeat. A recycled PID
// must not keep a dead user's session pinned forever. On inspection failure,
// err on the side of protecting a potentially live submission.
export function leaseAlive({ pid, expires }) {
  if (!ownerAlive(pid)) return false;
  if (expires > Date.now() || pid === process.pid) return true;
  try {
    const opts = { encoding: "utf8", timeout: 2000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
    const started =
      process.platform === "win32"
        ? Number(
            execFileSync(
              path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "([DateTimeOffset](Get-Process -Id " + pid + ").StartTime).ToUnixTimeMilliseconds()",
              ],
              opts,
            ),
          )
        : Date.now() - Number(execFileSync("/usr/bin/ps", ["-p", String(pid), "-o", "etimes="], opts)) * 1000;
    return !Number.isFinite(started) || started <= expires + 3000;
  } catch {
    return true;
  }
}
// A CLI installation is shared by the provider's accounts. Relate existing
// account-scoped leases to an updater only while maintenance is requested.
function leaseProvider(db, name) {
  const [kind, key] = name.split(":");
  if (kind === "cli-use" || kind === "cli-update" || kind === "session") return key;
  if (["auth", "use", "probe", "media"].includes(kind))
    return db.prepare("SELECT provider FROM account WHERE id=?").get(key)?.provider;
}
export function acquire(hub, name, { excludes } = {}) {
  const db = hub.db,
    owner = randomUUID();
  return hub.transaction(() => {
    // Check conflicting readers/writers in the same transaction as the new lease.
    if (name.startsWith("cli-update:")) {
      const provider = leaseProvider(db, name);
      for (const row of db.prepare("SELECT name,pid,expires FROM lease").all()) {
        if (leaseProvider(db, row.name) === provider && leaseAlive(row)) return null;
      }
    } else {
      for (const row of db
        .prepare("SELECT name,pid,expires FROM lease WHERE name GLOB 'cli-update:*'")
        .all()) {
        if (leaseProvider(db, name) === leaseProvider(db, row.name) && leaseAlive(row)) return null;
      }
    }
    const rows = db
      .prepare("SELECT name,pid,expires FROM lease WHERE name=? OR name GLOB ?")
      .all(name, excludes ?? null);
    for (const row of rows) {
      if (leaseAlive(row)) return null;
      db.prepare("DELETE FROM lease WHERE name=?").run(row.name);
    }
    db.prepare("INSERT OR REPLACE INTO lease VALUES(?,?,?,?)").run(
      name,
      owner,
      process.pid,
      Date.now() + 120000,
    );
    const timer = setInterval(() => {
      try {
        db.prepare("UPDATE lease SET expires=? WHERE name=? AND owner=?").run(
          Date.now() + 120000,
          name,
          owner,
        );
      } catch {}
    }, 30000).unref();
    return () => {
      clearInterval(timer);
      try {
        db.prepare("DELETE FROM lease WHERE name=? AND owner=?").run(name, owner);
      } catch {}
    };
  });
}
export class BusyError extends Error {}

// Take this lease before choosing a route. Maintenance must never turn a
// temporarily busy login CLI into a reason to fall back to a billable key.
export async function withCliUse(hub, provider, fn) {
  const release = acquire(hub, "cli-use:" + provider + ":" + randomUUID());
  if (!release) throw new BusyError("CLI 업데이트 중입니다. 완료된 후 다시 시도하세요.");
  try {
    return await fn();
  } finally {
    release();
  }
}

// Short maintenance operations must not race a sign-in from the CLI or dashboard.
export async function withStableLogin(hub, account, fn) {
  const release = acquire(hub, "use:" + account.id + ":" + randomUUID(), { excludes: "auth:" + account.id });
  if (!release) throw new BusyError("계정 인증이 진행 중입니다. 인증이 끝난 후 다시 시도하세요.");
  try {
    return await fn();
  } finally {
    release();
  }
}
export async function serialized(hub, name, signal, fn, timeout = 60000) {
  const until = Date.now() + timeout;
  for (;;) {
    signal?.throwIfAborted();
    const release = acquire(hub, name);
    if (release) {
      let held = true;
      const unlock = () => {
        if (held) {
          held = false;
          release();
        }
      };
      try {
        return await fn(unlock);
      } finally {
        unlock();
      }
    }
    if (Date.now() >= until) throw new BusyError("Account or session is busy. No request submitted.");
    await delay(150, undefined, { signal });
  }
}
export function pinned(hub, provider, session) {
  return hub.db.prepare("SELECT accountId FROM pin WHERE provider=? AND session=?").get(provider, session)
    ?.accountId;
}
export function pin(hub, provider, session, account) {
  hub.db.prepare("INSERT OR IGNORE INTO pin VALUES(?,?,?)").run(provider, session, account);
  if (pinned(hub, provider, session) !== account) throw Error("Session is pinned to a different account");
}
export function unpin(hub, provider, session, account) {
  hub.db
    .prepare("DELETE FROM pin WHERE provider=? AND session=? AND accountId=?")
    .run(provider, session, account);
}
