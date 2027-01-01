import { hasVideoPlugin } from "./plugins.js";
import { exhausted, probeRoutingLimits } from "./limits.js";
import { acquire, BusyError, serialized, withStableLogin } from "./locks.js";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { childEnv, findExecutable, killProcessTree, resolveSpawn, runCommand } from "../process.js";
import { currentLocalAccount, PROVIDERS } from "../providers.js";
import { current, withAccount, localAuthStatus } from "./context.js";
import path from "node:path";
import { NoAvailableAccount, privateDir, cliProviders, supports } from "./store.js";
import { localModelCatalog, localProbeFailure, probeLocal } from "./local-chat.js";
import { LlmRouterError } from "../runtime.js";

export { NoAvailableAccount };

const statusArgs = {
  codex: ["login", "status"],
  claude: ["auth", "status", "--json"],
  antigravity: ["--no-server", "login", "--status"],
  grok: ["whoami", "--format", "json"],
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
  for (const provider of cliProviders) {
    if (!hub.list().some((a) => a.provider === provider && a.mode === "system"))
      hub.add({ id: provider + "-local", provider, mode: "system" });
  }
  return hub.list();
}
export function probe(hub, a, purpose = "chat", signal, expectedRegistration) {
  return withStableLogin(hub, a, () =>
    serialized(hub, "probe:" + a.id, signal, () => {
      if (expectedRegistration !== undefined) hub.assertRegistration(a.id, expectedRegistration);
      return probeUnderLock(hub, a, purpose, signal);
    }),
  );
}
export async function probeUnderLock(hub, a, purpose = "chat", signal, { checkLimits = false, localSelection, runtime } = {}) {
  if (["analysis", "audio", "sound"].includes(purpose) && !supports(a, purpose)) return "login-required";
  if (a.provider === "local") {
    // This candidate may have been reconfigured while an earlier one was
    // being probed. Check it again under the use lease before any HTTP call.
    a = currentLocalAccount(hub, a);
  }
  let status;
  try {
    status = await withAccount(hub, a, async () => {
      if (a.provider === "local") return probeLocal(a, signal, localSelection, runtime);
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
      if (a.provider === "grok") {
        // whoami exits successfully even when signed out. A failed command or
        // an ambiguous response must never confirm a logout.
        if (run.code !== 0) return "probe-error";
        const info = JSON.parse(run.stdout);
        // auth.json can retain inactive users. It may veto key billing but
        // must never establish an active session.
        if (localAuthStatus(current().env, "grok") === "api-login") return "api-login";
        if (info?.status === "authenticated" && info.isAuthenticated === true && info.hasAccessToken === true)
          return "ready";
        if (
          info?.status === "unauthenticated" &&
          info.isAuthenticated === false &&
          info.hasAccessToken === false &&
          info.hasRefreshToken === false
        )
          return "login-required";
        return "probe-error";
      }
      if (a.provider === "claude") {
        const info = JSON.parse(run.stdout);
        if (
          [0, 1].includes(run.code) &&
          info?.loggedIn === false &&
          (!info.authMethod || info.authMethod === "none") &&
          !info.error
        )
          return "login-required";
        if (run.code !== 0 || info?.loggedIn !== true || info.error) return "probe-error";
        if (/api.?key/i.test(info.authMethod || "") || info.apiKeySource) return "api-login";
      }
      if (run.code !== 0) {
        // A configuration or startup error can also exit 1. Only a known
        // signed-out response can verify that a logout actually completed.
        const message = stripVTControlCharacters(run.stdout + "\n" + run.stderr).trim();
        if (run.code !== 1) return "probe-error";
        if (a.provider === "codex" && /^Not logged in$/i.test(message)) return "login-required";
        if (
          a.provider === "antigravity" &&
          /^Error: not signed in; run 'agy(?:\.exe)? login' to sign in$/i.test(message)
        )
          return "login-required";
        return "probe-error";
      }
      if (a.provider === "codex") {
        const auth = stripVTControlCharacters(run.stdout + "\n" + run.stderr);
        if (/api[ _-]?key/i.test(auth)) return "api-login";
        // A profile can have been signed in again outside the Hub. Require a
        // positive ChatGPT status before starting any login-only plugin operation.
        if (["analysis", "audio", "sound"].includes(purpose) && !/^\s*Logged in (?:using|with) ChatGPT\b/im.test(auth))
          return "probe-error";
        if (checkLimits) await probeRoutingLimits(hub, a, signal);
        if (exhausted(hub.limits(a.id))) return "quota-exhausted";
      }
      if (
        a.provider === "codex" &&
        purpose === "analysis" &&
        (await hasVideoPlugin(current().env.CODEX_HOME, hub.state, signal)) === false
      )
        return "plugin-missing";
      return "ready";
    });
  } catch (e) {
    status = e.message === "Missing API key reference" ? "key-missing" : "probe-error";
  }
  signal?.throwIfAborted();
  // A missing video tool only affects this analysis request. Account-wide
  // status represents login and quota health, including for ordinary chat.
  if (status !== "model-state-changed") hub.recordProbe(a.id, status === "plugin-missing" ? "ready" : status);
  return status;
}
export async function login(hub, a, device, signal = hub.stopping.signal) {
  if (a.provider === "local") throw Error("Local models do not use a CLI login");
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
        signal.throwIfAborted();
        const child = spawn(launch.command, launch.args, {
          cwd: privateDir(path.join(hub.state, "auth-checks", a.id)),
          env,
          stdio: "inherit",
          windowsVerbatimArguments: launch.verbatim,
        });
        // Keep the controlling TTY for interactive authentication. Wait for the
        // process to exit before the caller releases its exclusive lease.
        const cancel = () => killProcessTree(child, false);
        signal.addEventListener("abort", cancel, { once: true });
        child.once("error", (err) => {
          if (!child.pid) {
            signal.removeEventListener("abort", cancel);
            reject(err);
          }
        });
        child.once("close", (code) => {
          signal.removeEventListener("abort", cancel);
          if (code === 0 && !signal.aborted) resolve();
          else reject(Error("Login did not complete"));
        });
      }),
  );
}

