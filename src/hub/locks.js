import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export function acquire(hub, name, { excludes } = {}) {
  const db = hub.db,
    owner = randomUUID();
  return hub.transaction(() => {
    // Check conflicting readers/writers in the same transaction as the new lease.
    const rows = db
      .prepare("SELECT pid,expires FROM lease WHERE name=? OR name GLOB ?")
      .all(name, excludes ?? null);
    for (const row of rows) {
      if (row.expires <= Date.now()) continue;
      try {
        process.kill(row.pid, 0);
        return null;
      } catch (e) {
        if (e.code !== "ESRCH") return null;
      }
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
