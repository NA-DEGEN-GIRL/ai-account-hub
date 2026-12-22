import { hasVideoPlugin } from "./plugins.js";
import { exhausted, probeRoutingLimits } from "./limits.js";
import { acquire, BusyError, serialized } from "./locks.js";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { childEnv, findExecutable, resolveSpawn, runCommand } from "../process.js";
import { PROVIDERS } from "../providers.js";
import { current, withAccount, localAuthStatus } from "./context.js";
import path from "node:path";
import { privateDir, providers } from "./store.js";

const statusArgs = {
  codex: ["login", "status"],
  claude: ["auth", "status", "--json"],
  antigravity: ["--no-server", "login", "--status"],
};
const loginArgs = {
  codex: ["login"],
  claude: ["auth", "login"],
  antigravity: ["--no-server", "login"],
  grok: ["login"],
  muse: ["login"],
};
export const usable = (status) => ["ready", "key-present", "file-present"].includes(status);
export function adopt(hub) {
  for (const provider of providers) {
    if (!hub.list().some((a) => a.provider === provider && a.mode === "system"))
      hub.add({ id: provider + "-local", provider, mode: "system" });
  }
  return hub.list();
}
export function probe(hub, a, purpose = "chat", signal) {
  return serialized(hub, "probe:" + a.id, signal, () => probeUnderLock(hub, a, purpose, signal));
}
export async function probeUnderLock(hub, a, purpose = "chat", signal, checkLimits = false) {
  let status;
  try {
    status = await withAccount(hub, a, async () => {
      const exe = PROVIDERS[a.provider].executable;
      if (a.mode === "key" && purpose === "image") return "key-present";
      if (!findExecutable(exe)) return "cli-missing";
      if (a.mode === "key") return "key-present";
      const args = statusArgs[a.provider];
      if (!args) return localAuthStatus(current().env, a.provider);
      const run = await runCommand(exe, args, {
        cwd: privateDir(path.join(hub.state, "auth-checks", a.id)),
        signal,
        allowFailure: true,
        timeoutMs: 25000,
        killTree: true,
      });
      if (run.code !== 0) return "login-required";
      if (a.provider === "claude") {
        const info = JSON.parse(run.stdout);
        if (info.loggedIn !== true) return "login-required";
        if (/api.?key/i.test(info.authMethod || "") || info.apiKeySource) return "api-login";
      }
      if (a.provider === "codex" && /api key/i.test(run.stdout + run.stderr)) return "api-login";
      if (
        a.provider === "codex" &&
        purpose === "analysis" &&
        (await hasVideoPlugin(current().env.CODEX_HOME, hub.state, signal)) === false
      )
        return "plugin-missing";
      if (a.provider === "codex") {
        if (checkLimits) await probeRoutingLimits(hub, a, signal);
        if (exhausted(hub.limits(a.id))) return "quota-exhausted";
      }
      return "ready";
    });
  } catch (e) {
    status = e.message === "Missing API key reference" ? "key-missing" : "probe-error";
  }
  signal?.throwIfAborted();
  hub.recordProbe(a.id, status);
  return status;
}
export async function login(hub, a, device) {
  if (a.mode === "key") throw Error("Set the referenced environment variable in the service environment");
  return withAccount(
    hub,
    a,
    () =>
      new Promise((resolve, reject) => {
        const cmd = PROVIDERS[a.provider].executable;
        const args = [...loginArgs[a.provider]];
        if (device && ["codex", "grok"].includes(a.provider)) args.push("--device-auth");
        if (device && a.provider === "antigravity") args.push("--no-browser");
        const env = childEnv();
        if (!findExecutable(cmd, env)) throw Error("Provider CLI missing");
        const launch = resolveSpawn(cmd, args, env);
        const child = spawn(launch.command, launch.args, {
          cwd: privateDir(path.join(hub.state, "auth-checks", a.id)),
          env,
          stdio: "inherit",
          windowsVerbatimArguments: launch.verbatim,
        });
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve() : reject(Error("Login did not complete"))));
      }),
  );
}

// This exception is reserved for a preflight failure or an explicit rejection
// from a trusted API transport. Never infer non-submission from CLI text.
export class NotSubmitted extends Error {
  constructor(message, cooldown = 0) {
    super(message);
    this.cooldown = cooldown;
  }
}
export async function route(hub, { provider, purpose = "chat", account, signal, check = probe }, execute) {
  const reasons = [];
  const candidates = hub.candidates(provider, purpose, account);
  for (const [index, candidate] of candidates.entries()) {
    const wait = index + 1 < candidates.length ? 250 : 60000;
    signal?.throwIfAborted();
    if (!account && hub.cooling(candidate.id)) {
      reasons.push(candidate.id + "=cooldown");
      continue;
    }
    const releaseUse = acquire(hub, "use:" + candidate.id + ":" + randomUUID(), {
      excludes: "auth:" + candidate.id,
    });
    if (!releaseUse) {
      hub.event(candidate.id, purpose, "skipped");
      reasons.push(candidate.id + "=signing-in");
      continue;
    }
    try {
      let status;
      try {
        status = await serialized(
          hub,
          "probe:" + candidate.id,
          signal,
          () =>
            check === probe
              ? probeUnderLock(hub, candidate, purpose, signal, !account && candidates.length > 1)
              : check(hub, candidate, purpose, signal),
          90000,
        );
      } catch (e) {
        if (!(e instanceof BusyError)) throw e;
        status = "busy";
      }
      const a = hub.get(candidate.id);
      if (!a.enabled || !usable(status)) {
        hub.event(a.id, purpose, "skipped");
        reasons.push(a.id + "=" + (a.enabled ? status : "disabled"));
        continue;
      }
      signal?.throwIfAborted();
      const at = Date.now();
      let result,
        entered = false;
      try {
        const call = () => {
          entered = true;
          if (!hub.get(a.id).enabled) throw new NotSubmitted("Disabled");
          if (!account && hub.cooling(a.id)) throw new NotSubmitted("Cooldown");
          return withAccount(hub, a, () => execute(a));
        };
        result = ["chat", "search"].includes(purpose)
          ? await call()
          : await serialized(hub, "media:" + a.id, signal, call, wait);
      } catch (e) {
        const busy = !entered && e instanceof BusyError;
        const skipped = busy || e instanceof NotSubmitted;
        hub.event(a.id, purpose, skipped ? "skipped" : "error", Date.now() - at);
        if (!skipped) throw e;
        if (busy) {
          reasons.push(a.id + "=busy");
          continue;
        }
        if (e.cooldown > 0) hub.cool(a.id, Math.min(3600000, e.cooldown));
        reasons.push(
          a.id +
            "=" +
            (e.message === "Request requires an OpenAI Images API key" ? "api-key-required" : "rejected"),
        );
        continue;
      }
      try {
        hub.event(
          a.id,
          purpose,
          result?.isError || result?.ok === false || result?.success === false ? "error" : "ok",
          Date.now() - at,
        );
      } catch {
        console.error("Activity log unavailable after execution");
      }
      return result;
    } finally {
      releaseUse();
    }
  }
  throw Error("No available " + provider + " account (" + reasons.join(", ") + ")");
}
