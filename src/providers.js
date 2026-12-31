import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { agyDenial, claudeReceipt, codexReceipt, grokScopedOutput, museScopedReceipt } from "./hub/agent-events.js";
import { current } from "./hub/context.js";
import { aliasKey, localEffort } from "./hub/local-config.js";
import path from "node:path";

import { IS_WINDOWS, LlmRouterError, defaultStateDir, normalizeTimeout } from "./runtime.js";

// Each CLI runs with one of two permission levels (LLM_ROUTER_MCP_PERMISSIONS):
// "full" (the default) turns off tool approvals. "scoped" uses each CLI's
// own restrictions, which differ in what they allow within the workspace.
export const PROVIDERS = {
  codex: {
    id: "codex",
    displayName: "Codex",
    envName: "CODEX",
    executable: "codex",
    defaultSessionName: "codex-mcp",
    defaultModel: "",
    supportsModelFlag: true,
    // Standalone Windows sessions retain their file-pointer default.
    // Hub sends a single escaped line so no extra read permission is needed.
    defaultInputMode: IS_WINDOWS ? "file" : "paste",
    readyPattern: /^[ \t]*›(?![ \t]*(?:\d+\.|(?:yes|no|allow|deny|approve|reject)\b))/im,
    tmuxArgs(model, { requestDir, permissions }) {
      return [
        "codex",
        ...(model ? ["-m", model] : []),
        // The alternate screen leaves no tmux scrollback.
        "--no-alt-screen",
        // The update prompt would take the first request as its answer.
        "-c",
        "check_for_update_on_startup=false",
        // tmux-windows runs panes in a Job Object without breakaway, so Codex
        // cannot detach its shared app-server daemon there.
        ...(IS_WINDOWS ? ["--no-daemon"] : []),
        ...(permissions === "full"
          ? ["--dangerously-bypass-approvals-and-sandbox"]
          : [
              "--sandbox", "workspace-write", "--ask-for-approval", "never",
              // Native Windows may start read-only until its sandbox is
              // configured. Codex then exits on --add-dir before the first turn.
              ...(IS_WINDOWS && current()?.hub ? [] : ["--add-dir", requestDir]),
            ])
      ];
    },
    headless({ model, outputPath, permissions }) {
      const managed = !!current()?.hub;
      return {
        ...(managed ? codexReceipt() : {}),
        args: [
          "exec",
          ...(managed ? ["--json"] : []),
          ...(model ? ["-m", model] : []),
          ...(permissions === "full" ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--sandbox", "workspace-write"]),
          "--skip-git-repo-check",
          "--ephemeral",
          "--color",
          "never",
          "--output-last-message",
          outputPath,
          "-"
        ],
        stdin: true,
        outputPath
      };
    }
  },
  claude: {
    id: "claude",
    displayName: "Claude",
    envName: "CLAUDE",
    executable: "claude",
    defaultSessionName: "claude-mcp",
    defaultModel: "sonnet",
    supportsModelFlag: true,
    // Claude Code handles bracketed paste on every platform.
    defaultInputMode: "paste",
    readyPattern: /⏵⏵|\? for shortcuts|shift\+tab to cycle/i,
    tmuxArgs(model, { requestDir, permissions }) {
      return [
        "claude",
        ...(model ? ["--model", model] : []),
        ...(permissions === "full"
          ? ["--dangerously-skip-permissions"]
          : ["--permission-mode", "dontAsk", "--allowedTools", current()?.hub ? "Edit(./**)" : "Write,Edit"]),
        // Managed Claude gets the prompt inline and Hub captures the reply.
        // Adding the request directory causes an extra trust dialog even
        // when the working directory itself is already trusted.
        ...(current()?.hub ? [] : ["--add-dir", requestDir])
      ];
    },
    headless({ model, permissions }) {
      const managed = !!current()?.hub;
      return {
        ...(managed ? claudeReceipt() : {}),
        args: [
          "-p",
          "--output-format",
          ...(managed ? ["stream-json", "--verbose"] : ["text"]),
          ...(permissions === "full"
            ? ["--dangerously-skip-permissions"]
            : ["--permission-mode", "dontAsk"]),
          "--no-session-persistence",
          ...(model ? ["--model", model] : [])
        ],
        stdin: true
      };
    }
  },
  grok: {
    id: "grok",
    displayName: "Grok",
    envName: "GROK",
    executable: "grok",
    defaultSessionName: "grok-mcp",
    defaultModel: "",
    supportsModelFlag: true,
    // Under ConPTY newlines inside a paste reach Grok as Enter and split the
    // request into several messages.
    defaultInputMode: IS_WINDOWS ? "file" : "paste",
    // An empty input line: ">" or "❯", boxed unless --minimal.
    readyPattern: /^[ \t]*(?:│[ \t]*)?[>❯][ \t]*(?:│[ \t]*)?$/m,
    tmuxArgs(model, { permissions }) {
      return [
        "grok",
        "--no-alt-screen",
        // The default renderer redraws its own viewport and leaves no tmux
        // scrollback; minimal mode prints finished blocks to scrollback.
        "--minimal",
        ...(model ? ["-m", model] : []),
        ...(permissions === "full"
          ? ["--permission-mode", "bypassPermissions"]
          : ["--permission-mode", "dontAsk", ...(current()?.hub ? [] : ["--allow", "Write", "--allow", "Edit"])])
      ];
    },
    headless({ model, promptPath, permissions }) {
      return {
        args: [
          ...(model ? ["-m", model] : []),
          "--prompt-file",
          promptPath,
          "--output-format",
          "plain",
          "--permission-mode",
          permissions === "full" ? "bypassPermissions" : "dontAsk",
          "--max-turns",
          "80",
          "--no-memory"
        ],
        stdin: false,
        ...(current()?.hub && permissions === "scoped" ? { parseOutput: grokScopedOutput } : {})
      };
    }
  },
  antigravity: {
    id: "antigravity",
    displayName: "Antigravity",
    envName: "ANTIGRAVITY",
    executable: "agy",
    defaultSessionName: "antigravity-mcp",
    defaultModel: "",
    supportsModelFlag: true,
    defaultInputMode: IS_WINDOWS ? "file" : "paste",
    readyPattern: /\? for shortcuts/i,
    tmuxArgs(model, { requestDir, permissions }) {
      return [
        "agy",
        ...(current()?["--no-server"]:[]),
        ...(model ? ["--model", model] : []),
        // Without it agy asks before touching files outside its workspace.
        "--add-dir",
        requestDir,
        ...(permissions === "full" ? ["--dangerously-skip-permissions"] : ["--mode", "accept-edits"])
      ];
    },
    headless({ model, prompt, promptPath, timeoutMs, permissions, inputMode, checkEnd }) {
      const args = [
        ...(current()?["--no-server"]:[]),
        "--print-timeout",
        durationForAgy(timeoutMs),
        ...(model ? ["--model", model] : []),
        ...(permissions === "full" ? ["--dangerously-skip-permissions"] : ["--mode", "accept-edits"])
      ];
      if (inputMode === "file") {
        // Explicit compatibility mode for older agy versions. Never retry a turn.
        args.push("--add-dir", path.dirname(promptPath), `--print=${filePointerLine(promptPath)}${checkEnd ? " Read in sections through the end, including the verification line after the input." : ""}`);
        return { args, stdin: false };
      }
      args.push("--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json");
      // Each request owns a separate parser. Drop step updates as they arrive
      // so tool output is never buffered for the whole run or written to disk.
      let result;
      const denied = new Map();
      const managed = !!current()?.hub;
      return {
        args,
        input: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
        onStdoutLine(line) {
          try {
            const event = JSON.parse(line);
            if (event?.event === "result") result = event.result;
            const step = event?.step_update;
            const name = managed && agyDenial(step);
            if (name) denied.set(step.step_index ?? denied.size, name);
          } catch {
            // Ignore non-JSON startup notices and interrupted lines.
          }
        },
        parseOutput: (run) => ({
          ...agyResult(run, result),
          ...(denied.size ? { permissionDenials: { count: denied.size, tools: [...new Set(denied.values())] } } : {})
        })
      };
    }
  },
  muse: {
    id: "muse",
    displayName: "Muse Code",
    envName: "MUSE",
    executable: "muse",
    defaultSessionName: "muse-mcp",
    defaultModel: "",
    supportsModelFlag: true,
    defaultInputMode: IS_WINDOWS ? "file" : "paste",
    readyPattern: /^[ \t]*[›❯>][ \t]*$/m,
    tmuxArgs(model, { permissions }) {
      // --yolo would also trust an arbitrary caller-supplied workspace.
      return ["muse", ...museArgs(model, permissions)];
    },
    headless({ model, promptPath, permissions, museVideo, museSessionId, museImages = [] }) {
      const managed = !!current()?.hub && !museVideo && permissions === "scoped";
      return {
        ...(managed ? museScopedReceipt() : {}),
        args: [
          "exec", ...(managed ? ["--json"] : []), "--prompt-file", promptPath, ...(museVideo && museSessionId ? ["--session-id",museSessionId] : ["--no-session-log"]),
          ...museImages.flatMap((filename) => ["--image", filename]),
          ...museArgs(model, museVideo ? "scoped" : permissions),
          ...(museVideo ? ["--disable-web-tools", "--disable-reminders", "--no-foreign-personal-context"] : [])
        ],
        stdin: false
      };
    }
  }
};

function museArgs(model, permissions) {
  return [
    ...(model ? ["--model", model] : []),
    "--disable-request-user-input", "--disable-approval",
    permissions === "full" ? "--disable-sandbox" : "--disable-shell"
  ];
}

export const workspaceProviders = ["codex", "claude", "antigravity", "grok", "muse"];
export const PERMISSION_LEVELS = ["full", "scoped"];
export const OUTPUT_MODES = ["file", "pane"];

export function resolvePermissions(provider, requested) {
  const managed = !!current()?.hub;
  if (managed && (requested !== undefined || provider === "local")) {
    const id = normalizeHeadlessProvider(provider);
    if ((id === "local" || workspaceProviders.includes(id)) &&
        (requested === undefined || ["scoped", "workspace"].includes(requested))) return requested ?? "scoped";
    throw new LlmRouterError("Only managed agents support permissions=scoped or workspace", { sent: false });
  }
  // Legacy direct callers can narrow the configured policy, never widen it.
  if (!managed && requested === "scoped") return "scoped";
  if (!managed && requested !== undefined && requested !== "full")
    throw new LlmRouterError("Workspace permissions require a managed Hub", { sent: false });
  const override = provider && `LLM_ROUTER_MCP_${providerConfig(provider).envName}_PERMISSIONS`;
  const key = override && process.env[override] ? override : "LLM_ROUTER_MCP_PERMISSIONS";
  const level = current()?.hub ? "scoped" : process.env[key] || "full";
  if (!PERMISSION_LEVELS.includes(level)) {
    throw new LlmRouterError(`${key} must be one of: ${PERMISSION_LEVELS.join(", ")}`, {
      permissions: level
    });
  }
  return level;
}

export const PROVIDER_ALIASES = {
  agy: "antigravity",
  google: "antigravity",
  gemini: "antigravity",
  gpt: "codex",
  openai: "codex",
  xai: "grok",
  meta: "muse",
  "muse-code": "muse",
  musecode: "muse"
};

export const INPUT_MODES = ["paste", "file"];

// Local HTTP chat belongs only to managed headless calls, never to the CLI
// registry or tmux. A plain llm-router-mcp process has no account store.
export function normalizeHeadlessProvider(provider) {
  if (provider === "local" && current()?.hub) return provider;
  return normalizeProvider(provider);
}

// Never switch a pending request to an endpoint that was not selected and
// checked. The caller may still ask to probe a disabled account in Manager.
export function currentLocalAccount(hub, selected) {
  const live = hub.get(selected.id);
  if (live.provider !== "local" || live.mode !== "local" ||
      live.baseUrl !== selected.baseUrl || live.model !== selected.model ||
      (live.effort ?? null) !== (selected.effort ?? null)) {
    throw new LlmRouterError("Local account changed during preflight. Retry with the updated configuration.");
  }
  return live;
}

export function listProviders(defaultsFor, hub) {
  const result = Object.values(PROVIDERS).map((provider) => {
    try {
      return describeProvider(provider, defaultsFor?.(provider.id));
    } catch (error) {
      // A bad LLM_ROUTER_MCP_<P>_MODEL must not hide the other providers.
      return { id: provider.id, displayName: provider.displayName, error: error.message };
    }
  });
  if (hub) {
    const registered = hub.list().filter((a) => a.provider === "local" && a.mode === "local");
    const local = registered.filter((a) => a.enabled);
    const order = hub.routes().find((r) => r.provider === "local" && r.purpose === "chat")?.order;
    const accounts = order ? order.map((id) => local.find((a) => a.id === id)).filter(Boolean) : local;
    const models = [...new Set(accounts.map((a) => a.model))];
    const aliases = new Map();
    for (const { model, modelAlias } of registered) {
      if (!modelAlias || !models.includes(model)) continue;
      const key = aliasKey(modelAlias);
      if (!aliases.has(key)) aliases.set(key, { model, modelAlias });
    }
    result.push({
      id: "local",
      displayName: "Local model",
      models,
      modelAliases: [...aliases.values()],
      defaultModel: models.length === 1 ? models[0] : null,
      headlessAvailable: accounts.length > 0,
      restrictedChat: { tool: "llm_chat", modes: ["chat", "review", "edit"], shell: "denied", images: true },
      agentPermissions: ["scoped", "workspace"],
      workspaceRequiresCwd: true,
      workspaceEntryPoints: ["llm_chat", "llm_headless_ask"],
      workspaceMediaRequiresHubMedia: false,
      workspaceMediaDefault: true,
      tmuxAvailable: false,
      effortLevels: localEffort.options,
      defaultEffort: accounts.length === 1 ? accounts[0].effort : null,
      effortLevelsVaryByModel: true,
      purposes: ["chat"]
    });
  }
  return result;
}

function describeProvider(provider, defaults) {
  const model = resolveModel(provider.id, defaults?.chat?.model);
  const effort = defaults?.chat?.effort ?? (provider.id === "antigravity"
    ? agyEffortSuffix(defaults?.chat?.model)?.[1]?.toLowerCase() : undefined);
  return {
    id: provider.id,
    displayName: provider.displayName,
    aliases: Object.keys(PROVIDER_ALIASES).filter((alias) => PROVIDER_ALIASES[alias] === provider.id),
    executable: provider.executable,
    defaultSessionName: provider.defaultSessionName,
    defaultModel: model || "CLI default/latest",
    supportsModelFlag: provider.supportsModelFlag,
    effortLevels: EFFORT_LEVELS[provider.id],
    defaultEffort: resolveEffort(provider.id, effort, model),
    ...(defaults ? { purposeDefaults: defaults } : {}),
    ...(current()?.hub
      ? { restrictedChat: { tool: "llm_chat", modes: ["chat", "review", "edit"], shell: "denied" } }
      : {}),
    ...(provider.id === "antigravity" ? { headlessInputModes: AGY_INPUT_MODES, inlineLimitBytes: AGY_INLINE_LIMIT } : {}),
    permissions: resolvePermissions(provider.id),
    ...(current()?.hub && workspaceProviders.includes(provider.id)
      ? { agentPermissions: ["scoped", "workspace"], workspaceRequiresCwd: true } : {}),
    defaultInputMode: resolveInputMode(provider.id),
    defaultOutputMode: resolveOutputMode(provider.id),
    defaultTmuxCommand: resolveLaunch(provider.id, { model, effort }).display,
    headlessAvailable: true
  };
}

export function normalizeProvider(provider) {
  const raw = String(provider || "").trim().toLowerCase();
  const id = Object.hasOwn(PROVIDER_ALIASES, raw) ? PROVIDER_ALIASES[raw] : raw;
  if (!Object.hasOwn(PROVIDERS, id)) {
    throw new LlmRouterError(`provider must be one of: ${Object.keys(PROVIDERS).join(", ")}`, {
      provider
    });
  }
  return id;
}

export function providerConfig(provider) {
  return PROVIDERS[normalizeProvider(provider)];
}

export function defaultWorkDir(provider, stateDir = defaultStateDir()) {
  const config = providerConfig(provider);
  return path.join(path.resolve(stateDir), "workdirs", config.id);
}

export function resolveModel(provider, requestedModel) {
  const config = providerConfig(provider);
  const envModel = process.env[`LLM_ROUTER_MCP_${config.envName}_MODEL`];
  const model = requestedModel ?? envModel ?? config.defaultModel;
  const value = typeof model === "string" ? model.trim() : "";
  // The model reaches command lines, including cmd.exe ones.
  if (value && !/^[A-Za-z0-9][A-Za-z0-9._:@/+\[\]-]{0,127}$/.test(value)) {
    throw new LlmRouterError("model may contain only letters, numbers, and . _ : @ / + - [ ]", {
      model
    });
  }
  return value;
}

export function resolveInputMode(provider, requestedMode) {
  const config = providerConfig(provider);
  const mode =
    requestedMode ||
    process.env[`LLM_ROUTER_MCP_${config.envName}_INPUT_MODE`] ||
    process.env.LLM_ROUTER_MCP_INPUT_MODE ||
    (IS_WINDOWS && current()?.hub && ["codex", "grok", "muse"].includes(config.id)
      ? "paste" : config.defaultInputMode);
  if (!INPUT_MODES.includes(mode)) {
    throw new LlmRouterError(`inputMode must be one of: ${INPUT_MODES.join(", ")}`, {
      inputMode: mode
    });
  }
  return mode;
}

export function resolveOutputMode(provider, requestedMode, permissions = resolvePermissions(provider)) {
  const config = providerConfig(provider);
  if (permissions === "workspace") return "file";
  const mode =
    requestedMode ||
    process.env[`LLM_ROUTER_MCP_${config.envName}_OUTPUT_MODE`] ||
    process.env.LLM_ROUTER_MCP_OUTPUT_MODE ||
    // Capture answers without authorizing writes outside the workspace.
    (permissions === "scoped" && (config.id === "muse" ||
      (current()?.hub && (["claude", "grok"].includes(config.id) || (IS_WINDOWS && config.id === "codex"))))
      ? "pane" : "file");
  if (!OUTPUT_MODES.includes(mode)) {
    throw new LlmRouterError(`outputMode must be one of: ${OUTPUT_MODES.join(", ")}`, {
      outputMode: mode
    });
  }
  return mode;
}

export function buildTmuxArgv(provider, model, stateDir = defaultStateDir(), effort, { permissions } = {}) {
  const config = providerConfig(provider);
  const selected = resolveModel(config.id, model);
  const argv = config.tmuxArgs(selected, {
    requestDir: requestDirFor(config.id, stateDir),
    permissions: resolvePermissions(config.id, permissions)
  });
  return [...argv, ...effortArgs(config.id, resolveEffort(config.id, effort, selected))];
}

export function requestDirFor(provider, stateDir) {
  return path.join(path.resolve(stateDir), "requests", provider);
}

export function buildTmuxCommand(provider, model) {
  return resolveLaunch(provider, { model }).display;
}

export function resolveLaunch(provider, { command, model, effort, stateDir, permissions, cwd, sessionName } = {}) {
  const config = providerConfig(provider);
  const custom = command ?? process.env[`LLM_ROUTER_MCP_${config.envName}_CMD`];
  if (permissions === "workspace") {
    const selected = resolveModel(config.id, model);
    const policy = {provider:config.id,model:selected,effort:resolveEffort(config.id, effort, selected),
      cwd,sessionName,home:current().hub.home,userHome:homedir(),execution:current().hub.workspaceExecution};
    if(custom || !cwd || !sessionName) throw new LlmRouterError("Invalid workspace launch");
    return {argv:[process.execPath, fileURLToPath(new URL("../bin/workspace-agent.js",import.meta.url)),
      Buffer.from(JSON.stringify(policy)).toString("base64url")],display:config.executable+" (workspace)",custom:false};
  }
  if (Array.isArray(custom)) {
    if (custom.length === 0 || custom.some((part) => typeof part !== "string" || part === "")) {
      throw new LlmRouterError("command must be a non-empty string or a list of non-empty strings", {
        command
      });
    }
    return { argv: custom, display: custom.map(shellQuote).join(" "), custom: true };
  }
  if (typeof custom === "string" && custom.trim()) {
    // One argument: tmux runs it through its default-shell.
    return { argv: [custom], display: custom, custom: true };
  }
  const argv = buildTmuxArgv(provider, model, stateDir, effort, { permissions });
  const display = argv.map(shellQuote).join(" ");
  return { argv, display, custom: false };
}

export function filePointerLine(promptPath) {
  return `Read the Markdown request file at ${promptPath} and follow its instructions exactly.`;
}

export function shellQuote(value) {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(value)) {
    return value;
  }
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function agyResult(run, result) {
  if (result?.status === "SUCCESS" && typeof result.response === "string") {
    // Some runtimes include the selected model in the final result. Never
    // infer it from response text, the requested alias or internal tool events.
    const reported = result.model ?? result.model_id;
    const confirmedModel = typeof reported === "string" && reported.trim() && reported.length <= 128
      ? reported.trim() : null;
    return { ...run, stdout: result.response, confirmedModel };
  }
  let error = typeof result?.error === "string" ? result.error.trim() : "";
  if (!error && !run.timedOut && !run.cancelled && (!run.stderr.trim() || run.code === 0)) {
    error =
      result?.status && result.status !== "SUCCESS"
        ? `agy ended with status ${result.status}`
        : "agy did not return a valid stream-json result";
  }
  return {
    ...run,
    stdout: "",
    stderr: error && !run.stderr.includes(error) ? `${run.stderr.trimEnd()}\n${error}`.trim() : run.stderr,
    protocolError: true,
    cancelled: run.cancelled || result?.status === "CANCELED"
  };
}

function durationForAgy(timeoutMs) {
  const seconds = Math.max(1, Math.ceil(normalizeTimeout(timeoutMs, 300000) / 1000));
  return `${seconds}s`;
}

// The CLI can expose more levels than a particular model accepts. Pass only
// explicit settings, leaving the CLI's own model defaults intact.
export const EFFORT_LEVELS = {
  codex: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  claude: ["low", "medium", "high", "xhigh", "max"],
  grok: ["low", "medium", "high", "xhigh"],
  antigravity: ["none", "low", "medium", "high", "xhigh", "max"],
  muse: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
};

export function agyEffortSuffix(model) {
  return /-(none|low|medium|high|xhigh|max)$/i.exec(model?.trim());
}

export function resolveEffort(provider, requested, model = "") {
  const { id, envName } = providerConfig(provider);
  const value = requested ?? (process.env[`LLM_ROUTER_MCP_${envName}_EFFORT`] || null);
  if (value === null) return null;
  if (!EFFORT_LEVELS[id].includes(value)) {
    throw new LlmRouterError(`Unsupported effort for ${id}. Choose ${EFFORT_LEVELS[id].join(", ")}`);
  }
  const suffix = id === "antigravity" && agyEffortSuffix(model)?.[1];
  if (suffix && suffix.toLowerCase() !== value) {
    throw new LlmRouterError("effort conflicts with the agy model suffix", { model, effort: value });
  }
  return value;
}

export function effortArgs(provider, effort) {
  if (!effort) return [];
  if (provider === "codex") return ["-c", "model_reasoning_effort=" + effort];
  return [provider === "grok" || provider === "muse" ? "--reasoning-effort" : "--effort", effort];
}

export const AGY_INPUT_MODES = ["auto", "stream-json", "file"];
// Conservative router policy based on observed truncation, not an agy limit.
export const AGY_INLINE_LIMIT = 150 * 1024;

export function headlessInput(provider, requested, bytes) {
  if (provider !== "antigravity") {
    if (requested && requested !== "auto") throw new LlmRouterError("Headless inputMode overrides require agy");
    return { inputMode: ["grok", "muse"].includes(provider) ? "file" : "stdin" };
  }
  const mode = requested ?? (process.env.LLM_ROUTER_MCP_ANTIGRAVITY_HEADLESS_INPUT || "auto");
  if (!AGY_INPUT_MODES.includes(mode)) {
    throw new LlmRouterError("agy headless inputMode must be auto, stream-json or file");
  }
  const checkEnd = bytes > AGY_INLINE_LIMIT;
  if (checkEnd && mode === "stream-json") {
    throw new LlmRouterError("Large agy prompt. Use inputMode=file or split the input to avoid silent truncation.", {
      code: "PROMPT_TOO_LARGE", promptBytes: bytes, inlineLimitBytes: AGY_INLINE_LIMIT
    });
  }
  return { inputMode: checkEnd || mode === "file" ? "file" : "stream-json", checkEnd };
}
