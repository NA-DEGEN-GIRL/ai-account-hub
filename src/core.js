import { workspaceTurn, workspaceOutcome } from "./hub/workspace-agent.js";
import { pathHelp } from "./hub/paths.js";
import { current } from "./hub/context.js";
import { literalGrokPrompt } from "./grok-prompt.js";
import { requestOwners } from "./hub/call-id-view.js";
import { askLocal } from "./hub/local-chat.js";
import { localWorkspace } from "./hub/local-agent.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  IS_WINDOWS, LlmRouterError, defaultStateDir, makeNonce, normalizeTimeout, validateNonce,
  ensurePrivateDir, writePrivateFile, safeFilePart, throwIfAborted, pathExists, atomicWrite
} from "./runtime.js";
import { HOST_SESSION_ENV, childEnv, findExecutable, resolveTmuxArgv, runCommand } from "./process.js";
import {
  PROVIDERS, normalizeProvider, providerConfig, defaultWorkDir, resolveModel, resolveEffort, effortArgs,
  resolvePermissions, resolveInputMode, resolveOutputMode, resolveLaunch, requestDirFor, shellQuote,
  filePointerLine, headlessInput, normalizeHeadlessProvider, currentLocalAccount
} from "./providers.js";
export * from "./providers.js";
export { listRequests, pruneState } from "./history.js";
import { parseTurn, claimTurn, releaseTurn, busy, claimDialog } from "./turns.js";
import { reserveRequest, trackRequest, getRequest, finishRequest, publicResult, summary } from "./history.js";
import { headlessAnswer, isFileReceipt, locateMarkers } from "./markers.js";

export {
  LlmRouterError, defaultStateDir, makeNonce, normalizeTimeout, validateNonce, ensurePrivateDir, writePrivateFile
} from "./runtime.js";
export { runCommand, findExecutable, terminateChildren } from "./process.js";
export { locateMarkers } from "./markers.js";

const DEFAULT_CAPTURE_LINES = 4000;
// A wait for an answer runs in windows: at the end of one it goes on for
// another while the CLI is still visibly working, up to a total cap, and stops
// early when the screen has not changed for the stall time. The cap stays under
// the 30 minutes MCP clients are usually given for one tool call.
const DEFAULT_TIMEOUT_MS = 600000;
const DEFAULT_MAX_WAIT_MS = 1500000;
const DEFAULT_STALL_MS = 300000;
// Headless CLIs print nothing while they work, so only the cap applies.
const DEFAULT_HEADLESS_TIMEOUT_MS = DEFAULT_MAX_WAIT_MS;
const DEFAULT_POLL_MS = 300;
const DEFAULT_READY_TIMEOUT_MS = 60000;
const DEFAULT_COLUMNS = 160;
const DEFAULT_ROWS = 50;
const SUBMIT_RETRIES = 2;
const PROGRESS_INTERVAL_MS = 5000;
// tmux client calls; a busy tmux-windows server can take seconds to answer.
// ConPTY control processes can take more than 15 s to start on a busy
// Windows host. This bounds one control command, never the model response.
const TMUX_TIMEOUT_MS = IS_WINDOWS ? 30000 : 15000;
// Lines at the bottom of the screen where a CLI draws its input prompt.
const READY_LINES = 12;
// How long a session that was already running may take to look ready.
const REATTACH_TIMEOUT_MS = 15000;

// Startup screens that would swallow the first request. `choose` dialogs are
// answered by moving the selection to the matching option; `keys` dialogs by
// sending those keys; the others need the user.
const STARTUP_DIALOGS = [
  { kind: "trust", test: /Do you trust this workspace\?[\s\S]*Trust and continue/i, choose: /Trust and continue/i },
  { kind: "trust", test: /Do you trust the contents of this project\?/i, choose: /Yes, I trust/i },
  { kind: "trust", test: /Yes, I trust this folder/i, choose: /Yes, I trust this folder/i },
  { kind: "trust", test: /Do you trust the files in this folder\?/i, choose: /Yes, proceed/i },
  { kind: "trust", test: /Trust this folder\?/i, choose: /Trust and continue/i },
  {
    kind: "trust",
    test: /Do you trust the contents of this directory\?[\s\S]*Yes, continue/i,
    choose: /Yes, continue/i
  },
  {
    kind: "trust",
    test: /Do you trust the contents of this directory\?[\s\S]*Yes, proceed/i,
    keys: ["y"]
  },
  { kind: "update", test: /Update available[\s\S]*\bSkip\b/i, keys: ["Escape"] },
  // Muse Code's first-run palette picker can be dismissed without saving
  // a preference. Require both the distinct title and explicit skip hint.
  {
    kind: "notice",
    test: /Colors for your terminal['’]s background[\s\S]*Match my terminal[\s\S]*Enter save\s*·\s*Esc skip/i,
    keys: ["Escape"]
  },
  // Shown the first time Claude Code runs with --dangerously-skip-permissions,
  // which the router passes on purpose.
  { kind: "bypass", test: /Bypass Permissions mode/i, choose: /Yes, I accept/i },
  // The fullscreen renderer would leave no scrollback to read answers from.
  { kind: "notice", test: /Try the new fullscreen renderer\?/i, choose: /Not now/i },
  { kind: "onboarding", test: /Choose the text style that looks best/i },
  {
    kind: "login",
    test: /Select login method|Please log ?in|Log ?in to continue|Sign ?in with|not logged in|Authenticate with/i
  },
  // Unknown variants: never type a request into them.
  { kind: "trust", test: /Do you trust\b|\btrust (?:this|the) (?:folder|directory|project|workspace)\?/i }
];

// Questions a CLI asks while it works (tool permissions, menus); text typed
// while one is open would answer it. Only the shape of a menu counts, because
// answers use the same phrases ("Do you want to proceed?").
// "❯ 1. Yes", Muse Code's "⟩ 1  Yes", or Grok's "3 (•) Yes" radio buttons.
const MENU_SELECTED =
  /^[ \t]*(?:│[ \t]*)?(?:[❯›>▸●][ \t]*\d+\.[ \t]+\S|⟩[ \t]+\d+[ \t]+\S|\d+[ \t]+\([•●]\)[ \t]+\S)/;
const MENU_OPTION =
  /^[ \t]*(?:│[ \t]*)?(?:(?:[❯›>▸●][ \t]*)?\d+\.[ \t]+\S|\d+[ \t]{2,}\S|\d+[ \t]+\([○•●]\)[ \t]+\S)/;
const PENDING_PROMPT_YES_NO = /(?:\(\s*y(?:es)?\s*\/\s*n(?:o)?\s*\)|\[\s*y(?:es)?\s*\/\s*n(?:o)?\s*\])\s*[:?]?\s*$/i;
const UNNUMBERED_CHOICE = /^(?:│\s*)?[❯›>▸⟩●]\s+(?:yes\b|no\b|allow\b|deny\b|trust and continue\b|approve\b|reject\b)/i;
const DECISION_FOOTER = /^(?:[↑↓─└╰│╭┌┘⏎]|tab\b|esc\b|enter\b|return\b|ctrl\+|\? for shortcuts|[>❯›]$)/i;

const sessionLocks = new Map();
export async function checkProviders() {
  const env = childEnv();
  let tmux;
  try {
    tmux = { available: true, version: await tmuxVersion(), path: findExecutable("tmux", env) };
  } catch (error) {
    tmux = { available: false, error: error.message, path: findExecutable("tmux", env) };
  }
  return {
    platform: process.platform,
    tmux,
    providers: Object.values(PROVIDERS).map((provider) => {
      const resolvedPath = findExecutable(provider.executable, env);
      return {
        id: provider.id,
        executable: provider.executable,
        available: resolvedPath !== null,
        path: resolvedPath
      };
    })
  };
}

export function markerSet(provider, nonce) {
  const config = providerConfig(provider);
  validateNonce(nonce);
  return {
    nonce,
    startMarker: `${config.envName}_TMUX_STARTED:${nonce}`,
    doneMarker: `${config.envName}_TMUX_DONE:${nonce}`,
    startPrefix: `${config.envName}_TMUX_STARTED:`,
    donePrefix: `${config.envName}_TMUX_DONE:`
  };
}

export function validateSessionName(sessionName) {
  // tmux turns "." and ":" in session names into "_", so names with them could
  // never be found again.
  if (typeof sessionName !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(sessionName)) {
    throw new LlmRouterError(
      "sessionName must be 1-120 chars and contain only letters, numbers, underscore, or dash",
      { sessionName }
    );
  }
}

export function normalizeDimension(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 20) {
    throw new LlmRouterError("terminal dimensions must be numbers >= 20", { value });
  }
  return Math.trunc(parsed);
}

export async function runTmux(args, options = {}) {
  const account = current()?.account;
  options = { timeoutMs: TMUX_TIMEOUT_MS, ...options };
  // tmux-windows creates a local socket under TEMP. A nested profile can
  // exceed its socket path limit. Shorten only the tmux runtime directory,
  // retaining the account's original temp directories inside the pane.
  const profile = current()?.env;
  if (IS_WINDOWS && account && process.env.LOCALAPPDATA && Buffer.byteLength(profile.TEMP || "") > 84) {
    const short = path.join(process.env.LOCALAPPDATA, "Temp");
    if (short.length < profile.TEMP.length && await pathExists(short)) {
      const keys = ["TEMP", "TMP", "TMPDIR"];
      if (args[0] === "new-session") {
        const overrides = keys.flatMap((key) => ["-e", key + "=" + profile[key]]);
        args = [args[0], ...overrides, ...args.slice(1)];
      }
      options = { ...options, env: { ...options.env, TEMP: short, TMP: short, TMPDIR: short } };
    }
  }
  const tmuxArgs = [...tmuxGlobalArgs(), ...args];
  if (args[0] === "new-session" && account && process.platform === "linux" && process.env.AI_HUB_SYSTEMD_SCOPE === "1") {
    // A long-lived tmux server must not belong to the HTTP service's cgroup.
    // The scope launcher needs the user bus, isolated CLI profiles do not.
    const runtime = process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid();
    const bus = process.env.DBUS_SESSION_BUS_ADDRESS || "unix:path=" + runtime + "/bus";
    const clean = account.mode === "system" ? [] : ["/usr/bin/env", "-u", "DBUS_SESSION_BUS_ADDRESS", "-u", "XDG_RUNTIME_DIR"];
    return await runCommand("/usr/bin/systemd-run",
      ["--user", "--scope", "--quiet", "--collect", "--", ...clean, "tmux", ...tmuxArgs],
      { ...options, env: { ...options.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: bus } });
  }
  return await runCommand("tmux", tmuxArgs, options);
}

export async function tmuxVersion() {
  const result = await runCommand("tmux", ["-V"], { timeoutMs: TMUX_TIMEOUT_MS });
  return result.stdout.trim();
}

