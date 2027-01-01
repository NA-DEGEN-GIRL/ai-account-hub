import path from "node:path";
import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { currentLocalAccount } from "../providers.js";
import { LlmRouterError } from "../runtime.js";
import { environment } from "./context.js";
import { completeLocal, localUserMessage } from "./local-chat.js";
import { z } from "zod";
import { unresolvedTools } from "./workspace-receipts.js";
import { mediaTools, workspaceTools } from "./workspace-tools.js";
import {
  mergeReceipts,
  workspaceOutcome,
  workspaceServer,
  workspaceInstructions,
} from "./workspace-agent.js";
import { createAgentDirectory, removeAgentDirectory } from "./workspace-lifecycle.js";

// Each non-final round must contain at least one call. Bound actual work
// and consecutive invalid proposals independently, without a round cutoff.
const maxCalls = 256;
const maxInvalidBatches = 4;
const maxBytes = 8 * 1024 * 1024;

function error(code, message) {
  return new LlmRouterError(message, { code, retryable: false });
}

// Validate a whole batch before executing its first call. A model response is
// never an authorization to extend the tool inventory.
function batch(calls, allowed, seen, denied) {
  const batchIds = new Set();
  return calls.map(({ id, function: fn }) => {
    if (!allowed.has(fn.name)) {
      denied.add(/^[a-zA-Z][a-zA-Z0-9_.-]{0,80}$/.test(fn.name) ? fn.name : "other");
      throw error("PERMISSION_DENIED", "Local agent requested a tool outside this workspace policy.");
    }
    if (batchIds.has(id) || id.length > 256 || /[\x00-\x1f]/.test(id))
      throw error("LOCAL_TOOL_INVALID", "Invalid or repeated local tool call ID.");
    batchIds.add(id);
    // Some engines restart their ID counter on every completion. Pair the
    // new call and result under a unique ID in the transcript we send back.
    if (seen.has(id)) {
      let n = seen.size;
      do {
        id = "hub_call_" + n++;
      } while (seen.has(id));
    }
    seen.add(id);
    let args;
    try {
      args = JSON.parse(fn.arguments);
    } catch {}
    if (!args || Array.isArray(args) || typeof args !== "object")
      return { id, name: fn.name, problem: "Provide one valid JSON object as arguments." };
    const { validate, properties, refinement } = allowed.get(fn.name);
    const extra = Object.keys(args).find((key) => !Object.hasOwn(properties, key));
    let problem;
    if (extra !== undefined) {
      const key = /^[a-zA-Z_][\w-]{0,63}$/.test(extra) ? " " + extra : "";
      problem = "Unknown argument" + key + ". Allowed: " + Object.keys(properties).join(", ");
    } else {
      const check = validate(args);
      if (!check.valid) problem = check.errorMessage?.slice(0, 512) || "Check the tool's input schema.";
      else if (refinement) {
        const parsed = refinement.safeParse(args);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          problem = (issue.path.join(".") + ": " + issue.message).slice(0, 512);
        }
      }
    }
    return { id, name: fn.name, args, problem };
  });
}

function correction(action) {
  return JSON.stringify({
    ok: false,
    code: action.problem ? "LOCAL_TOOL_INVALID" : "LOCAL_TOOL_SKIPPED",
    tool: action.name,
    error: action.problem ?? "Another call in this batch has invalid arguments.",
    guidance:
      "Nothing in this batch ran. Correct the arguments and request the needed calls again. Do not repeat earlier completed work.",
  });
}

function accumulate(total, usage) {
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    if (usage[key] !== undefined) total[key] = (total[key] ?? 0) + usage[key];
  }
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined) {
    total.completion_tokens_details ??= { reasoning_tokens: 0 };
    total.completion_tokens_details.reasoning_tokens += reasoning;
  }
}

