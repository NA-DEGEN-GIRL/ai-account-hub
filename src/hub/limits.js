import { codexProbe } from "./app-server.js";
import { withAccount } from "./context.js";
import { serialized } from "./locks.js";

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
  if (windows.some((w) => w.usedPercent >= 100 && w.resetsAt && w.resetsAt * 1000 > now)) return true;
  return limits.allowed === false && windows.every((w) => !w.resetsAt || w.resetsAt * 1000 > now);
}

export async function refreshLimits(hub, a) {
  if (a.provider !== "codex" || a.mode === "key") throw Error("Limit reporting requires a Codex login");
  return serialized(hub, "probe:" + a.id, undefined, () => readLimitsUnderLock(hub, a));
}
// The routing preflight already holds the account's probe lease.
export async function readLimitsUnderLock(hub, a, signal) {
  const data = publicLimits(
    await withAccount(hub, a, () => codexProbe(hub.state, "account/rateLimits/read", signal)),
  );
  hub.db.prepare("INSERT OR REPLACE INTO limits VALUES(?,?)").run(a.id, JSON.stringify(data));
  return data;
}