export async function hasSession(options = {}) {
  const sessionName = resolveSessionName(options.provider, options.sessionName);
  validateSessionName(sessionName);
  const result = await runTmux(["has-session", "-t", sessionTarget(sessionName)], {
    allowFailure: true,
    timeoutMs: TMUX_TIMEOUT_MS
  });
  if (options.strict && result.code !== 0) {
    // Match only tmux's own absence diagnostics. A broken wrapper or a
    // refused connection can also mention a missing file or server.
    const absent = /^(?:no server running(?: on .+)?|no sessions|can't find session: .+|error connecting to .+ \(No such file or directory\))$/i;
    if (result.code !== 1 || result.signal || !absent.test(result.stderr.trim()))
      throw new Error("Cannot determine whether the old tmux session is still running");
  }
  return result.code === 0;
}

// Provider request directories are shared by all registrations. A nonce and
// session name alone cannot prove that the current account owns an answer.
async function sessionRequest(dir, nonce, provider, sessionName) {
  const record = await getRequest(dir, nonce);
  const { hub, account } = current() ?? {};
  if (record && (record.nonce !== nonce || record.mode !== "tmux" || record.sessionName !== sessionName || record.provider !== provider))
    throw new LlmRouterError("This nonce belongs to a different request", { nonce, provider, sessionName });
  if (account && !record)
    throw new LlmRouterError(
      "Cannot verify this nonce because its request metadata is missing or expired. Inspect llm_tmux_status without a nonce. " +
      "Only if the active nonce matches and you have confirmed the CLI is idle, use llm_tmux_release with that nonce. " +
      "Never release a running or unverified turn.",
      { code: "TMUX_REQUEST_UNVERIFIED", status: "unknown", retryable: false, nonce, provider, sessionName }
    );
  if (account && (record.accountId !== account.id || requestOwners(hub)(record)?.id !== account.id))
    throw new LlmRouterError("Cannot verify this nonce for the selected account and session", { nonce, provider, sessionName });
  return record;
}

export async function killSession(options = {}) {
  const sessionName = resolveSessionName(options.provider, options.sessionName);
  validateSessionName(sessionName);
  const info = await paneInfo(sessionName).catch(() => null);
  return closeSession(sessionName, info);
}

async function closeSession(sessionName, info) {
  const pane = info?.active ? await safeCapture(sessionName, 240) : "";
  // Windows ConPTY can terminate the pane before Node receives a signal.
  // Let our idle handler discard private resume state before killing it.
  if (IS_WINDOWS && info?.permissions === "workspace" && info.custom === "0" &&
      !info.active && !info.dead && info.id && info.command?.endsWith(" (workspace)")) {
    const target = info.id + ":";
    try {
      await runTmux(["send-keys", "-t", target, "#hub-close", "Enter"], { timeoutMs: TMUX_TIMEOUT_MS });
      const deadline = Date.now() + 4000;
      do {
        await sleep(120);
        if (/Hub workspace (?:cleaned|cleanup pending)/.test(await safeCapture(sessionName, 8))) break;
      } while (Date.now() < deadline);
    } catch {
      // An old pane or one that already exited can still be closed below.
    }
  }
  const result = await runTmux(["kill-session", "-t", info?.id || sessionTarget(sessionName)], {
    allowFailure: true,
    timeoutMs: TMUX_TIMEOUT_MS
  });
  if (result.code === 0 && info?.active && info.requestDir) {
    const record = await sessionRequest(info.requestDir, info.active.nonce, info.active.provider, sessionName).catch(() => null);
    if (record?.mode === "tmux" && record.sessionName === sessionName && isOpenTurn(record)) {
      const fallbackPath = await writeFallbackFile({
        provider: record.provider, nonce: record.nonce, stateDir: path.resolve(info.requestDir, "../.."),
        title: "Session ended before a response was collected", paneTail: pane
      }).catch(() => null);
      await finishRequest(info.requestDir, record, {
        sessionEnded: true, fallbackPath, exitStatus: info.deadStatus,
        ...(hasPendingPrompt(pane) ? { lastBlocker: "awaiting_approval" } : {})
      }).catch(() => {});
    }
  }
  return result.code === 0;
}

// For a manually resolved turn that produced neither a done marker nor a
// usable file. This never sends keys or stops the provider.
export async function releaseSessionTurn(options = {}) {
  const provider = normalizeProvider(options.provider);
  const sessionName = resolveSessionName(provider, options.sessionName);
  validateSessionName(sessionName);
  const nonce = requireNonce(options.nonce);
  validateNonce(nonce);
  const info = await paneInfo(sessionName);
  if (info?.active?.nonce !== nonce || info.active.provider !== provider) {
    throw new LlmRouterError("Only the current active nonce can be released", { activeNonce: info?.active?.nonce ?? null });
  }
  await releaseTurn(runTmux, sessionName, info.active);
  const requestDir = info.requestDir || requestDirFor(provider, options.stateDir || defaultStateDir());
  const record = await sessionRequest(requestDir, nonce, provider, sessionName).catch(() => null);
  if (isOpenTurn(record)) {
    await finishRequest(requestDir, record, { status: "released" });
  }
  return { provider, sessionName, nonce, released: true };
}

export async function ensureSession(options = {}) {
  const sessionName = resolveSessionName(options.provider, options.sessionName);
  validateSessionName(sessionName);
  return await withSessionLock(sessionKey(sessionName), () => openSession(options), options.signal);
}

// ensureSession without the session lock, for callers that hold it.
async function openSession(options) {
  const provider = normalizeProvider(options.provider);
  const config = providerConfig(provider);
  const sessionName = resolveSessionName(provider, options.sessionName);
  validateSessionName(sessionName);
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  const timeoutMs = normalizeTimeout(options.timeoutMs, DEFAULT_READY_TIMEOUT_MS);
  const requested = options.model === undefined ? null : resolveModel(provider, options.model);
  const columns = normalizeDimension(options.columns, DEFAULT_COLUMNS);
  const rows = normalizeDimension(options.rows, DEFAULT_ROWS);

  throwIfAborted(options.signal);
  const version = await tmuxVersion();

  const permissions = resolvePermissions(provider, options.permissions);
  const customCommand = options.command ?? process.env[`LLM_ROUTER_MCP_${config.envName}_CMD`];
  if (permissions === "workspace" && (!options.cwd || customCommand))
    throw new LlmRouterError("Agent workspace requires cwd and the built-in launcher", { sent: false });
  function verifyPane(info) {
    // A managed client may not inherit an old full-access shell, an
    // unmarked pane, or a session from another Hub state directory.
    if (current()?.hub && (!info.provider || !info.requestDir ||
        path.relative(path.resolve(info.requestDir), requestDirFor(provider, stateDir)) !== "" ||
        (info.custom !== "1" && info.permissions !== permissions) ||
        (permissions === "workspace" && (info.custom === "1" || !info.cwd || path.relative(info.cwd, options.cwd) !== "")) ||
        (info.custom === "1" && options.allowCustom === false))) {
      throw new LlmRouterError("Incompatible tmux permissions or ownership. Start a new sessionName. Nothing sent.", {
        code: "SESSION_POLICY_MISMATCH", sessionName, sent: false, retryable: false,
      });
    }
    if (info.provider && info.provider !== provider) {
      throw new LlmRouterError("This session belongs to a different provider", { sessionName, provider: info.provider });
    }
  }

  let info = await paneInfo(sessionName);
  let replacedDeadSession = null;
  if (info?.dead) {
    // An exited pane still belongs to its original provider and policy.
    verifyPane(info);
    replacedDeadSession = {
      exitStatus: info.deadStatus,
      paneTail: tailLines(bottomLines(await safeCapture(sessionName, 200), 200), 60)
    };
    await closeSession(sessionName, info);
    info = null;
  }

  let created = false;
  let launch = null;
  let modelMismatch = null;
  if (!info && customCommand && options.allowCustom === false)
    throw new LlmRouterError("Custom command is disabled for this Hub connection", { sent: false });
  const launchOptions = !info && !customCommand && options.launchDefaults
    ? { ...options, ...options.launchDefaults() } : options;
  const selected = resolveModel(provider, launchOptions.model);
  const effort = resolveEffort(provider, launchOptions.effort, selected);
  if (info === null) {
    const envCwd = process.env[`LLM_ROUTER_MCP_${config.envName}_CWD`];
    const cwd = path.resolve(
      options.cwd || envCwd || (await ensureDefaultWorkDir(provider, stateDir))
    );
    // Only the router's own scratch workdir is trusted without asking, and
    // for Codex only when it is its own git root (Codex trusts the repository).
    const managed =
      !options.cwd &&
      !envCwd &&
      (provider !== "codex" || (await pathExists(path.join(cwd, ".git"))));
    const trust = options.trustCwd ?? managed;
    launch = resolveLaunch(provider, { ...launchOptions, stateDir, sessionName, cwd,
      ...(permissions === "workspace" ? {model:selected,effort} : {}) });
    if (launch.custom && options.effort !== undefined) {
      throw new LlmRouterError("Set effort directly in the custom tmux command");
    }
    // A running tmux server may still have the PATH from before installation.
    // Use the same official launcher that checkProviders and headless find.
    if (!launch.custom) launch.argv = resolveTmuxArgv(launch.argv);
    await ensurePrivateDir(requestDirFor(provider, stateDir));
    if (!(await pathExists(cwd))) {
      throw new LlmRouterError(`cwd does not exist: ${cwd}`, { provider, sessionName, cwd });
    }
    if (cwd.endsWith(";") || /[\t\r\n]/.test(cwd))
      throw new LlmRouterError("Unsupported tmux working directory", { sent: false });
    const target = paneTarget(sessionName);
    try {
      await runTmux(
        [
          "new-session",
          "-d",
          "-x",
          String(columns),
          "-y",
          String(rows),
          "-s",
          sessionName,
          "-c",
          (permissions === "workspace" ? requestDirFor(provider,stateDir) : cwd).replaceAll("#", "##"),
          ...(await hostEnvOverrides(version)),
          "--",
          ...launch.argv,
          ";",
          // Keep a pane whose CLI exits so its last output (an error, a login
          // request) can still be read.
          "set-option",
          "-w",
          "-t",
          target,
          "remain-on-exit",
          "on",
          ";",
          // Later calls (also from other MCP server processes) act on how the
          // session was started, not on their own options.
          "set-option",
          "-t",
          target,
          "@llm_router_trust",
          trust ? "1" : "0",
          ";",
          "set-option",
          "-t",
          target,
          "@llm_router_cwd",
          cwd,
          ";",
          "set-option",
          "-t",
          target,
          "@llm_router_model",
          launch.custom ? "" : selected,
          ";", "set-option", "-t", target, "@llm_router_provider", provider,
          ";", "set-option", "-t", target, "@llm_router_effort", launch.custom ? "" : effort || "",
          ";",
          "set-option",
          "-t",
          target,
          "@llm_router_command",
          launch.display,
          ";",
          "set-option",
          "-t",
          target,
          "@llm_router_custom",
          launch.custom ? "1" : "0",
          ";",
          "set-option",
          "-t",
          target,
          "@llm_router_permissions",
          launch.custom ? "" : permissions,
          ";",
          "set-option",
          "-t",
          target,
          "@llm_router_requests",
          requestDirFor(provider, stateDir)
        ],
        { timeoutMs: TMUX_TIMEOUT_MS }
      );
      created = true;
    } catch (error) {
      // Another MCP server process created it first; follow its record.
      if (!/duplicate session/i.test(error.message)) {
        throw error;
      }
      launch = null;
    }
    info = await paneInfo(sessionName);
    // Some tmux builds report the new pane before the final set-option
    // has become visible. Re-read metadata only, never relaunch or resubmit.
    if (created && current()?.hub) {
      for (let n = 0; n < 3 && info && !info.dead && !info.requestDir; n++) {
        throwIfAborted(options.signal);
        await sleep(100);
        info = await paneInfo(sessionName);
      }
    }
    if (!info) {
      throw new LlmRouterError(`tmux session ${sessionName} disappeared right after it was created`, {
        provider,
        sessionName
      });
    }
  }
  verifyPane(info);
  if (requested !== null && requested !== info.model) {
    modelMismatch = { requested: requested || "CLI default/latest", running: info.model || "unknown/default" };
  }
  const effortMismatch = options.effort !== undefined && effort !== info.effort
    ? { requested: effort, running: info.effort } : null;
  if ((modelMismatch || effortMismatch) && options.onModelMismatch === "error") {
    throw new LlmRouterError("The session's model or effort differs from this request. Choose a new sessionName.", {
      code: "MODEL_MISMATCH", sessionName, modelMismatch, effortMismatch
    });
  }

  // The trust answer is decided by how the session was started; a call can
  // only widen it by asking explicitly.
  if (options.trustCwd === true && options.cwd && info.cwd &&
      path.relative(path.resolve(options.cwd), path.resolve(info.cwd)) !== "")
    throw new LlmRouterError("Cannot approve a different folder on a reused session.", { code: "TRUST_PATH_MISMATCH" });
  const trustCwd = options.trustCwd ?? (info.trust === "1");
  // Sessions started with a custom command have no known input prompt. One
  // without a record (an older router version, or started by hand) is taken
  // to run the built-in CLI unless this call names a command.
  const custom = launch?.custom ?? isCustomSession(info, config, options.command);
  // A session that has shown its input prompt once is past its startup
  // screens; what it shows now is conversation. One that never got there (a
  // start that was cancelled or blocked) is still treated as starting.
  const readiness =
    info.ready === "1"
      ? { ready: true, actions: [], paneText: "" }
      : await waitUntilReady({
          sessionName,
          // The full time for a start the router began (perhaps in a call that
          // was cancelled); a short look at a session it knows nothing about.
          timeoutMs: created || info.custom ? timeoutMs : Math.min(timeoutMs, REATTACH_TIMEOUT_MS),
          readyPattern: readyPatternFor(config, custom, permissions),
          trustCwd,
          allowBypass: !current()?.hub && !custom && info.permissions === "full",
          signal: options.signal
        });

  if (readiness.ready && info.ready !== "1") {
    await runTmux(["set-option", "-t", paneTarget(sessionName), "@llm_router_ready", "1"], {
      allowFailure: true,
      timeoutMs: TMUX_TIMEOUT_MS
    });
  }

  const paneText = readiness.paneText || (await safeCapture(sessionName, 80));
  // Ready is a startup milestone, not permission to type over a later menu.
  if (readiness.ready && hasPendingPrompt(paneText, readyPatternFor(config, custom, permissions))) {
    readiness.ready = false;
    readiness.blocker = "dialog";
  }
  return {
    provider,
    sessionName,
    command: launch ? launch.display : info.command,
    cwd: info.cwd,
    requestDir: info.requestDir,
    permissions: info.permissions,
    created,
    running: !readiness.ended && !readiness.dead,
    sessionEnded: Boolean(readiness.ended || readiness.dead),
    ...(readiness.ended || readiness.dead ? { error: "CLI exited during session startup" } : {}),
    ready: readiness.ready,
    blocker: readiness.blocker || null,
    ...startupBlock(readiness.blocker, info.active?.nonce),
    exitStatus: readiness.exitStatus ?? null,
    timedOut: Boolean(readiness.timedOut),
    cancelled: Boolean(readiness.cancelled),
    custom,
    dialogsAnswered: readiness.actions,
    modelMismatch, effortMismatch,
    requestedModel: requested, runningModel: info.model || null, confirmedModel: null,
    requestedEffort: options.effort ?? null, effort: info.effort,
    activeNonce: info.active?.nonce ?? null,
    replacedDeadSession,
    attachCommand: attachCommand(sessionName),
    columns,
    rows,
    paneTail: tailLines(paneText, 80)
  };
}

export async function capturePane(options = {}) {
  const provider = normalizeProvider(options.provider);
  const sessionName = resolveSessionName(provider, options.sessionName);
  const lines = Math.max(1, Math.trunc(Number(options.lines || DEFAULT_CAPTURE_LINES)));

  validateSessionName(sessionName);
  return await capturePaneText(sessionName, lines);
}

export async function writeInputFile(options = {}) {
  const provider = options.provider ? normalizeHeadlessProvider(options.provider) : "shared";
  const markdown = options.markdown;
  if (typeof markdown !== "string" || markdown.length === 0) {
    throw new LlmRouterError("markdown must be a non-empty string");
  }

  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  const inputDir = path.join(stateDir, "inputs", provider);
  await ensurePrivateDir(inputDir);

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const requestedName = options.filename
    ? path.basename(options.filename)
    : `${timestamp}-${crypto.randomBytes(4).toString("hex")}.md`;
  const safeName = requestedName.replace(/[^A-Za-z0-9_.-]/g, "_");
  const filename = /\.(md|markdown)$/i.test(safeName) ? safeName : `${safeName}.md`;
  const inputPath = path.join(inputDir, filename);

  if (options.exclusive) {
    await fs.writeFile(inputPath, markdown, { mode: 0o600, flag: "wx" });
  } else {
    await writePrivateFile(inputPath, markdown);
  }
  return { inputPath, bytes: Buffer.byteLength(markdown, "utf8") };
}

async function readInput(options, provider, stateDir) {
  if ((options.inputPath === undefined) === (options.markdown === undefined)) {
    throw new LlmRouterError("Supply exactly one of inputPath or markdown");
  }
  if (options.inputPath !== undefined) {
    const inputPath = path.resolve(requireInputPath(options.inputPath));
    validateMarkdownPath(inputPath);
    return { inputPath, markdown: await fs.readFile(inputPath, "utf8") };
  }
  const { markdown, filename } = options;
  const write = (name) => writeInputFile({ provider, stateDir, markdown, filename: name, exclusive: true });
  const input = await write(filename).catch((error) => {
    if (error.code !== "EEXIST") throw error;
    return write(undefined);
  });
  return { inputPath: input.inputPath, markdown };
}

export async function sendInput(options = {}) {
  const provider = normalizeProvider(options.provider);
  const config = providerConfig(provider);
  const sessionName = resolveSessionName(provider, options.sessionName);
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  // Validated here; the wait itself is waitForResponse's.
  normalizeTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const nonce = options.nonce || makeNonce();
  const { startMarker, doneMarker } = markerSet(provider, nonce);
  const inputMode = resolveInputMode(provider, options.inputMode);

  validateSessionName(sessionName);
  const { inputPath, markdown } = await readInput(options, provider, stateDir);
  if (markdown.includes(startMarker) || markdown.includes(doneMarker)) {
    throw new LlmRouterError(
      "input file already contains the generated nonce markers; pass a different nonce",
      { inputPath, nonce }
    );
  }

  return await withSessionLock(sessionKey(sessionName), async () => {
    throwIfAborted(options.signal);
    const session = await openSession({
      provider,
      sessionName,
      command: options.command,
      permissions: options.permissions,
      cwd: options.cwd,
      // timeoutMs is for the answer; starting gets its own minute.
      timeoutMs: DEFAULT_READY_TIMEOUT_MS,
      stateDir,
      columns: options.columns,
      rows: options.rows,
      model: options.model,
      effort: options.effort,
      launchDefaults: options.launchDefaults,
      allowCustom: options.allowCustom,
      onModelMismatch: options.onModelMismatch,
      trustCwd: options.trustCwd,
      signal: options.signal
    });
    throwIfAborted(options.signal);
    if (!session.ready) {
      if (session.created && (session.blocker === "login" || session.blocker === "onboarding")) {
        // The router cannot finish these screens; start clean next time.
        await killSession({ provider, sessionName });
      }
      throw sessionNotReadyError(config, session);
    }
    if (session.activeNonce) {
      // A send can be followed by a later, independent send without a wait.
      // Only collect an unambiguous completion. An interrupted wait leaves
      // the live turn in place until its actual output appears.
      if (current()?.account)
        await sessionRequest(session.requestDir || requestDirFor(provider, stateDir), session.activeNonce, provider, sessionName);
      const markers = markerSet(provider, session.activeNonce);
      const found = locateMarkers(await capturePaneText(sessionName, DEFAULT_CAPTURE_LINES),
        markers.startMarker, markers.doneMarker);
      if (!found.confident) throw busy(sessionName, { provider, nonce: session.activeNonce });
      const previous = await waitForResponse({
        provider, sessionName, nonce: session.activeNonce, stateDir, timeoutMs: 4000, maxWaitMs: 4000, signal: options.signal
      });
      if (!previous.completed) throw busy(sessionName, { provider, nonce: session.activeNonce });
    }
    const screen = await capturePaneText(sessionName, null);
    if (hasPendingPrompt(screen, readyPatternFor(config, session.custom, session.permissions))) {
      throw new LlmRouterError(
        `${config.displayName} is waiting for an answer on its screen; attach with "${session.attachCommand}" and answer it, then retry.`,
        { ...session, ...startupBlock("dialog"), blocker: "prompt", paneTail: tailLines(screen, 40) }
      );
    }
    if ((await safeCapture(sessionName, DEFAULT_CAPTURE_LINES)).includes(startMarker)) {
      throw new LlmRouterError("this nonce was already used in the session; pass a different nonce", {
        nonce
      });
    }

    // Where the running CLI was allowed to read and write (--add-dir), which
    // may be another state directory than this call's.
    const outputMode = resolveOutputMode(provider, options.outputMode, session.permissions || undefined);
    const requestDir = session.requestDir || requestDirFor(config.id, stateDir);
    await ensurePrivateDir(requestDir);
    const answerPath = answerPathFor(requestDir, nonce);

    const prompt = buildPrompt({
      provider,
      mode: "tmux",
      inputPath,
      markdown,
      nonce,
      model: options.model,
      answerPath: outputMode === "file" ? answerPath : null
    });

    if (prompt.includes(startMarker) || prompt.includes(doneMarker)) {
      throw new LlmRouterError(
        "internal prompt unexpectedly contains full markers before the model can emit them",
        { provider, nonce }
      );
    }

    const promptPath = path.join(requestDir, `${safeFilePart(nonce)}.prompt.md`);
    const metadata = {
      mode: "tmux", provider, sessionName, nonce, inputPath, promptPath, inputMode, outputMode,
      promptBytes: Buffer.byteLength(prompt), requestedModel: session.requestedModel,
      runningModel: session.runningModel, effort: session.effort, permissions: session.permissions,
      answerPath: outputMode === "file" ? answerPath : null
    };
    throwIfAborted(options.signal);
    const active = await claimTurn(runTmux, sessionName, provider, nonce);
    let record;
    let pasting = false;
    try {
      record = await reserveRequest(requestDir, metadata);
      await writePrivateFile(promptPath, session.permissions === "workspace" ? markdown : prompt);

      let pastePath = promptPath;
      if (session.permissions === "workspace") {
        pastePath = path.join(requestDir, `${safeFilePart(nonce)}.line.txt`);
        await writePrivateFile(pastePath, "hub-turn " + nonce);
      } else if (inputMode === "file") {
        pastePath = path.join(requestDir, `${safeFilePart(nonce)}.line.txt`);
        await writePrivateFile(pastePath, filePointerLine(promptPath));
      } else if (IS_WINDOWS && current()?.hub && ["codex", "grok", "muse"].includes(provider) && !session.custom) {
        // An agent may be unable to open the external pointer file. ConPTY
        // interprets embedded newlines as Enter, so paste exactly one line.
        pastePath = path.join(requestDir, `${safeFilePart(nonce)}.line.txt`);
        await writePrivateFile(pastePath, singleLineRequest(prompt));
      }

      const submitted = await submitToTmux({
        sessionName,
        readyPattern: readyPatternFor(config, session.custom, session.permissions),
        pastePath,
        onPaste: () => { pasting = true; },
        nonce,
        startMarker,
        doneMarker,
        signal: options.signal
      });

      if (submitted.inputDirty) {
        throw new LlmRouterError("Enter withheld after paste. Inspect the input and clear any pending draft before releasing this turn. " + resumeWait,
          { code: "INPUT_UNCONFIRMED", inputDirty: true, submitAttempts: 0, attachCommand: session.attachCommand });
      }
      return {
        ...metadata,
        replacedDeadSession: session.replacedDeadSession,
        requestedEffort: session.requestedEffort,
        confirmedModel: null,
        effortMismatch: session.effortMismatch,
        ...(session.effortMismatch ? { warning: "The session uses a different or unknown effort" } : {}),
        startMarker,
        doneMarker,
        sent: true,
        submitAttempts: submitted.attempts,
        sessionCreated: session.created,
        dialogsAnswered: session.dialogsAnswered,
        ...(session.modelMismatch
          ? {
              modelMismatch: session.modelMismatch,
              warning: `the session runs ${session.modelMismatch.running}; kill it or use another sessionName to change the model`
            }
          : {}),
        attachCommand: session.attachCommand,
        sentAt: new Date().toISOString()
      };
    } catch (error) {
      if (!pasting) {
        if (record) await finishRequest(requestDir, record, { error: true, ...error.details }).catch(() => {});
        await releaseTurn(runTmux, sessionName, active).catch(() => {});
      } else {
        throw new LlmRouterError(error.message, {
          ...error.details, provider, sessionName, nonce, status: "unknown", retryable: false
        });
      }
      throw error;
    }
  }, options.signal);
}

const resumeWait = "Do not resend the request. Use llm_tmux_wait with the same provider, sessionName and nonce.";

// Both capture-pane and display-message can fail during a temporary socket
// outage. An inconclusive has-session is not an exit and must not end a turn.
function waitObserver(provider, sessionName, deadline, pollMs, signal) {
  return async (read) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) return { failure: { cancelled: true } };
      try {
        const value = await read();
        if (value !== null) return { value };
      } catch (error) {
        if (!error.details?.command) throw error;
      }
      const live = await hasSession({ provider, sessionName, strict: true }).catch(() => null);
      if (live === false) return { failure: { sessionEnded: true } };
      if (signal?.aborted) return { failure: { cancelled: true } };
      const left = deadline - Date.now();
      if (attempt === 2 || left <= 0) break;
      await sleep(Math.min(pollMs, 500, left));
    }
    return { failure: {
      status: "unknown", retryable: false, captureFailed: true,
      error: "Cannot verify the tmux turn because pane inspection failed. " + resumeWait
    } };
  };
}