async function runLoop(client, live, input, signal, state) {
  const { cwd, hubMedia, history = [], effort } = input;
  const options = () => ({ signal, timeout: Math.max(1, state.deadline - Date.now()) });
  const { tools: registry } = await client.listTools({}, options());
  const allowed = new Map();
  const validator = new AjvJsonSchemaValidator();
  // Video providers also import the core local entry point. Load the
  // refinements after module initialization to avoid a startup cycle.
  const { mediaInputShapes } = await import("./media-inputs.js");
  const shapes = mediaInputShapes();
  const tools = [];
  for (const { name, description, inputSchema } of registry) {
    if (!workspaceTools.includes(name) || (!hubMedia && mediaTools.includes(name) && name !== "hub_accounts"))
      continue;
    const parameters = { ...inputSchema, additionalProperties: false };
    allowed.set(name, {
      validate: validator.getValidator(parameters),
      properties: parameters.properties ?? {},
      refinement: shapes[name] && z.object(shapes[name]),
    });
    tools.push({ type: "function", function: { name, description, parameters } });
  }
  if (
    !allowed.has("workspace_list") ||
    !allowed.has("workspace_read") ||
    !allowed.has("workspace_skill") ||
    !allowed.has("hub_accounts")
  )
    throw error("WORKSPACE_UNAVAILABLE", "Local agent could not connect to the required workspace tools.");
  const messages = [
    { role: "system", content: workspaceInstructions(cwd, hubMedia, state.execution) },
    ...history,
    localUserMessage(live(), {
      ...input,
      prompt:
        hubMedia && input.mediaPaths
          ? input.prompt +
            "\n[Image paths for requested media work only: " +
            JSON.stringify(input.mediaPaths) +
            "]"
          : input.prompt,
    }),
  ];
  const seen = new Set();
  let bytes = 0,
    executed = 0,
    consecutiveInvalid = 0,
    modelRounds = 0;
  let info = { model: input.model };
  function append(message) {
    bytes += Buffer.byteLength(JSON.stringify(message));
    if (bytes > maxBytes) return false;
    messages.push(message);
    return true;
  }
  const pause = (code, reason) => ({
    ...info,
    modelRounds,
    usage: state.usage,
    paused: true,
    code,
    answer: reason + " Check toolCalls and pending jobs before continuing. Do not repeat completed work.",
  });
  const full = () => pause("LOCAL_AGENT_LIMIT", "The local tool transcript reached its size limit.");
  for (;;) {
    let response;
    try {
      response = await completeLocal(
        live(),
        { messages, tools, effort, timeoutMs: options().timeout },
        signal,
      );
    } catch (e) {
      // Some servers hit their own context/output limit before Hub's byte
      // limit. Keep confirmed work, never execute or replay a truncated call.
      const code = e.details?.code;
      if (
        !(executed || history.length || state.invalidBatches) ||
        !["LOCAL_RESPONSE_TRUNCATED", "LOCAL_TOOLS_REJECTED", "LOCAL_IMAGE_REQUEST_REJECTED"].includes(code)
      )
        throw e;
      if (e.details.usage) accumulate(state.usage, e.details.usage);
      if (code === "LOCAL_RESPONSE_TRUNCATED") {
        info.finishReason = "length";
        modelRounds++;
      }
      return pause(code, e.message);
    }
    const { message, usage, ...meta } = response;
    info = meta;
    modelRounds++;
    live();
    accumulate(state.usage, usage);
    const calls = message.tool_calls ?? [];
    if (!calls.length && info.finishReason === "stop") {
      if (state.skipped.size)
        return pause("LOCAL_TOOL_INVALID", "The model did not correct all skipped calls.");
      return { ...info, answer: message.content, usage: state.usage, modelRounds };
    }
    if (!calls.length || info.finishReason !== "tool_calls")
      throw error("CHAT_INCOMPLETE", "Local agent did not finish a complete tool call or answer.");
    if (executed + calls.length > maxCalls)
      return pause(
        "LOCAL_AGENT_LIMIT",
        "The next batch would exceed 256 tool calls. None of that batch ran.",
      );
    const actions = batch(calls, allowed, seen, state.denied);
    // Preserve reasoning_content if required by the serving engine, in this
    // turn's memory only. Never send arbitrary server fields back as messages.
    const assistant = {
      role: "assistant",
      content: typeof message.content === "string" ? message.content : null,
      ...(typeof message.reasoning_content === "string"
        ? { reasoning_content: message.reasoning_content }
        : {}),
      tool_calls: calls.map(({ function: fn }, i) => ({
        id: actions[i].id,
        type: "function",
        function: { name: fn.name, arguments: actions[i].args ? fn.arguments : "{}" },
      })),
    };
    if (!append(assistant)) return full();
    if (actions.some((action) => action.problem)) {
      state.invalidBatches++;
      for (const action of actions) {
        state.skipped.add(action.name);
        if (!append({ role: "tool", tool_call_id: action.id, content: correction(action) })) return full();
      }
      if (++consecutiveInvalid >= maxInvalidBatches)
        return pause("LOCAL_TOOL_INVALID", "The model repeatedly supplied invalid tool arguments.");
      continue;
    }
    consecutiveInvalid = 0;
    for (const action of actions) {
      live();
      state.inFlight = action.name;
      const result = await client.callTool(
        { name: action.name, arguments: action.args },
        undefined,
        options(),
      );
      const content = result.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      if (!content) throw error("LOCAL_TOOL_INVALID", "Workspace returned no text receipt.");
      // The SDK can reject a refinement (e.g. a whitespace-only prompt)
      // before the workspace handler runs. Its error is plain text. All
      // audited results, including handler failures, are JSON envelopes.
      const rejected =
        result.isError &&
        /^MCP error -32602: (?:Input validation error: )?Invalid arguments for tool /.test(content);
      if (result.isError && !rejected) state.errors.push(action.name);
      state.inFlight = null;
      executed++;
      if (rejected) state.skipped.add(action.name);
      else state.skipped.delete(action.name);
      if (!append({ role: "tool", tool_call_id: action.id, content })) return full();
    }
  }
}

// On interruption a partial last line must not erase earlier operations.
export function localReceipts(text) {
  const events = [];
  let invalid = false;
  for (const line of text.trim().split("\n")) {
    try {
      const event = JSON.parse(line);
      if (!event || typeof event !== "object") invalid = true;
      else events.push(event);
    } catch {
      invalid = true;
    }
  }
  return { ready: events[0]?.ready === true, calls: mergeReceipts(events), invalid };
}