// This exception is reserved for a preflight failure or an explicit rejection
// from a trusted API transport. Never infer non-submission from CLI text.
export class NotSubmitted extends Error {
  constructor(message, cooldown = 0, options) {
    super(message, options);
    this.cooldown = cooldown;
  }
}

// A catalog is one snapshot per URL per request. Never cache a loaded state
// across turns, or expose loopback addresses and the server's other models.
export async function localAvailability(hub, accounts, signal) {
  const byUrl = new Map();
  for (const a of accounts) {
    if (a.provider !== "local" || !a.enabled) continue;
    if (!byUrl.has(a.baseUrl)) byUrl.set(a.baseUrl, []);
    byUrl.get(a.baseUrl).push(a);
  }
  const result = new Map();
  const groups = [...byUrl.values()];
  async function inspect() {
    while (groups.length) {
      signal?.throwIfAborted();
      const group = groups.shift().filter((a) => currentLocalAccount(hub, a).enabled);
      if (!group.length) continue;
      const first = group[0];
      const { details, failure } = await withStableLogin(hub, first, async () => {
        try {
          const catalog = await localModelCatalog(first.baseUrl, signal);
          return { details: new Map(catalog.modelDetails.map((row) => [row.id, row])) };
        } catch (error) {
          signal?.throwIfAborted();
          return { failure: localProbeFailure(error) };
        }
      });
      for (const a of group) {
        if (!currentLocalAccount(hub, a).enabled) continue;
        if (failure) {
          result.set(a.id, { availability: failure });
          continue;
        }
        const row = details.get(a.model);
        const availability = !row ? "model-missing" : row.loaded === true ? "loaded"
          : row.loaded === false ? "model-unloaded" : "listed";
        result.set(a.id, { availability });
      }
    }
  }
  // Drain other readers before the request releases leases or the Hub shuts down.
  const reads = await Promise.allSettled(Array.from({ length: Math.min(groups.length, 4) }, inspect));
  for (const read of reads) if (read.status === "rejected") throw read.reason;
  return result;
}

function localUnverified() {
  return new LlmRouterError(
    "The local server lists model IDs without confirming what is loaded. No request submitted. Specify a model or account only if you accept the server's loading policy.",
    { code: "LOCAL_MODEL_UNVERIFIED", notSubmitted: true, retryable: false },
  );
}