// Saved replies remain available even when tmux cannot be contacted. The
// live capture loop below handles retries if a reply still needs collecting.
async function initialWaitPane(sessionName) {
  try {
    return await paneInfo(sessionName);
  } catch (error) {
    if (!error.details?.command) throw error;
    return null;
  }
}

export async function waitForResponse(options = {}) {
  const provider = normalizeProvider(options.provider);
  const config = providerConfig(provider);
  const sessionName = resolveSessionName(provider, options.sessionName);
  const requestedWindow = normalizeTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxWaitMs = normalizeTimeout(options.maxWaitMs, Math.max(requestedWindow, DEFAULT_MAX_WAIT_MS));
  const windowMs = Math.min(requestedWindow, maxWaitMs);
  const stallMs = normalizeTimeout(
    options.stallMs ?? process.env.LLM_ROUTER_MCP_STALL_MS,
    DEFAULT_STALL_MS
  );
  const pollMs = normalizeTimeout(options.pollMs, DEFAULT_POLL_MS);
  const { nonce, startMarker, doneMarker } = markerSet(
    provider,
    requireNonce(options.nonce)
  );
  const captureLines = options.captureLines || DEFAULT_CAPTURE_LINES;
  const startedAt = Date.now();
  const hardDeadline = startedAt + maxWaitMs;
  let deadline = startedAt + windowMs;
  let extensions = 0;
  const progress = progressReporter(options.onProgress, startedAt);
  let started = false;
  let startSeenAt = null;
  let lastPane = "";
  let lastChangeAt = Date.now();
  let nextPaneCheckAt = Date.now() + PROGRESS_INTERVAL_MS;
  let previousAnswer = null;
  let stableSince = 0;
  const observe = waitObserver(provider, sessionName, hardDeadline, pollMs, options.signal);

  validateSessionName(sessionName);
  const sessionInfo = await initialWaitPane(sessionName);
  const readyPattern = readyPatternFor(config, isCustomSession(sessionInfo, config), sessionInfo?.permissions);
  const promptIsStable = createPromptDetector(readyPattern);
  const requestDir = sessionInfo?.requestDir || requestDirFor(provider, options.stateDir || defaultStateDir());
  if (sessionInfo?.provider && sessionInfo.provider !== provider) {
    throw new LlmRouterError("This session belongs to a different provider", { sessionName, provider: sessionInfo.provider });
  }
  const record = await sessionRequest(requestDir, nonce, provider, sessionName);
  const stateDir = record ? path.resolve(requestDir, "../..") : path.resolve(options.stateDir || defaultStateDir());
  const answerPath = answerPathFor(requestDir, nonce);
  const expectFile = record?.outputMode !== "pane";
  const active = sessionInfo?.active;
  const finish = async (result) => {
    const value = publicResult({
      requestedModel: record?.requestedModel ?? null, runningModel: record?.runningModel ?? sessionInfo?.model ?? null,
      effort: record?.effort ?? sessionInfo?.effort ?? null, permissions: record?.permissions ?? sessionInfo?.permissions ?? null,
      ...result
    });
    if (record && (value.completed || value.sessionEnded || value.status === "awaiting_approval"))
      await finishRequest(requestDir, record, value);
    if (value.completed && active?.nonce === nonce && active.provider === provider) {
      await releaseTurn(runTmux, sessionName, active).catch(() => {});
    }
    return value;
  };

  // The session may exit after writing a reply and before a waiter observes
  // DONE. Preserve the text for inspection without claiming that a possibly
  // interrupted write, or any requested workspace action, finished.
  const interruptedAnswer = async () => {
    if (record?.outputMode !== "file") return {};
    const stat = await fs.lstat(answerPath).catch(() => null);
    if (!stat?.isFile() || stat.nlink !== 1) return {};
    const answer = await readAnswerFile(answerPath);
    if (answer === null) return {};
    return {
      answer, answerPath, answerSource: "file", answerComplete: false, retryable: false,
      warning: "The session ended before completion was confirmed. Inspect the saved reply before retrying."
    };
  };

  // A second waiter can publish a response and release this turn between
  // any two pane captures. Recheck before recording a less conclusive state.
  const saved = async (snapshot) => {
    if (!record) return null;
    const latest = snapshot ?? await sessionRequest(requestDir, nonce, provider, sessionName);
    if (!latest || isOpenTurn(latest)) return null;
    const base = {
      ...summary(latest), provider, sessionName, nonce, startMarker, doneMarker,
      started: latest.started ?? latest.status === "completed", timedOut: false, cancelled: false, recovered: true
    };
    const workspace = latest.permissions === "workspace" && ["partial", "failed", "blocked", "timed_out", "cancelled"].includes(latest.status);
    if (latest.status === "completed" || latest.status === "answer_missing" || workspace) {
      const responsePath = path.join(stateDir, "responses", provider, safeFilePart(nonce) + ".response.md");
      let answer = await readAnswerFile(responsePath);
      if (!workspace && answer === null && expectFile) {
        const late = await readAnswerFile(answerPath);
        if (late !== null) {
          const response = await writeResponseFile({ provider, stateDir, nonce, answer: late });
          answer = response.answer;
          base.answerPath = answerPath;
          await finishRequest(requestDir, record, { status: "completed", responsePath, answerPath });
        }
      }
      if (active?.nonce === nonce && active.provider === provider) {
        await releaseTurn(runTmux, sessionName, active).catch(() => {});
      }
      return publicResult({
        ...base, completed: true, answerMissing: answer === null, answer,
        answerSource: answer === null ? null : "saved", responsePath: answer === null ? null : responsePath,
        responseBytes: answer === null ? 0 : Buffer.byteLength(answer + "\n"),
        status: workspace ? latest.status : answer === null ? "answer_missing" : "completed",
        ...(workspace ? {
          ok: false, success: false, retryable: false,
          timedOut: latest.status === "timed_out", cancelled: latest.status === "cancelled",
          error: "Workspace turn " + latest.status + ". Check toolCalls and deniedTools."
        } : {}),
        ...(workspace && (latest.status === "partial" || (latest.status === "blocked" && latest.permissionDenials)) ? workspaceOutcome(latest) : {}),
        ...(answer === null ? { error: "The answer is unavailable", expectedAnswerPath: expectFile ? answerPath : null } : {})
      });
    }
    return publicResult({
      ...base, completed: false, sessionEnded: latest.status === "session_ended",
      released: latest.status === "released", answer: null, responsePath: null,
      ...(latest.status === "session_ended" ? await interruptedAnswer() : {})
    });
  };
  const existing = await saved(record);
  if (existing) return existing;
  let nextRecordCheck = Date.now() + 1000;
  const incomplete = async (state, title, error) => {
    const collected = await saved();
    if (collected) return collected;
    const fallbackPath = await writeFallbackFile({
      provider,
      stateDir,
      nonce,
      title: `${config.displayName} ${title}`,
      paneTail: lastPane,
      error
    });
    return finish({
      provider,
      sessionName,
      nonce,
      started,
      completed: false,
      timedOut: false,
      sessionEnded: false,
      cancelled: false,
      startMarker,
      doneMarker,
      startSeenAt,
      completedAt: null,
      answer: null,
      responsePath: null,
      fallbackPath,
      elapsedMs: Date.now() - startedAt,
      extensions,
      paneTail: tailLines(lastPane, 160),
      ...state,
      ...(state.sessionEnded ? await interruptedAnswer() : {}),
      ...(error ? { error: error instanceof Error ? error.message : String(error) } : {})
    });
  };

  const inspectionFailed = (failure) => incomplete(failure,
    failure.sessionEnded ? "tmux session ended before done marker" :
      failure.cancelled ? "tmux wait was cancelled before done marker" : "could not inspect the pane",
    failure.error
  );

  for (;;) {
    if (options.signal?.aborted) {
      return await incomplete({ cancelled: true }, "tmux wait was cancelled before done marker");
    }

    if (Date.now() >= nextRecordCheck) {
      const collected = await saved();
      if (collected) return collected;
      nextRecordCheck = Date.now() + 1000;
    }
    const { value: pane, failure } = await observe(() => capturePaneText(sessionName, captureLines));
    if (failure) return inspectionFailed(failure);
    if (pane !== lastPane) {
      lastPane = pane;
      lastChangeAt = Date.now();
    }
    const quietMs = Date.now() - lastChangeAt;

    const found = locateMarkers(pane, startMarker, doneMarker);
    if (found.started && !started) {
      started = true;
      startSeenAt = new Date().toISOString();
      await progress.report(`${config.displayName} started answering`, true);
    }

    // Markers sharing a line with other text may be a mention rather than the
    // real thing, and a done marker without a start means the start scrolled
    // out of the captured history: accept those once the pane has gone quiet.
    let completed = found.completed && (found.confident || quietMs >= 3000);
    const startLost = !found.completed && found.doneWithoutStart && quietMs >= 3000;
    // The answer file, when the model wrote one, is the answer; the pane is
    // the fallback. A written file also covers a forgotten done marker.
    let fileAnswer = expectFile && (completed || startLost || quietMs >= 3000)
      ? await readAnswerFile(answerPath) : null;
    const receiptOnly = expectFile && isFileReceipt(found.answer);
    if (expectFile && !fileAnswer && (completed || startLost) && (receiptOnly || !found.answer?.trim())) {
      const until = Math.min(Date.now() + 3500, hardDeadline);
      while (Date.now() < until && !fileAnswer) {
        if (options.signal?.aborted) return incomplete({ cancelled: true }, "wait was cancelled before the file arrived");
        await sleep(Math.min(200, until - Date.now()));
        fileAnswer = await readAnswerFile(answerPath);
      }
    }
    if (fileAnswer !== previousAnswer) {
      previousAnswer = fileAnswer;
      stableSince = Date.now();
    }
    if (fileAnswer && !completed && !startLost && quietMs >= 5000 && Date.now() - stableSince >= 1000 &&
        (started || record) && (!readyPattern || readyPattern.test(bottomLines(pane, READY_LINES))) &&
        !hasPendingPrompt(pane, readyPattern)) {
      completed = true;
    }
    if (completed || startLost) {
      const paneAnswer = completed && !receiptOnly && found.answer?.trim() ? found.answer : null;
      let answer = fileAnswer ?? paneAnswer;
      if (answer === null) {
        const collected = await saved();
        if (collected) return collected;
      }
      const answerSource = fileAnswer !== null ? "file" : answer !== null ? "pane" : null;
      let workspace = {};
      if (record?.permissions === "workspace") {
        try {
          workspace = JSON.parse(await fs.readFile(path.join(requestDir, safeFilePart(nonce)+".workspace.json"), "utf8"));
        } catch {
          workspace = {status:"failed",ok:false,success:false,error:"Missing workspace receipt. Inspect before retrying."};
        }
      }
      const response = await writeResponseFile({ provider, stateDir, nonce, answer });
      answer = response.answer ?? answer;
      const fallbackPath = answer !== null
        ? null
        : await writeFallbackFile({
            provider,
            stateDir,
            nonce,
            title: `${config.displayName} finished without a recoverable answer`,
            paneTail: lastPane,
            full: true
          });
      return finish({
        provider,
        sessionName,
        nonce,
        started: found.started || started,
        completed: true,
        timedOut: false,
        sessionEnded: false,
        cancelled: false,
        startMissing: !started,
        answerMissing: answer === null,
        expectedAnswerPath: expectFile ? answerPath : null,
        ...(answer === null ? { error: "Done marker found but no answer was available" } : {}),
        answerSource,
        ...workspace,
        answerPath: fileAnswer !== null ? answerPath : null,
        startMarker,
        doneMarker,
        startSeenAt,
        completedAt: new Date().toISOString(),
        elapsedMs: Date.now() - startedAt,
        extensions,
        answer,
        responsePath: response.responsePath,
        responseBytes: response.bytes,
        fallbackPath,
        paneTail: tailLines(lastPane, 120)
      });
    }

    const pending = promptIsStable(pane, quietMs);
    if (sessionInfo?.dead || pending || quietMs >= stallMs || Date.now() >= nextPaneCheckAt || Date.now() >= hardDeadline) {
      nextPaneCheckAt = Date.now() + PROGRESS_INTERVAL_MS;
      const { value: info, failure } = sessionInfo?.dead
        ? { value: sessionInfo }
        : await observe(() => paneInfo(sessionName));
      if (failure) return inspectionFailed(failure);
      if (info.dead) {
        return await incomplete(
          { sessionEnded: true, exitStatus: info?.deadStatus ?? null },
          info?.deadStatus != null
            ? `exited (status ${info.deadStatus}) before done marker`
            : "tmux session ended before done marker"
        );
      }
      await progress.report(
        started
          ? `${config.displayName} is answering`
          : `waiting for ${config.displayName} to start`
      );
    }

    // A question on the screen would hold the request until the timeout; hand
    // it back to the caller instead. Streaming text keeps changing, a question
    // waits.
    if (pending) {
      return await incomplete(
        pendingTurn(sessionName),
        "is waiting for an answer on its screen before done marker"
      );
    }

    // A working TUI animates a spinner or a timer; a screen frozen this long
    // belongs to a CLI that is stuck, not busy.
    if (quietMs >= stallMs) {
      return await incomplete(
        { stalled: true, attachCommand: attachCommand(sessionName) },
        `showed no activity for ${Math.round(quietMs / 1000)}s before done marker`
      );
    }

    // Checked after a look at the screen, so a wait always reads it once.
    if (Date.now() > deadline) {
      // Still working: give it another window, up to the cap.
      if (Date.now() - lastChangeAt < stallMs && deadline < hardDeadline) {
        deadline = Math.min(deadline + windowMs, hardDeadline);
        extensions += 1;
        await progress.report(`${config.displayName} is still working; waiting longer`, true);
      } else {
        break;
      }
    }

    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }

  return await incomplete({ timedOut: true }, "tmux wait timed out before done marker");
}