export async function localWorkspace(hub, account, input, parent) {
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const revision = hub.registration(account.id);
  const login = hub.loginRevision(account.id);
  function live() {
    signal.throwIfAborted();
    // Check the pin before chat verification closes the stream. Closing it
    // aborts this signal and would misreport an account change as a cancellation.
    if (
      revision !== hub.registration(account.id) ||
      login !== hub.loginRevision(account.id) ||
      !hub.get(account.id).enabled
    )
      throw error(
        "LOCAL_ACCOUNT_CHANGED",
        "Local account changed. Answer withheld. No further actions were taken.",
      );
    input.beforeSubmit?.();
    return currentLocalAccount(hub, account);
  }
  live();
  const base = await createAgentDirectory(path.join(hub.state, "workspace-agents"));
  const audit = path.join(base, "calls.jsonl");
  const client = new Client({ name: "hub-local-agent", version: "1" });
  const state = {
    execution: hub.workspaceExecution,
    deadline: Date.now() + input.timeoutMs,
    denied: new Set(),
    skipped: new Set(),
    invalidBatches: 0,
    errors: [],
    usage: {},
  };
  let answer,
    failure,
    ready = false,
    invalid = false,
    cleanupPending = false;
  let calls = [];
  try {
    const transport = new StdioClientTransport({
      ...workspaceServer(hub.home, input.cwd, audit, undefined, hub.workspaceExecution, "local"),
      cwd: base,
      stderr: "ignore",
      env: environment(hub, { mode: "system", provider: "none" }),
    });
    await client.connect(transport, { signal, timeout: Math.min(30000, input.timeoutMs) });
    answer = await runLoop(client, live, input, signal, state);
    live();
  } catch (e) {
    failure = e;
  } finally {
    await client.close().catch(() => {
      invalid = true;
    });
    try {
      const log = localReceipts(await readFile(audit, "utf8"));
      ready = log.ready;
      calls = log.calls;
      invalid ||= log.invalid;
    } catch {
      invalid = true;
    }
    cleanupPending = !(await removeAgentDirectory(base));
  }
  for (const call of calls) if (call.status === "denied") state.denied.add(call.tool);
  const failed = unresolvedTools(calls);
  for (const name of new Set(state.errors)) {
    const recorded = calls.filter((c) => c.tool === name && ["failed", "denied"].includes(c.status));
    if (recorded.length < state.errors.filter((tool) => tool === name).length) failed.add(name);
  }
  if (state.inFlight) failed.add(state.inFlight);
  const denied = [...state.denied];
  const timedOut =
    signal.reason?.name === "TimeoutError" ||
    !!failure?.details?.timedOut ||
    failure?.name === "TimeoutError" ||
    failure?.code === ErrorCode.RequestTimeout ||
    (!!failure && !signal.aborted && Date.now() >= state.deadline);
  const outcome = workspaceOutcome({
    execution: hub.workspaceExecution,
    code: failure ? 1 : 0,
    workspaceUnavailable: !ready,
    finishedResponse: ready && !invalid && !failure && !!answer,
    protocolError: invalid || !answer || failed.size > 0,
    ...(denied.length ? { permissionDenials: { count: denied.length, tools: denied } } : {}),
    ...(failed.size ? { failedTools: [...failed].filter((t) => !state.denied.has(t)) } : {}),
    confirmedModel: answer?.model,
    toolCalls: calls,
    cleanupPending,
    timedOut,
    cancelled: signal.aborted && !timedOut,
  });
  const result = {
    provider: "local",
    policy: "workspace",
    hubMedia: !!input.hubMedia,
    ...(state.invalidBatches ? { invalidBatches: state.invalidBatches } : {}),
    ...(state.skipped.size ? { skippedTools: [...state.skipped] } : {}),
    deniedToolCalls:
      calls.filter((c) => c.status === "denied").length +
      denied.filter((t) => !calls.some((c) => c.tool === t && c.status === "denied")).length,
    ...outcome,
  };
  if (failure || signal.aborted || !ready || invalid) {
    const known = failure instanceof LlmRouterError && !signal.aborted;
    let message = known
      ? failure.message
      : signal.aborted || timedOut || !ready
        ? outcome.error
        : "Local agent request failed. Check toolCalls before retrying.";
    const details = { ...(known ? failure.details : {}), ...result };
    if (calls.length || state.inFlight) {
      delete details.notSubmitted;
      message =
        "The local agent stopped after starting work. Check toolCalls and job status before resuming. Do not resubmit automatically.";
    }
    throw new LlmRouterError(message, {
      ...details,
      ...(ready && !invalid && !denied.length && timedOut && input.beforeSubmit
        ? { preserveTurn: true }
        : {}),
      ...(timedOut ? { timedOut: true } : signal.aborted ? { cancelled: true } : {}),
      retryable: false,
    });
  }
  if (answer.paused && !denied.length) {
    return {
      ...result,
      ...answer,
      success: false,
      ok: false,
      status: "paused",
      retryable: false,
      error: answer.answer,
    };
  }
  return { ...answer, ...result };
}
