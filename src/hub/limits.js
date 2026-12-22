import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { withAccount } from "./context.js";
import { childEnv, findExecutable, resolveSpawn, killProcessTree } from "../process.js";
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

// Use the public app-server protocol, never open or decode login tokens.
function query(hub) {
  return new Promise((resolve, reject) => {
    const env = childEnv();
    if (!findExecutable("codex", env)) throw Error("Codex CLI missing");
    const launch = resolveSpawn("codex", ["app-server", "--listen", "stdio://"], env);
    const child = spawn(launch.command, launch.args, {
      cwd: hub.state,
      env,
      windowsHide: true,
      windowsVerbatimArguments: launch.verbatim,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      if (child.exitCode === null && !child.signalCode) killProcessTree(child, false);
      if (value) resolve(value);
      else reject(Error("Codex rate limits unavailable"));
    };
    const timer = setTimeout(() => finish(), 20000);
    child.on("error", () => finish());
    child.on("close", () => finish());
    child.stdin.on("error", () => finish());
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (settled) return;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      if (e.id === 1) {
        if (e.error) return finish();
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
      }
      if (e.id === 2) {
        try {
          finish(publicLimits(e.result));
        } catch {
          finish();
        }
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "ai_account_hub", title: "AI Account Hub", version: "0.5.0" } },
    });
  });
}
export async function refreshLimits(hub, a) {
  if (a.provider !== "codex" || a.mode === "key") throw Error("Limit reporting requires a Codex login");
  return serialized(hub, "probe:" + a.id, undefined, () => readLimitsUnderLock(hub, a));
}
// The routing preflight already holds the account's probe lease.
export async function readLimitsUnderLock(hub, a) {
  const data = await withAccount(hub, a, () => query(hub));
  hub.db.prepare("INSERT OR REPLACE INTO limits VALUES(?,?)").run(a.id, JSON.stringify(data));
  return data;
}