export async function waitForStart(options = {}) {
  const provider = normalizeProvider(options.provider);
  const sessionName = resolveSessionName(provider, options.sessionName);
  const timeoutMs = normalizeTimeout(options.timeoutMs, 30000);
  const pollMs = normalizeTimeout(options.pollMs, DEFAULT_POLL_MS);
  const { nonce, startMarker, doneMarker } = markerSet(
    provider,
    requireNonce(options.nonce)
  );
  const deadline = Date.now() + timeoutMs;
  let lastPane = "";
  let previousPane = null;
  let changedAt = Date.now();
  let nextPaneCheckAt = Date.now() + PROGRESS_INTERVAL_MS;

  validateSessionName(sessionName);
  const config = providerConfig(provider);
  const observe = waitObserver(provider, sessionName, deadline, pollMs, options.signal);
  const info = await initialWaitPane(sessionName);
  if (info?.provider && info.provider !== provider)
    throw new LlmRouterError("This session belongs to a different provider", { sessionName, provider: info.provider });
  const dir = info?.requestDir || requestDirFor(provider, options.stateDir || defaultStateDir());
  const record = current()?.account && await sessionRequest(dir, nonce, provider, sessionName);
  const readyPattern = readyPatternFor(config, isCustomSession(info, config), info?.permissions);

  const result = (state) => ({
    provider,
    sessionName,
    nonce,
    started: false,
    completed: false,
    timedOut: false,
    cancelled: false,
    sessionEnded: false,
    startMarker,
    doneMarker,
    startSeenAt: null,
    paneTail: tailLines(lastPane, 160),
    ...state
  });

  while (info?.dead || Date.now() <= deadline) {
    if (options.signal?.aborted) {
      return result({ cancelled: true });
    }
    const { value: pane, failure } = await observe(() =>
      capturePaneText(sessionName, options.captureLines || DEFAULT_CAPTURE_LINES)
    );
    if (failure) return result(failure);
    lastPane = pane;
    const found = locateMarkers(lastPane, startMarker, doneMarker);

    if ((found.started && !info?.dead) || found.completed || found.doneWithoutStart) {
      return result({
        started: found.started,
        completed: found.completed || found.doneWithoutStart,
        startSeenAt: found.started ? new Date().toISOString() : null,
        paneTail: tailLines(lastPane, 120)
      });
    }
    if (lastPane !== previousPane) {
      previousPane = lastPane;
      changedAt = Date.now();
    }
    const question = (Date.now() - changedAt >= 3000 || permissionMenu(lastPane)) && hasPendingPrompt(lastPane, readyPattern);
    if (info?.dead || question || Date.now() >= nextPaneCheckAt || Date.now() + pollMs >= deadline) {
      nextPaneCheckAt = Date.now() + PROGRESS_INTERVAL_MS;
      const check = info?.dead ? { value: info } : await observe(() => paneInfo(sessionName));
      if (check.failure) return result(check.failure);
      if (check.value.dead) {
        const ended = result({ sessionEnded: true, exitStatus: check.value.deadStatus, started: found.started });
        if (record && isOpenTurn(record)) await finishRequest(dir, record, ended);
        return ended;
      }
    }
    if (question) {
      const pending = result(pendingTurn(sessionName));
      if (record && isOpenTurn(record)) await finishRequest(dir, record, pending);
      return pending;
    }

    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }

  return result({ timedOut: true });
}


