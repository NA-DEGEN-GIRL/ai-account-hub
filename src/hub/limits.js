import { codexProbe } from "./app-server.js";
import { withAccount } from "./context.js";
import { serialized, withStableLogin } from "./locks.js";

export function publicLimits(result) {
  const window = (w) =>
    w && Number.isFinite(w.usedPercent)
      ? {
          usedPercent: Math.max(0, Math.min(100, w.usedPercent)),
          minutes: Number.isInteger(w.windowDurationMins) ? w.windowDurationMins : null,
          resetsAt: Number.isSafeInteger(w.resetsAt) ? w.resetsAt : null,
        }
      : null;
  const primary = window(result?.rateLimits?.primary),
    secondary = window(result?.rateLimits?.secondary);
  if (!primary && !secondary) throw Error("No published account limits");
  return {
    primary,
    secondary,
    checkedAt: Date.now(),
    allowed: typeof result.ordinaryUsageAllowed === "boolean" ? result.ordinaryUsageAllowed : null,
  };
}
export function exhausted(limits, now = Date.now()) {
  if (!limits || now - limits.checkedAt > 300000) return false;
  const windows = [limits.primary, limits.secondary].filter(Boolean);
  if (windows.some((w) => w.usedPercent >= 100 && (!w.resetsAt || w.resetsAt * 1000 > now))) return true;
  return limits.allowed === false && windows.every((w) => !w.resetsAt || w.resetsAt * 1000 > now);
}

export async function refreshLimits(hub, a, signal = hub.stopping.signal) {
  if (a.provider !== "codex" || a.mode === "key") throw Error("Limit reporting requires a Codex login");
  return withStableLogin(hub, a, () =>
    serialized(hub, "probe:" + a.id, signal, () => readLimitsUnderLock(hub, a, signal)),
  );
}
// The routing preflight already holds the account's probe lease.
export async function readLimitsUnderLock(hub, a, signal) {
  const data = publicLimits(
    await withAccount(hub, a, () => codexProbe(hub.state, "account/rateLimits/read", signal)),
  );
  hub.db.prepare("INSERT OR REPLACE INTO limits VALUES(?,?)").run(a.id, JSON.stringify(data));
  hub.db.prepare("DELETE FROM limit_backoff WHERE accountId=?").run(a.id);
  return data;
}

// A down quota endpoint must not stall every request or put the login itself
// into cooldown. The caller holds the account's probe lease across processes.
export async function probeRoutingLimits(hub, a, signal, read = readLimitsUnderLock) {
  signal?.throwIfAborted();
  const cached = hub.limits(a.id);
  if (cached && Date.now() - cached.checkedAt <= 300000) return;
  const pause = hub.db.prepare("SELECT retryAfter FROM limit_backoff WHERE accountId=?").get(a.id);
  if (pause?.retryAfter > Date.now()) return;
  const timeout = AbortSignal.timeout(7000);
  try {
    await read(hub, a, signal ? AbortSignal.any([signal, timeout]) : timeout);
  } catch {
    signal?.throwIfAborted();
    hub.db.prepare("INSERT OR REPLACE INTO limit_backoff VALUES(?,?)").run(a.id, Date.now() + 60000);
  }
}