async function selectLoadedModel(hub, candidates, signal) {
  const eligible = candidates.filter((a) => !hub.cooling(a.id));
  const states = await localAvailability(hub, eligible, signal);
  const matching = (state) => eligible.filter((a) => states.get(a.id)?.availability === state);
  const loaded = matching("loaded");
  if (!loaded.length && matching("model-unloaded").length)
    throw new LlmRouterError(
      "No configured local model was confirmed ready. The server reports an unloaded model. Check hub_accounts with checkLocal=true. No request submitted.",
      { code: "LOCAL_MODEL_UNLOADED", notSubmitted: true, retryable: false },
    );
  if (!loaded.length && matching("listed").length) throw localUnverified();
  const ids = new Set(loaded.map((a) => a.model));
  // An interrupted or malformed catalog cannot prove another model is
  // unloaded. A different ID on that host makes automatic selection unsafe.
  if (ids.size) {
    for (const a of eligible) {
      const status = states.get(a.id)?.availability;
      if (status && !["loaded", "listed", "model-missing", "model-unloaded", "local-unreachable"].includes(status))
        ids.add(a.model);
    }
  }
  if (ids.size !== 1)
    throw new LlmRouterError(
      ids.size
        ? "Cannot identify one local model. Specify a Model ID or modelAlias from hub_accounts."
        : "No eligible local model is ready. Check hub_accounts with checkLocal=true and load the requested model.",
      { code: ids.size ? "LOCAL_MODEL_AMBIGUOUS" : "LOCAL_MODEL_UNAVAILABLE", notSubmitted: true, retryable: false },
    );
  // Keep the user's order only within this model. The normal leased probe
  // below rechecks the endpoint before any prompt can be sent.
  const modelsByUrl = new Map();
  for (const a of eligible) {
    if (!states.has(a.id)) continue;
    if (!modelsByUrl.has(a.baseUrl)) modelsByUrl.set(a.baseUrl, new Set());
    modelsByUrl.get(a.baseUrl).add(a.model);
  }
  return { candidates: loaded, modelsByUrl };
}

// Only pre-submission media contention enters this queue. Wait for whichever
// slot frees up first, respecting the original order when several are free.
async function waitForMedia(hub, waiting, deadline, signal) {
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    for (const [i, candidate] of waiting.entries()) {
      const release = acquire(hub, "media:" + candidate.id);
      if (release) {
        waiting.splice(i, 1);
        return { candidate, release };
      }
    }
    await delay(Math.min(150, Math.max(0, deadline - Date.now())), undefined, {
      signal,
    });
  }
}