export async function tmuxAsk(options = {}) {
  const sent = await sendInput(options);
  try {
    options.onSent?.();
    const waited = await waitForResponse({ ...options, provider: sent.provider, sessionName: sent.sessionName, nonce: sent.nonce });
    return { ...sent, ...waited, mode: "tmux" };
  } catch (error) {
    // The paste succeeded. Even an unexpected wait failure must retain the
    // recovery handle and must never cause the provider to be called again.
    return publicResult({
      ...sent, mode: "tmux", completed: false, status: "unknown", retryable: false,
      error: error.message + " " + resumeWait
    });
  }
}

async function localHeadlessAsk(options) {
  const { account, hub } = current();
  if (account?.provider !== "local" || account.mode !== "local")
    throw new LlmRouterError("Local chat requires a managed local account");
  const provider = "local";
  const nonce = options.nonce ?? makeNonce();
  validateNonce(nonce);
  throwIfAborted(options.signal);
  const timeoutMs = normalizeTimeout(options.timeoutMs, DEFAULT_HEADLESS_TIMEOUT_MS);
  const { inputPath, markdown } = await readInput(options, provider, hub.state);
  const agent = options.permissions === "workspace";
  const metadata = {
    provider, nonce, mode: "headless", inputPath, inputMode: "http", imageCount: options.images?.length ?? 0,
    ...(agent ? { permissions: "workspace" } : {}),
    promptBytes: Buffer.byteLength(markdown), model: account.model, requestedModel: options.model ?? null,
    requestedEffort: options.effort ?? account.effort ?? undefined
  };
  return trackRequest(requestDirFor(provider, hub.state), metadata, async () => {
    const started = Date.now();
    let result;
    try {
      result = await withHeadlessProgress({ displayName: "local model" }, options.onProgress, () => {
        // Reading a prompt and reserving its nonce both yield after preflight.
        // Check the selected endpoint again immediately before the POST.
        const live = currentLocalAccount(hub, account);
        if (!live.enabled) throw new LlmRouterError("Local account was disabled before submission");
        const input = {
          prompt: markdown, mediaPaths: options.mediaPaths,
          images: options.images, model: options.model, effort: options.effort, timeoutMs
        };
        return agent
          ? localWorkspace(hub, account, { ...input, cwd: options.cwd, hubMedia: options.hubMedia, contextTokens: account.contextTokens }, options.signal)
          : askLocal(live,input,options.signal);
      });
      const response = await writeResponseFile({ provider, stateDir: hub.state, nonce, answer: result.answer });
      return publicResult({
        ...metadata, ...result, success: result.success ?? true, elapsedMs: Date.now() - started,
        responsePath: response.responsePath, responseBytes: response.bytes
      });
    } catch (error) {
      if (agent && result?.toolCalls)
        throw new LlmRouterError("Saving the answer failed. Check toolCalls before retrying.", {
          nonce, toolCalls: result.toolCalls, deniedTools: result.deniedTools, retryable: false
        });
      if (agent && error.details?.toolCalls)
        throw new LlmRouterError(error.message, { ...error.details, nonce });
      if (error.name === "TimeoutError" || options.signal?.reason?.name === "TimeoutError")
        throw new LlmRouterError("Local chat timed out", { timedOut: true });
      throwIfAborted(options.signal);
      throw error;
    }
  });
}

export async function headlessAsk(options = {}) {
  const provider = normalizeHeadlessProvider(options.provider);
  if (provider === "local") return localHeadlessAsk(options);
  const config = providerConfig(provider);
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  const timeoutMs = normalizeTimeout(options.timeoutMs, DEFAULT_HEADLESS_TIMEOUT_MS);
  const nonce = options.nonce || makeNonce();
  const { startMarker, doneMarker } = markerSet(provider, nonce);
  throwIfAborted(options.signal);
  const model = resolveModel(provider, options.model);
  const effort = resolveEffort(provider, options.effort, model);
  const { inputPath, markdown } = await readInput(options, provider, stateDir);
  // A video run has a native tool receipt and an MP4. Requesting a text
  // start marker before any action can end the headless turn prematurely.
  let prompt = options.permissions === "workspace" || (options.museVideo && provider === "muse") ? markdown : buildPrompt({
    provider,
    mode: "headless",
    inputPath,
    markdown,
    nonce,
    model: options.model
  });
  if (prompt.includes(startMarker) || prompt.includes(doneMarker)) {
    throw new LlmRouterError(
      "internal prompt unexpectedly contains full markers before the model can emit them",
      { provider, nonce }
    );
  }

  const requestDir = path.join(stateDir, "requests", config.id);
  const responseDir = path.join(stateDir, "responses", config.id);
  await ensurePrivateDir(requestDir);
  await ensurePrivateDir(responseDir);
  const promptPath = path.join(requestDir, `${safeFilePart(nonce)}.headless.prompt.md`);
  const { inputMode, checkEnd } = options.permissions === "workspace"
    ? {inputMode:"workspace",checkEnd:false} : headlessInput(provider, options.inputMode, Buffer.byteLength(prompt));
  const receipt = checkEnd ? "ROUTER_INPUT_END_" + crypto.randomUUID() : null;
  if (receipt) {
    prompt += "\nVerification line. After reading the entire request, print this exact token on its own line " +
      "immediately before the done marker. Omit it if you skipped any input.\n" + receipt + "\n";
  }
  const promptBytes = Buffer.byteLength(prompt);

  const cwd =
    options.cwd ||
    process.env[`LLM_ROUTER_MCP_${config.envName}_CWD`] ||
    (await ensureDefaultWorkDir(provider, stateDir));
  if (!(await pathExists(cwd))) {
    throw new LlmRouterError(`cwd does not exist: ${cwd}`, { provider, cwd });
  }
  const metadata = {
    provider, nonce, mode: options.museVideo ? "muse-agent" : "headless", cwd, inputPath, promptPath,
    inputMode, promptBytes, model: model || "CLI default/latest", requestedModel: options.model ?? null,
    runningModel: model || null, effort, permissions: options.museVideo ? "scoped" : resolvePermissions(provider, options.permissions)
  };
  return trackRequest(requestDir, metadata, async () => {
    await writePrivateFile(promptPath, prompt);
    options.onPrepared?.();
    const run = await withHeadlessProgress(config, options.onProgress, () =>
      metadata.permissions === "workspace" ? workspaceTurn({
        provider, model, effort, home: current().hub.home, execution: current().hub.workspaceExecution,
        cwd, prompt:markdown, timeoutMs, signal:options.signal
      }) : runHeadlessProvider({
        provider, model, effort, inputMode, checkEnd,
        permissions: metadata.permissions,
        prompt,
        promptPath,
        outputPath: path.join(responseDir, `${safeFilePart(nonce)}.last-message.md`),
        cwd,
        timeoutMs,
        signal: options.signal,
        museVideo: options.museVideo,
        museSessionId: options.museSessionId,
        museImages: options.museImages
      })
    );

    const raw = await writeRawResponseFile({
      provider,
      stateDir,
      nonce,
      stdout: run.stdout,
      stderr: run.stderr,
      code: run.code
    });
    const output = await readHeadlessOutput(run);
    const inputEndConfirmed = receipt ? output.split(/\r?\n/).some((line) => line.trim() === receipt) : null;
    const found = locateMarkers(output, startMarker, doneMarker, { raw: true });
    const clean = receipt ? output.replaceAll(receipt, "") : output;
    const body = headlessAnswer(clean, startMarker, doneMarker).trimEnd();
    const denied = !run.timedOut && !run.cancelled && run.permissionDenials;
    const success = run.code === 0 && !run.protocolError && !denied && Boolean(body.trim());
    const answer = success || denied || metadata.permissions === "workspace" ? body || null : null;
    const response = await writeResponseFile({ provider, stateDir, nonce, answer });

    return publicResult({
      ...metadata,
      mode: "headless",
      startMarker,
      doneMarker,
      confirmedModel: run.confirmedModel ?? null,
      requestedEffort: options.effort ?? null,
      inputEndConfirmed,
      ...(success && inputEndConfirmed === false ? { status: "partial" } : {}),
      ...(receipt ? { warning: inputEndConfirmed
        ? "Large agy prompt sent by file. The end token was returned, which does not verify every section."
        : "Large agy prompt sent by file. The end token is missing. Treat coverage as unverified and split the input if needed." } : {}),
      ...(!success ? { error: run.timedOut ? "CLI timed out" : run.cancelled ? "CLI cancelled" :
        run.protocolError ? "CLI reported a protocol error" : run.code !== 0 ? "CLI exited with status " + run.code : "Empty CLI answer" } : {}),
      ...(metadata.permissions === "workspace" ? workspaceOutcome(run) : {}),
      ...(denied && metadata.permissions !== "workspace" ? {
        status: "blocked", code: "PERMISSION_DENIED", permissionDenials: denied, deniedTools:denied.tools,
        error: "The agent was denied tool access: " + denied.tools.join(", ") + ". Any returned answer is partial." +
          (denied.tools.some((tool) => /read|file|write|edit/i.test(tool)) ? " " + pathHelp : "")
      } : {}),
      command: run.command,
      args: metadata.permissions === "workspace" ? ["workspace"] : run.args.map(summarizeArg),
      exitCode: run.code,
      success,
      timedOut: Boolean(run.timedOut),
      cancelled: Boolean(run.cancelled),
      ...(run.notSubmitted ? { notSubmitted: true } : {}),
      markersFound: found.completed,
      elapsedMs: run.elapsedMs,
      answer,
      responsePath: response.responsePath,
      responseBytes: response.bytes,
      rawResponsePath: raw.rawResponsePath,
      rawResponseBytes: raw.bytes,
      stderr: run.stderr.trim() || null
    });
  });
}

export async function status(options = {}) {
  const provider = normalizeProvider(options.provider);
  const sessionName = resolveSessionName(provider, options.sessionName);
  validateSessionName(sessionName);
  const info = await paneInfo(sessionName);
  let markerStatus = null;
  const lines = options.lines || 160;
  const pane = info ? await capturePaneText(sessionName, options.nonce ? Math.max(DEFAULT_CAPTURE_LINES, lines) : lines) : "";
  const paneTail = bottomLines(pane, lines);
  if (options.nonce) {
    const { nonce, startMarker, doneMarker } = markerSet(provider, options.nonce);
    const found = locateMarkers(pane, startMarker, doneMarker);
    const dir = info?.requestDir || requestDirFor(provider, options.stateDir || defaultStateDir());
    const record = current()?.account
      ? await sessionRequest(dir, nonce, provider, sessionName)
      : await getRequest(dir, nonce);
    const related = record?.mode === "tmux" && record.sessionName === sessionName && record.provider === provider;
    const answerPath = answerPathFor(dir, nonce);
    const fileAvailable = (!record || related && record.outputMode === "file") && Boolean(await readAnswerFile(answerPath));
    markerStatus = {
      nonce, started: found.started, doneWithoutStart: found.doneWithoutStart,
      completed: found.completed || found.doneWithoutStart || Boolean(related && ["completed", "answer_missing"].includes(record.status)),
      fileAvailable, answerPath: fileAvailable ? answerPath : null,
      recordedStatus: related ? record.status : null, startMarker, doneMarker
    };
  }

  return {
    provider,
    sessionName,
    running: Boolean(info) && !info.dead,
    exists: Boolean(info),
    exitStatus: info?.dead ? info.deadStatus : null,
    currentCommand: info?.currentCommand || null,
    ...(info && !info.dead ? startupBlock(
      (info.ready !== "1" && detectStartupDialog(pane)?.kind) ||
        (hasPendingPrompt(pane, readyPatternFor(providerConfig(provider), isCustomSession(info, providerConfig(provider)), info?.permissions)) && "dialog"),
      info.active?.nonce
    ) : {}),
    activeNonce: info?.active?.nonce || null,
    runningModel: info?.model || null,
    effort: info?.effort || null,
    permissions: info?.permissions || null,
    attachCommand: attachCommand(sessionName),
    markerStatus,
    paneTail
  };
}

export function createPromptDetector(readyPattern) {
  let since = null;
  return (pane, quietMs, now = Date.now()) => {
    if ((quietMs < 2000 && !permissionMenu(pane)) || !hasPendingPrompt(pane, readyPattern)) {
      since = null;
      return false;
    }
    since ??= now;
    return now - since >= 1000;
  };
}

function isOpenTurn(record) {
  return record?.status === "running" || record?.status === "awaiting_approval";
}

function startupBlock(kind, nonce) {
  if (kind === "trust") return { status: "trust_required", lastBlocker: "trust_required", sent: false };
  if (kind !== "dialog" && kind !== "bypass") return {};
  return { status: "awaiting_approval", lastBlocker: "awaiting_approval",
    nextAction: nonce ? resumeWait : "Inspect the menu with the attach command. Do not send a prompt into it." };
}

function pendingTurn(sessionName) {
  return { blocked: "prompt", attachCommand: attachCommand(sessionName),
    ...(current()?.hub ? startupBlock("dialog", true) : {}) };
}

// agy may keep an idle shortcut footer or animated text under its menu.
// Match the permission caption and choices together, never ordinary prose.
function permissionMenu(text) {
  const lines = bottomLines(text, 200).split("\n").map((line) => line.trim()).filter(Boolean);
  const start = lines.findLastIndex((line) => /^(?:│\s*)?Requesting permission for:/i.test(line));
  // A long command can push the heading outside the visible terminal.
  if (start < 0 && !lines.some((line) => /^(?:│\s*)?[❯›>▸●]?\s*1\.\s+Yes, run command\b/i.test(line))) return false;
  const menu = lines.slice(start + 1);
  const end = menu.findLastIndex((line) => /^(?:│\s*)?[❯›>▸●]?\s*\d+\.\s+No, cancel\b/i.test(line));
  return end > 0 && menu.slice(0, end + 1).some((line) => MENU_SELECTED.test(line)) &&
    menu.slice(end + 1).every((line) => /^(?:[↑↓─└╰│]|tab\b|esc\b|enter\b|ctrl\+|\? for shortcuts)/i.test(line));
}

// A menu may be drawn above a persistent input box (Grok/Muse) or
// resemble the prompt itself (Codex). Only match a live group of choices
// near the bottom, never a menu followed by ordinary conversation.
function liveDecision(text) {
  const rows = bottomLines(text, 22).split("\n").map((s) => s.trim().replace(/\s*│$/, "").trim()).filter(Boolean);
  const last = rows.findLastIndex((s) => !DECISION_FOOTER.test(s.replace(/^│\s*/, "")));
  if (last < 0) return false;
  const tail = rows[last];
  if (PENDING_PROMPT_YES_NO.test(tail) || /^(?:Trust this folder\?|Bypass Permissions mode)$/i.test(tail)) return true;
  const choices = rows.slice(Math.max(0, last - 7), last + 1);
  const isOption = (line) => MENU_SELECTED.test(line) || MENU_OPTION.test(line);
  if (isOption(tail) && choices.some((s) => MENU_SELECTED.test(s)) &&
      choices.filter(isOption).length > 1) return true;
  return choices.some((s) => UNNUMBERED_CHOICE.test(s)) &&
    /^(?:│\s*)?(?:[❯›>▸⟩●]\s+)?(?:yes\b|no\b|allow\b|deny\b|trust and continue\b|quit\b|approve\b|reject\b)/i.test(tail);
}

function hasPendingPrompt(text, readyPattern) {
  if (permissionMenu(text) || liveDecision(text)) return true;
  // An idle input prompt at the bottom means nothing is waiting.
  if (readyPattern && readyPattern.test(bottomLines(text, READY_LINES))) {
    return false;
  }
  const lines = bottomLines(text, 20).split("\n");
  if (PENDING_PROMPT_YES_NO.test(lines[lines.length - 1] || "")) {
    return true;
  }
  // A selected numbered option with another numbered option next to it.
  return lines.some(
    (line, index) =>
      MENU_SELECTED.test(line) &&
      lines
        .slice(Math.max(0, index - 4), index + 5)
        .some((other, otherIndex) => otherIndex + Math.max(0, index - 4) !== index && MENU_OPTION.test(other))
  );
}

function isCustomSession(info, config, command) {
  if (info?.custom) return info.custom !== "0";
  return Boolean(command ?? process.env[`LLM_ROUTER_MCP_${config.envName}_CMD`]);
}

function readyPatternFor(config, custom = false, permissions) {
  if (permissions === "workspace") return /Account Hub workspace ready/i;
  const pattern = process.env[`LLM_ROUTER_MCP_${config.envName}_READY_PATTERN`];
  if (!pattern) {
    return custom ? null : config.readyPattern;
  }
  try {
    return new RegExp(pattern, "m");
  } catch (error) {
    throw new LlmRouterError(
      `LLM_ROUTER_MCP_${config.envName}_READY_PATTERN is not a valid regular expression`,
      { pattern, cause: error.message }
    );
  }
}

async function waitUntilReady({ sessionName, timeoutMs, readyPattern, trustCwd, allowBypass, signal }) {
  const deadline = Date.now() + timeoutMs;
  const actions = [];
  let last = null;
  let changedAt = Date.now();
  const answered = new Set();

  while (Date.now() <= deadline) {
    if (signal?.aborted) {
      return { ready: false, cancelled: true, actions, paneText: last || "" };
    }
    const info = await paneInfo(sessionName);
    if (!info) {
      return { ready: false, ended: true, actions, paneText: last || "" };
    }
    if (info.ready === "1" && !info.dead) return { ready: true, actions, paneText: "" };
    // Only the visible screen: an answered dialog may linger in scrollback.
    const text = await safeCapture(sessionName, null);
    if (info.dead) {
      // tmux-windows scrolls the last output above "Pane is dead".
      return {
        ready: false,
        dead: true,
        exitStatus: info.deadStatus,
        actions,
        paneText: await safeCapture(sessionName, 200)
      };
    }
    if (text !== last) {
      last = text;
      changedAt = Date.now();
    }
    const quietMs = Date.now() - changedAt;
    const promptVisible = Boolean(readyPattern) && readyPattern.test(bottomLines(text, READY_LINES));
    const dialog = promptVisible && !liveDecision(text) ? null : detectStartupDialog(text);
    if (dialog) {
      // Let the dialog finish drawing before reading its selection.
      if (quietMs < 400) {
        await sleep(150);
        continue;
      }
      const allowed = (dialog.kind !== "trust" || trustCwd) && (dialog.kind !== "bypass" || allowBypass);
      if (allowed && (dialog.choose || dialog.keys) && !answered.has(dialog) && answered.size < 4) {
        const release = await claimDialog(runTmux, sessionName);
        if (!release) {
          await sleep(200);
          continue;
        }
        try {
          // Another process may already have dismissed this prompt.
          if (await capturePaneText(sessionName, null) !== text) continue;
          throwIfAborted(signal);
          answered.add(dialog);
          if (await answerDialog(sessionName, dialog)) {
            actions.push(dialog.kind);
            last = null;
            await waitForPaneChange(sessionName, text, 2500);
            continue;
          }
        } finally {
          await release().catch(() => {});
        }
      }
      return { ready: false, blocker: dialog.kind, actions, paneText: text };
    }

    if (hasPendingPrompt(text, readyPattern)) {
      // An unknown menu will not go away by itself.
      if (quietMs >= 3000) {
        return { ready: false, blocker: "dialog", actions, paneText: text };
      }
    } else if (text.trim() !== "" && quietMs >= 1000 && (!readyPattern || promptVisible)) {
      // Built-in CLIs must show their input prompt: typing into a screen that
      // is not recognised could answer a question on it.
      return { ready: true, actions, paneText: text };
    }
    await sleep(250);
  }

  return { ready: false, timedOut: true, actions, paneText: last || "" };
}