export async function route(
  hub,
  { provider, purpose = "chat", account, signal, check = probe, grokFallback, model },
  execute,
) {
  signal?.throwIfAborted();
  const reasons = [];
  let localSelection;
  // A pending candidate can be removed or replaced while an earlier
  // account is being probed. Pin the same registration through queueing.
  const registrations = new Map();
  let candidates = hub.transaction(() => {
    const list = hub.candidates(provider, purpose, account, { grokFallback });
    for (const a of list) registrations.set(a.id, hub.registration(a.id));
    return list;
  });
  if (provider === "local" && model !== undefined) {
    candidates = candidates.filter((a) => a.model === model);
    if (!candidates.length)
      throw new NoAvailableAccount(provider, "No eligible local account matches the requested Model ID or modelAlias. Check hub_accounts.");
  } else if (provider === "local" && !account && new Set(candidates.map((a) => a.model)).size > 1) {
    localSelection = await selectLoadedModel(hub, candidates, signal);
    candidates = localSelection.candidates;
  }
  let lastRejection;
  const pending = [...candidates],
    waiting = [];
  let mediaDeadline;
  while (pending.length || waiting.length) {
    signal?.throwIfAborted();
    const retry = pending.length ? null : await waitForMedia(hub, waiting, mediaDeadline, signal);
    const candidate = pending.shift() ?? retry?.candidate;
    if (!candidate) break;
    let releaseUse;
    try {
      if (!account && hub.cooling(candidate.id)) {
        reasons.push(hub.callId(candidate.id) + "=cooldown");
        continue;
      }
      releaseUse = acquire(hub, "use:" + candidate.id + ":" + randomUUID(), {
        excludes: "auth:" + candidate.id,
      });
      if (hub.registration(candidate.id) !== registrations.get(candidate.id)) {
        reasons.push("registration-changed");
        continue;
      }
      if (!releaseUse) {
        hub.event(candidate.id, purpose, "skipped");
        reasons.push(hub.callId(candidate.id) + "=signing-in");
        continue;
      }
      let status;
      const runtime = {};
      try {
        status = await serialized(
          hub,
          "probe:" + candidate.id,
          signal,
          () =>
            check === probe
              ? probeUnderLock(hub, candidate, purpose, signal, { checkLimits: !account && candidates.length > 1, localSelection, runtime })
              : check(hub, candidate, purpose, signal),
          retry ? Math.max(0, mediaDeadline - Date.now()) : 90000,
        );
      } catch (e) {
        if (!(e instanceof BusyError)) throw e;
        status = "busy";
      }
      const a = provider === "local" ? currentLocalAccount(hub, candidate) : hub.get(candidate.id);
      // A catalog-only endpoint can load on demand. Do not choose one
      // automatically or as a fallback from an explicitly unloaded server.
      if (
        runtime.unverified &&
        !account &&
        (model === undefined || reasons.some((reason) => reason.endsWith("=model-unloaded")))
      ) {
        reasons.push(hub.callId(a.id) + "=unverified");
        continue;
      }
      if (status === "model-state-changed")
        throw new LlmRouterError(
          "Local model availability changed. Refresh hub_accounts with checkLocal=true or specify a model. No message submitted.",
          { code: "LOCAL_MODEL_CHANGED", notSubmitted: true, retryable: false },
        );
      if (!a.enabled || !usable(status)) {
        hub.event(a.id, purpose, "skipped");
        reasons.push(hub.callId(a.id) + "=" + (a.enabled ? status : "disabled"));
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
          // Pass only this request's verified model capability to the local
          // agent. A follow-up may be served with a different context size.
          const selected = runtime.contextTokens ? { ...a, contextTokens: runtime.contextTokens } : a;
          return withAccount(hub, selected, () => execute(selected));
        };
        if (retry || ["chat", "search"].includes(purpose)) result = await call();
        else {
          mediaDeadline ??= Date.now() + 60000;
          const remaining = Math.max(0, mediaDeadline - Date.now());
          const wait = pending.length || waiting.length ? Math.min(250, remaining) : remaining;
          result = await serialized(hub, "media:" + a.id, signal, call, wait);
        }
      } catch (e) {
        const busy = !entered && e instanceof BusyError;
        const skipped = busy || e instanceof NotSubmitted;
        hub.event(a.id, purpose, skipped ? "skipped" : "error", Date.now() - at);
        if (!skipped) throw e;
        if (busy) {
          waiting.push(a);
          continue;
        }
        if (e.cause) lastRejection = e.cause;
        if (e.cooldown > 0) hub.cool(a.id, Math.min(3600000, e.cooldown));
        const reason =
          e.message === "Request requires an OpenAI Images API key"
            ? "api-key-required"
            : e.safeCode === "SOUND_NOT_READY"
              ? "sound-plugin-unavailable"
              : "rejected";
        reasons.push(hub.callId(a.id) + "=" + reason);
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
      releaseUse?.();
      retry?.release();
    }
  }
  reasons.push(...waiting.map((a) => hub.callId(a.id) + "=busy"));
  signal?.throwIfAborted();
  if (provider === "local" && reasons.some((reason) => reason.endsWith("=model-unloaded")))
    throw new LlmRouterError(
      "The requested local model is not loaded. Load it on the server before retrying. No model was switched.",
      { code: "LOCAL_MODEL_UNLOADED", notSubmitted: true, retryable: false },
    );
  if (provider === "local" && reasons.some((reason) => reason.endsWith("=unverified")))
    throw localUnverified();
  throw new NoAvailableAccount(
    provider,
    "No available " + provider + " account (" + reasons.join(", ") + ")",
    { cause: lastRejection },
  );
}