function sessionNotReadyError(config, session) {
  const where = `tmux session ${session.sessionName}`;
  let message;
  if (session.cancelled) {
    message = "request was cancelled";
  } else if (session.blocker === "trust") {
    message = `${config.displayName} is asking whether to trust ${session.cwd || "its folder"}. No request sent. Attach with "${session.attachCommand}" to check the path. For a new review use llm_chat without cwd.`;
  } else if (session.blocker === "dialog" || session.blocker === "bypass") {
    message = `${config.displayName} is waiting for a decision. Inspect with "${session.attachCommand}". ${session.activeNonce ? resumeWait : "No new request was sent."}`;
  } else if (session.blocker === "login" || session.blocker === "onboarding") {
    message = session.created
      ? `${config.displayName} needs first-run setup or login. Run "${config.executable}" once in a terminal and finish it, then retry (the ${where} was closed).`
      : `${config.displayName} shows a setup or login screen. Attach with "${session.attachCommand}" to finish it, or kill the session and run "${config.executable}" once in a terminal.`;
  } else if (session.exitStatus !== null && session.exitStatus !== undefined) {
    message = `${config.displayName} exited with status ${session.exitStatus} before it was ready; see paneTail.`;
  } else if (!session.running) {
    message = `${where} ended before ${config.displayName} was ready; see paneTail.`;
  } else if (session.timedOut) {
    message = `${config.displayName} did not show its input prompt in time; see paneTail or attach with "${session.attachCommand}".`;
  } else {
    message = `${config.displayName} is not ready for input; see paneTail.`;
  }
  return new LlmRouterError(message, session.sessionEnded ? { ...session, status: "session_ended" } : session);
}

async function hostEnvOverrides(version) {
  if (process.env.LLM_ROUTER_MCP_SCRUB_ENV === "0") {
    return [];
  }
  // A server this process starts inherits the scrubbed environment. One that
  // was already running may hold the variables; blank them for this session.
  if (!tmuxAtLeast(version, 3, 2)) {
    return [];
  }
  const result = await runTmux(["show-environment", "-g"], {
    allowFailure: true,
    timeoutMs: TMUX_TIMEOUT_MS
  });
  if (result.code !== 0) {
    return [];
  }
  return result.stdout
    .split("\n")
    .map((line) => line.split("=")[0])
    .filter((name) => name && !name.startsWith("-") && HOST_SESSION_ENV.has(name.toUpperCase()))
    .flatMap((name) => ["-e", `${name}=`]);
}

// "tmux 3.4", "tmux 3.1c", "tmux next-3.7-win32"; unparsable means a dev build.
function tmuxAtLeast(versionText, major, minor) {
  const match = /(\d+)\.(\d+)/.exec(versionText || "");
  if (!match) {
    return true;
  }
  const [have, haveMinor] = [Number(match[1]), Number(match[2])];
  return have > major || (have === major && haveMinor >= minor);
}

function buildPrompt({ provider, mode, inputPath, markdown, nonce, model, answerPath }) {
  const config = providerConfig(provider);
  const { startPrefix, donePrefix } = markerSet(provider, nonce);
  const requestedModel = resolveModel(provider, model);
  const modelInstruction =
    requestedModel && !config.supportsModelFlag
      ? `\nThe MCP caller requested model: ${requestedModel}. This CLI does not expose a known model flag here; if the UI/agent supports in-session selection, use that model.\n`
      : "";

  return `You are being asked through llm-router-mcp from ${mode === "tmux" ? "a persistent tmux session" : "a headless one-shot run"} for ${config.displayName}.

The request and the final answer are Markdown artifacts. Read the Markdown input exactly and answer in Markdown.

Automation markers are required so the MCP client can detect progress and completion.

Before any substantive work, print a start marker on its own line, followed by an empty line.
- literal prefix: ${startPrefix}
- nonce: ${nonce}
- format: prefix immediately followed by nonce, with no spaces
${
  answerPath
    ? `
Write your complete final answer as Markdown to this file, creating or overwriting it, with your file-writing tool:
${answerPath}

After the file is written, print an empty line and then a done marker on its own line.`
    : `
After the final answer is complete, print an empty line and then a done marker on its own line.`
}
- literal prefix: ${donePrefix}
- nonce: ${nonce}
- format: prefix immediately followed by nonce, with no spaces

Print both markers as plain text: not in a code block, backticks, quotes, or bold. Do not print the done marker until the answer is finished.${
  answerPath
    ? `
Between the two markers, print only a short note such as "Answer written to the file." If you cannot write the file, print the whole answer between the markers instead.`
    : ""
}
Answer ordinary questions directly. Respect all tool restrictions in the request. If a required action is forbidden, explain what is blocked without delegating or trying a workaround.
${modelInstruction}
Markdown input file path:
${inputPath}

Markdown input begins below.

--- BEGIN MCP MARKDOWN INPUT ---
${provider === "grok" && current()?.hub ? literalGrokPrompt(markdown) : markdown}
--- END MCP MARKDOWN INPUT ---
`;
}

export function singleLineRequest(prompt) {
  const encoded = JSON.stringify(prompt).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  return "Follow this inline Markdown request encoded as one JSON string. Decode escapes as text. No request file is needed. " + encoded;
}

function answerPathFor(requestDir, nonce) {
  return path.join(requestDir, `${safeFilePart(nonce)}.answer.md`);
}

async function readAnswerFile(answerPath) {
  try {
    const text = await fs.readFile(answerPath, "utf8");
    return text.trim() ? text.replace(/\r\n/g, "\n").replace(/\s+$/, "") : null;
  } catch {
    return null;
  }
}

async function runHeadlessProvider({
  provider, model, effort, inputMode, checkEnd, permissions,
  museVideo, museSessionId,
  museImages,
  prompt,
  promptPath,
  outputPath,
  cwd,
  timeoutMs,
  signal
}) {
  const config = providerConfig(provider);
  const command = config.executable;
  const spec = config.headless({
    model, inputMode, checkEnd,
    museVideo, museSessionId,
    museImages,
    prompt,
    promptPath,
    outputPath,
    timeoutMs: Math.max(1000, timeoutMs - 5000),
    permissions
  });
  // Keep Codex's stdin sentinel last, and Muse's exec subcommand first.
  spec.args.splice(provider === "codex" ? spec.args.length - 1 : spec.args.length, 0, ...effortArgs(provider, effort));

  let result;
  try {
    result = await runCommand(command, spec.args, {
      cwd,
      input: spec.input ?? (spec.stdin ? prompt : undefined),
      onStdoutLine: spec.onStdoutLine,
      timeoutMs,
      allowFailure: true,
      killTree: true,
      signal
    });
  } catch (error) {
    if (!(error instanceof LlmRouterError && (error.details.timedOut || error.details.cancelled))) {
      throw error;
    }
    result = {
      command,
      args: spec.args,
      code: null,
      signal: null,
      stdout: error.details.stdout || "",
      stderr: error.details.stderr || "",
      elapsedMs: error.details.elapsedMs ?? null,
      timedOut: Boolean(error.details.timedOut),
      cancelled: Boolean(error.details.cancelled),
      notSubmitted: error.details.notSubmitted
    };
  }
  if (spec.parseOutput) {
    result = spec.parseOutput(result);
  }
  return { ...result, outputPath: spec.outputPath };
}

async function readHeadlessOutput(run) {
  if (run.outputPath) {
    if (!IS_WINDOWS) {
      // Codex creates this file with its own umask.
      await fs.chmod(run.outputPath, 0o600).catch(() => {});
    }
    try {
      const text = await fs.readFile(run.outputPath, "utf8");
      if (text.trim()) {
        return text;
      }
    } catch {
      // Fall back to stdout when the CLI did not write its last message.
    }
  }
  return run.stdout;
}


async function submitToTmux({ sessionName, readyPattern, pastePath, onPaste, startMarker, doneMarker, signal }) {
  const target = paneTarget(sessionName);
  const bufferName = `llm-router-${makeNonce()}`;
  const hasMarker = (text) => text.includes(startMarker) || text.includes(doneMarker);
  const beforePaste = await capturePaneText(sessionName, null);
  if (unsafeSubmitScreen(beforePaste, readyPattern)) throw new LlmRouterError("CLI is waiting for a decision. Nothing sent.", {
    ...startupBlock("dialog"), sessionName, sent: false, attachCommand: attachCommand(sessionName)
  });

  // After this point a cancel is ignored: half a submit would leave the
  // request in the input box, to be sent along with the next one.
  throwIfAborted(signal);
  await runTmux(["load-buffer", "-b", bufferName, pastePath], { timeoutMs: TMUX_TIMEOUT_MS });
  try {
    throwIfAborted(signal);
    // Loading the buffer can take time. Recheck immediately before pasting.
    if (unsafeSubmitScreen(await capturePaneText(sessionName, null), readyPattern))
      throw new LlmRouterError("CLI is waiting for a decision. Nothing sent.", {
        ...startupBlock("dialog"), sessionName, sent: false, attachCommand: attachCommand(sessionName)
      });
    throwIfAborted(signal);
    onPaste();
    await runTmux(["paste-buffer", "-p", "-b", bufferName, "-t", target], {
      timeoutMs: TMUX_TIMEOUT_MS
    });
  } finally {
    await runTmux(["delete-buffer", "-b", bufferName], {
      allowFailure: true,
      timeoutMs: TMUX_TIMEOUT_MS
    });
  }

  // Let the input settle before Enter: TUIs that see a paste as fast
  // keystrokes take an Enter that arrives during the burst as a newline. A CLI
  // that has just started may take seconds to show the paste at all.
  const shown = await waitForPaneChange(sessionName, beforePaste, 10000);
  await waitForPaneQuiet(sessionName, { quietMs: 500, maxMs: 5000 });
  const beforeEnter = await capturePaneText(sessionName, null);
  if (hasMarker(beforeEnter)) return { attempts: 0 };
  if (!beforeEnter.trim() || unsafeSubmitScreen(beforeEnter, readyPattern))
    return { attempts: 0, inputDirty: true };
  await runTmux(["send-keys", "-t", target, "Enter"], { timeoutMs: TMUX_TIMEOUT_MS });

  let attempts = 1;
  // Only a paste the TUI visibly took can be left waiting for Enter.
  while (shown && attempts <= SUBMIT_RETRIES) {
    await sleep(400);
    const first = await safeCapture(sessionName, null);
    if (hasMarker(first)) {
      break;
    }
    await sleep(2000);
    const second = await safeCapture(sessionName, null);
    // Stability alone is insufficient. A new menu can be perfectly still.
    if (
      hasMarker(second) ||
      !retryEnter(beforeEnter, first, second, readyPattern)
    ) {
      break;
    }
    await runTmux(["send-keys", "-t", target, "Enter"], { timeoutMs: TMUX_TIMEOUT_MS });
    attempts += 1;
  }
  return { attempts };
}

function unsafeSubmitScreen(text, readyPattern) {
  if (hasPendingPrompt(text, readyPattern)) return true;
  if (readyPattern?.test(bottomLines(text, READY_LINES))) return false;
  const tail = bottomLines(text, 14);
  return /^(?:Trust this folder\?|Bypass Permissions mode)$/im.test(tail) ||
    /(?:^|\n)\s*[❯›>▸⟩]\s*(?:Yes, |No, )/i.test(tail);
}

export function retryEnter(before, first, second, readyPattern) {
  return Boolean(before.trim()) && before.trimEnd() === first.trimEnd() && first === second && !unsafeSubmitScreen(second, readyPattern);
}

async function waitForPaneChange(sessionName, previous, maxMs) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if ((await safeCapture(sessionName, null)) !== previous) {
      return true;
    }
    await sleep(150);
  }
  return false;
}

function detectStartupDialog(text) {
  const bottom = bottomLines(text, 40);
  return STARTUP_DIALOGS.find((dialog) => dialog.test.test(bottom)) || null;
}

async function answerDialog(sessionName, dialog) {
  const target = paneTarget(sessionName);
  if (dialog.keys) {
    for (const key of dialog.keys) {
      const screen = await safeCapture(sessionName, null);
      if (detectStartupDialog(screen) !== dialog || permissionMenu(screen)) return false;
      await runTmux(["send-keys", "-t", target, key], { timeoutMs: TMUX_TIMEOUT_MS });
    }
    return true;
  }
  for (let moves = 0; moves < 8; moves += 1) {
    const screen = await safeCapture(sessionName, null);
    if (detectStartupDialog(screen) !== dialog || permissionMenu(screen)) return false;
    const selected = selectedOption(screen);
    if (selected === null) {
      return false;
    }
    if (dialog.choose.test(selected)) {
      if (await safeCapture(sessionName, null) !== screen) return false;
      await runTmux(["send-keys", "-t", target, "Enter"], { timeoutMs: TMUX_TIMEOUT_MS });
      return true;
    }
    await runTmux(["send-keys", "-t", target, "Down"], { timeoutMs: TMUX_TIMEOUT_MS });
    await sleep(250);
  }
  return false;
}

function selectedOption(text) {
  const lines = bottomLines(text, 40).split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = /^[ \t]*[❯›>▸⟩][ \t]+(\S.*)$/.exec(lines[index]);
    if (match) {
      return match[1].trim();
    }
  }
  return null;
}


async function waitForPaneQuiet(sessionName, { quietMs, maxMs }) {
  const deadline = Date.now() + maxMs;
  let last = await safeCapture(sessionName, null);
  let changedAt = Date.now();
  while (Date.now() < deadline) {
    await sleep(150);
    const text = await safeCapture(sessionName, null);
    if (text !== last) {
      last = text;
      changedAt = Date.now();
    } else if (Date.now() - changedAt >= quietMs) {
      return;
    }
  }
}

async function paneInfo(sessionName) {
  const result = await runTmux(
    [
      "display-message",
      "-p",
      "-t",
      paneTarget(sessionName),
      [
        "#{session_name}",
        "#{pane_dead}",
        "#{pane_dead_status}",
        "#{pane_current_command}",
        "#{@llm_router_trust}",
        "#{@llm_router_custom}",
        "#{@llm_router_model}",
        "#{@llm_router_cwd}",
        "#{@llm_router_command}",
        "#{@llm_router_ready}",
        "#{@llm_router_requests}",
        "#{@llm_router_permissions}",
        "#{@llm_router_provider}",
        "#{@llm_router_effort}",
        "#{@llm_router_active}",
        "#{session_id}"
      ].join("\t")
    ],
    { allowFailure: true, timeoutMs: TMUX_TIMEOUT_MS }
  );
  const [name, dead, deadStatus, currentCommand, trust, custom, model, cwd, command, ready, requestDir, permissions, provider, effort, active, id] =
    result.stdout
    .replace(/\r?\n$/, "")
    .split("\t");
  // display-message succeeds with empty fields when the target does not exist.
  if (result.code !== 0 || name !== sessionName) {
    return null;
  }
  return {
    dead: dead === "1",
    deadStatus: deadStatus === undefined || deadStatus === "" ? null : Number(deadStatus),
    currentCommand: currentCommand || null,
    // Empty when the session was not started by the router.
    trust: trust || "",
    custom: custom || "",
    model: custom === "0" ? model || "" : null,
    cwd: cwd || null,
    command: command || null,
    ready: ready || "",
    requestDir: requestDir || null,
    permissions: permissions || null,
    provider: provider || null,
    effort: effort || null,
    active: parseTurn(active),
    id: /^\$\d+$/.test(id) ? id : null
  };
}

// lines === null captures only the visible screen.
async function capturePaneText(sessionName, lines) {
  const result = await runTmux(
    [
      "capture-pane",
      "-p",
      ...(joinWrappedLines() ? ["-J"] : []),
      "-t",
      paneTarget(sessionName),
      ...(lines === null ? [] : ["-S", `-${lines}`])
    ],
    { timeoutMs: TMUX_TIMEOUT_MS }
  );
  return stripAnsi(result.stdout).replace(/\r/g, "");
}

async function safeCapture(sessionName, lines) {
  try {
    return await capturePaneText(sessionName, lines);
  } catch {
    return "";
  }
}

function joinWrappedLines() {
  const value = process.env.LLM_ROUTER_MCP_TMUX_JOIN_LINES;
  if (value === "1" || value === "0") {
    return value === "1";
  }
  // ConPTY marks every full-width row as wrapped, so -J would glue a whole TUI
  // screen into one line.
  return !IS_WINDOWS;
}

function tmuxGlobalArgs() {
  const scope=current();
  if(scope?.account){
    const id=crypto.createHash("sha256").update(scope.hub.home+"\0"+scope.account.id).digest("hex").slice(0,20);
    return ["-L","aihub-"+id];
  }
  if (process.env.LLM_ROUTER_MCP_TMUX_SOCKET) {
    return ["-S", process.env.LLM_ROUTER_MCP_TMUX_SOCKET];
  }
  if (process.env.LLM_ROUTER_MCP_TMUX_LABEL) {
    return ["-L", process.env.LLM_ROUTER_MCP_TMUX_LABEL];
  }
  return [];
}

function attachCommand(sessionName) {
  return ["tmux", ...tmuxGlobalArgs(), "attach", "-t", sessionName].map(shellQuote).join(" ");
}

function sessionTarget(sessionName) {
  return `=${sessionName}`;
}

function paneTarget(sessionName) {
  return `=${sessionName}:`;
}

function sessionKey(sessionName) {
  return `${tmuxGlobalArgs().join(" ")}|${sessionName}`;
}

async function withSessionLock(key, callback, signal) {
  const previous = sessionLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  sessionLocks.set(key, chained);
  let onAbort;
  try {
    throwIfAborted(signal);
    if (signal) {
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(new LlmRouterError("request was cancelled", { cancelled: true }));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      await Promise.race([previous, cancelled]);
    } else {
      await previous;
    }
    throwIfAborted(signal);
    return await callback();
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    release();
    // A cancelled caller may still have predecessors in the queue.
    chained.then(() => {
      if (sessionLocks.get(key) === chained) sessionLocks.delete(key);
    });
  }
}

// Long renders can run for minutes without writing to stdout. Keep MCP clients
// informed without forwarding any prompt, model output, or tool arguments.
export async function withHeadlessProgress(config, onProgress, run) {
  if (!onProgress) {
    return await run();
  }
  const startedAt = Date.now();
  const progress = progressReporter(onProgress, startedAt);
  let pending;
  const report = () => {
    if (!pending) {
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      pending = progress.report(`Waiting for ${config.displayName} (${seconds}s)`, true)
        .finally(() => { pending = null; });
    }
  };
  report();
  const timer = setInterval(report, PROGRESS_INTERVAL_MS);
  try {
    return await run();
  } finally {
    clearInterval(timer);
    await pending;
  }
}

function progressReporter(onProgress, startedAt) {
  let lastAt = 0;
  return {
    async report(message, force = false) {
      if (typeof onProgress !== "function") {
        return;
      }
      const now = Date.now();
      if (!force && now - lastAt < PROGRESS_INTERVAL_MS) {
        return;
      }
      lastAt = now;
      try {
        // Awaited so a notification never arrives after the tool result.
        await onProgress({ message, elapsedMs: now - startedAt });
      } catch {
        // Progress is best effort.
      }
    }
  };
}

export async function ensureDefaultWorkDir(provider, stateDir, { deadline, signal } = {}) {
  const config = providerConfig(provider);
  const cwd = defaultWorkDir(provider, stateDir);
  await ensurePrivateDir(cwd);

  const agentsText = `# AGENTS.md

This is a private scratch workspace for llm-router-mcp ${config.displayName} chat automation.

- For ordinary questions, answer directly.
- Respect the request's limits on commands, file edits, external tools and delegation. Stop if a required action is forbidden.
- Preserve the ${config.envName}_TMUX_STARTED/${config.envName}_TMUX_DONE nonce marker protocol requested by llm-router-mcp.
`;
  await writeIfChanged(path.join(cwd, "AGENTS.md"), agentsText);
  if (provider === "claude") {
    // Claude Code reads CLAUDE.md, not AGENTS.md.
    await writeIfChanged(path.join(cwd, "CLAUDE.md"), agentsText.replace("# AGENTS.md", "# CLAUDE.md"));
  }

  try {
    await fs.access(path.join(cwd, ".git"));
  } catch {
    try {
      await runCommand("git", ["init", "-q"], {
        cwd,
        allowFailure: true,
        timeoutMs: deadline ? Math.max(1, Math.min(10000, deadline - Date.now())) : 10000,
        signal
      });
    } catch {
      // git is optional; Codex only needs it to skip its repository check.
    }
  }

  return cwd;
}

async function writeIfChanged(filePath, content) {
  try {
    if ((await fs.readFile(filePath, "utf8")) === content) {
      return;
    }
  } catch {
    // Missing file: write it.
  }
  await writePrivateFile(filePath, content);
}

export async function writeResponseFile({ provider, stateDir, nonce, answer }) {
  const responseDir = path.join(stateDir, "responses", normalizeHeadlessProvider(provider));
  await ensurePrivateDir(responseDir);
  const responsePath = path.join(responseDir, `${safeFilePart(nonce)}.response.md`);
  if (answer == null) return { responsePath: null, bytes: 0 };
  const content = `${answer}\n`;
  try {
    await atomicWrite(responsePath, content, { exclusive: true });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const saved = await readAnswerFile(responsePath);
    if (saved === null) throw error;
    return { responsePath, answer: saved, bytes: Buffer.byteLength(saved + "\n") };
  }
  return { responsePath, answer, bytes: Buffer.byteLength(content, "utf8") };
}

async function writeRawResponseFile({ provider, stateDir, nonce, stdout, stderr, code }) {
  const config = providerConfig(provider);
  const responseDir = path.join(stateDir, "responses", config.id);
  await ensurePrivateDir(responseDir);
  const rawResponsePath = path.join(responseDir, `${safeFilePart(nonce)}.raw.md`);
  const content = `# Raw ${config.displayName} Headless Response

- nonce: ${nonce}
- exitCode: ${code}
- writtenAt: ${new Date().toISOString()}

## stdout

\`\`\`text
${stdout || ""}
\`\`\`

## stderr

\`\`\`text
${stderr || ""}
\`\`\`
`;
  await writePrivateFile(rawResponsePath, content);
  return {
    rawResponsePath,
    bytes: Buffer.byteLength(content, "utf8")
  };
}

async function writeFallbackFile({ provider, stateDir, nonce, title, paneTail, error, full = false }) {
  const config = providerConfig(provider);
  const responseDir = path.join(stateDir, "responses", config.id);
  await ensurePrivateDir(responseDir);
  const fallbackPath = path.join(responseDir, `${safeFilePart(nonce)}.fallback.md`);
  const content = `# ${title}

- nonce: ${nonce}
- writtenAt: ${new Date().toISOString()}
${error ? `- error: ${error instanceof Error ? error.message : String(error)}\n` : ""}
## ${full ? "Captured pane history" : "Captured pane tail"}

\`\`\`text
${full ? paneTail || "" : tailLines(paneTail || "", 240)}
\`\`\`
`;
  await writePrivateFile(fallbackPath, content);
  return fallbackPath;
}

export function resolveSessionName(provider, sessionName) {
  const config = providerConfig(provider);
  return (
    sessionName ||
    process.env[`LLM_ROUTER_MCP_${config.envName}_SESSION`] ||
    config.defaultSessionName
  );
}

function stripAnsi(value) {
  return value.replace(
    // eslint-disable-next-line no-control-regex
    /[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g,
    ""
  );
}

function tailLines(value, count) {
  const lines = value.split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - count)).join("\n");
}

function bottomLines(value, count) {
  return tailLines(value.replace(/\n+$/, ""), count);
}

function requireInputPath(inputPath) {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    throw new LlmRouterError("inputPath is required and must point to a Markdown file");
  }
  return inputPath;
}

function requireNonce(nonce) {
  if (typeof nonce !== "string" || nonce.length === 0) {
    throw new LlmRouterError("nonce is required");
  }
  return nonce;
}

function validateMarkdownPath(inputPath) {
  if (!/\.(md|markdown)$/i.test(inputPath)) {
    throw new LlmRouterError("inputPath must end with .md or .markdown", { inputPath });
  }
}

function summarizeArg(arg) {
  return arg.length > 200 ? `${arg.slice(0, 80)}... (${arg.length} chars)` : arg;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
