import path from "node:path";
import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { currentLocalAccount } from "../providers.js";
import { LlmRouterError } from "../runtime.js";
import { environment } from "./context.js";
import { nativeHubPath } from "./paths.js";
import { completeLocal, localUserMessage } from "./local-chat.js";
import { z } from "zod";
import { unresolvedTools } from "./workspace-receipts.js";
import { mediaTools, workspaceTools } from "./workspace-tools.js";
import { budgetKey, transcriptBytes as maxBytes } from "./workspace-text.js";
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
const maxTextCorrections = 2;

// Some servers leave an unparseable native call in assistant text and
// report a normal stop. Recognize the envelope only. Never repair, parse
// or execute arguments from prose. Leave quoted documentation untouched.
function textTool(content, allowed) {
  if (typeof content !== "string" || !/\[TOOL_CALLS\]|<tool_call>/.test(content)) return;
  let fence;
  const prose = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    const delimiter = /^(?:`{3,}|~{3,})/.exec(trimmed)?.[0];
    if (fence) {
      if (delimiter?.startsWith(fence) && !trimmed.slice(delimiter.length).trim()) fence = undefined;
      continue;
    }
    if (delimiter) {
      fence = delimiter;
      continue;
    }
    if (trimmed.startsWith(">")) continue;
    prose.push(trimmed.replace(/`[^`]*`/g, " "));
  }
  const text = prose.join("\n");
  const match =
    /\[TOOL_CALLS\]\s*([\w.-]+)\s*(?:\[CALL_ID\][\w.-]+)?(?:\[ARGS\]|\{)/.exec(text) ??
    /(?:<tool_call>|\[TOOL_CALLS\]\s*\[?)\s*\{\s*(?:"name"\s*:\s*"([\w.-]+)")?/.exec(text);
  if (!match) return;
  return allowed.has(match[1]) ? match[1] : "other";
}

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

// Track skipped siblings separately within this turn. A corrected invalid
// call may have completely different arguments. A valid sibling must still
// refer to the same target. Never persist these keys in receipts or history.
function target({ name, args }) {
  return JSON.stringify([
    name,
    args.path,
    args.offset,
    args.startLine,
    args.endLine,
    args.find,
    args.file,
    args.argv,
    args.name,
    args.nonce,
    args.idempotencyKey,
  ]);
}

// Keep file names and revisions in turn memory only. A jump to the end
// cannot clear an earlier gap or combine pages from different revisions.
function trackRead(pending, delivery, cwd, action, content, call) {
  const { name, args } = action;
  if (args.find) return;
  const page = JSON.parse(content);
  if (typeof page.text !== "string") return;
  const file = args.path && path.relative(cwd, path.resolve(cwd, args.path));
  const key =
    name === "workspace_skill"
      ? JSON.stringify([name, args.name, args.file ?? "SKILL.md"])
      : JSON.stringify([
          name,
          process.platform === "win32" ? file.toLowerCase() : file,
          args.startLine ?? 1,
          args.endLine,
        ]);
  let entry = pending.get(key);
  if (!entry || entry.revision !== page.revision) {
    entry = { tool: name, call, revision: page.revision, pages: [], nextOffset: 0 };
    pending.set(key, entry);
  }
  // The workspace tool can succeed even if the model server rejects the
  // next request. Only credit a page once its delivery is confirmed.
  delivery.push({ entry, from: args.offset ?? 0, to: page.nextOffset ?? Infinity });
}

function confirmRead({ entry, from, to }) {
  // A page starting at the end can arrive before a missing middle page.
  // Each interval ends at the next cursor or the requested range's end.
  entry.pages.push([from, to]);
  entry.pages.sort(([a], [b]) => a - b);
  let next = 0;
  for (const [from, to] of entry.pages) {
    if (from > next) break;
    next = Math.max(next, to);
  }
  entry.nextOffset = next;
}

// Allow for one reply per batch and the serialized envelope of each
// individual page. Reclaim unused allowance as results arrive.
const replySpace = 512;
const maxOffset = Number.MAX_SAFE_INTEGER;
const pageEnvelope =
  Buffer.byteLength(
    JSON.stringify({
      role: "tool",
      tool_call_id: "",
      content: JSON.stringify({
        revision: "0".repeat(16),
        text: "",
        offset: maxOffset,
        nextOffset: maxOffset,
        totalChars: maxOffset,
      }),
    }),
  ) - 2;
const readOverhead = ({ id }) => pageEnvelope + Buffer.byteLength(JSON.stringify(id));

function readWarnings(pending) {
  const unfinished = [...pending.values()].filter((entry) => Number.isFinite(entry.nextOffset));
  if (!unfinished.length) return {};
  return {
    warning: "Text remains unread. Check incompleteReads before relying on whole-file coverage.",
    incompleteReads: unfinished.map(({ tool, call, nextOffset }) => ({ tool, call, nextOffset })),
  };
}

function markSkipped(pending, actions) {
  const counts = new Map();
  for (const action of actions) {
    const key = action.problem ? action.name : target(action);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    // Re-proposing the same rejected batch doesn't multiply the work owed.
    if ((pending.get(key)?.count ?? 0) < count) pending.set(key, { name: action.name, count });
  }
}

function resolveSkipped(pending, action) {
  if (!pending.size) return;
  const exact = target(action);
  const key = pending.has(exact) ? exact : action.name;
  const entry = pending.get(key);
  if (entry && --entry.count === 0) pending.delete(key);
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

async function runLoop(hub, client, live, input, signal, state) {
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
  const delivery = [];
  // Without any usage report, leave half the advertised window for
  // instructions, schemas, history and prompt. Charge new messages once.
  let estimatedUse = Math.floor((input.contextTokens ?? 0) / 2);
  let measuredAt = 0;
  let bytes = 0,
    executed = 0,
    consecutiveInvalid = 0,
    consecutiveText = 0,
    modelRounds = 0;
  let info = {};
  function append(message) {
    bytes += Buffer.byteLength(JSON.stringify(message));
    if (bytes > maxBytes) return false;
    messages.push(message);
    return true;
  }
  const pause = (code, reason, answer) => {
    const error =
      reason + " Check toolCalls and pending jobs before continuing. Do not repeat completed work.";
    return { ...info, modelRounds, usage: state.usage, paused: true, code, error, answer: answer ?? error };
  };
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
        !["LOCAL_RESPONSE_TRUNCATED", "LOCAL_TOOLS_REJECTED", "LOCAL_IMAGE_REQUEST_REJECTED"].includes(code)
      )
        throw e;
      if (!modelRounds) {
        if (!history.length) throw e;
        // Do not append an oversized/rejected follow-up to every future
        // request. A length stop did run inference, unlike an HTTP rejection.
        throw new LlmRouterError(
          e.message + " Shorten this turn or start a new chat. Prior history is unchanged.",
          {
            ...e.details,
            ...(code === "LOCAL_RESPONSE_TRUNCATED" ? { preserveHistory: true } : { notSubmitted: true }),
          },
        );
      }
      if (e.details.usage) accumulate(state.usage, e.details.usage);
      if (code === "LOCAL_RESPONSE_TRUNCATED") {
        info.finishReason = "length";
        modelRounds++;
      }
      return pause(
        code,
        e.message +
          (delivery.length
            ? " The model may not have received the latest text. Continue with a smaller maxChars or a line range."
            : ""),
      );
    }
    for (const page of delivery) confirmRead(page);
    delivery.length = 0;
    const { message, usage, ...meta } = response;
    info = meta;
    modelRounds++;
    live();
    accumulate(state.usage, usage);
    const calls = message.tool_calls ?? [];
    const name = textTool(message.content, allowed);
    if (name) {
      state.unparsedToolCalls++;
      markSkipped(state.skipped, [{ name, problem: true }]);
      // A mixed response may describe the same action twice. Do not run
      // any part of it or echo its content into this or a later turn.
      if (calls.length) {
        for (const { function: fn } of calls) {
          const tool = allowed.has(fn.name) ? fn.name : "other";
          markSkipped(state.skipped, [{ name: tool, problem: true }]);
        }
        return pause("LOCAL_TOOL_TEXT", "The model mixed native calls and tool syntax in text. Nothing in this batch ran.");
      }
      if (++consecutiveInvalid >= maxInvalidBatches || ++consecutiveText > maxTextCorrections)
        return pause("LOCAL_TOOL_TEXT", "The local server returned tool syntax as text. The proposed call did not run.");
      const hint = name === "workspace_run" ? " Close the argv array before the optional timeoutMs field." : "";
      const tool = name === "other" ? "tool" : name;
      if (
        !append({ role: "assistant", content: "[Unexecuted tool request omitted.]" }) ||
        !append({
          role: "user",
          content:
            "The last " + tool + " request was plain text and did not execute. " +
            "Use the native function calling interface for any remaining work." + hint +
            " Do not repeat completed calls. Put documentation examples inside fenced code blocks.",
        })
      )
        return full();
      continue;
    }
    if (!calls.length && info.finishReason === "stop") {
      if (state.skipped.size)
        return pause("LOCAL_TOOL_INVALID", "The model did not correct all skipped calls.", message.content);
      return { ...info, answer: message.content, usage: state.usage, modelRounds };
    }
    if (!calls.length || info.finishReason !== "tool_calls")
      throw error("CHAT_INCOMPLETE", "Local agent did not finish a complete tool call or answer.");
    const actions = batch(calls, allowed, seen, state.denied);
    // Windows TEMP may use an 8.3 spelling of the Hub home. Match the
    // trusted prefix used by checkProject before comparing or opening a
    // file. The workspace still checks every component under that root.
    for (const action of actions) {
      if (action.name === "workspace_read" && !action.problem)
        action.args.path = nativeHubPath(hub, action.args.path);
    }
    if (executed + calls.length > maxCalls)
      return pause(
        "LOCAL_AGENT_LIMIT",
        "The next batch would exceed 256 tool calls. None of that batch ran.",
      );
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
      markSkipped(state.skipped, actions);
      for (const action of actions) {
        if (!append({ role: "tool", tool_call_id: action.id, content: correction(action) })) return full();
      }
      if (++consecutiveInvalid >= maxInvalidBatches)
        return pause("LOCAL_TOOL_INVALID", "The model repeatedly supplied invalid tool arguments.");
      continue;
    }
    const rejectedActions = [];
    // Per-completion usage already includes earlier rounds. Do not subtract
    // the accumulated billing total. Count each subsequent result once.
    if (usage.total_tokens != null || usage.prompt_tokens != null) {
      estimatedUse = usage.total_tokens ?? usage.prompt_tokens + (usage.completion_tokens ?? 0);
      measuredAt = bytes;
    }
    const used = estimatedUse + (bytes - measuredAt);
    const beforeResults = bytes;
    const isRead = ({ name }) => name === "workspace_read" || name === "workspace_skill";
    const reads = actions.filter(isRead);
    let readsLeft = reads.filter(({ args }) => !args.find).length;
    let reserved = reads.reduce((sum, item) => sum + readOverhead(item), replySpace);
    for (const action of actions) {
      live();
      const reading = isRead(action);
      const request = { name: action.name, arguments: action.args };
      if (reading && action.args.find) {
        // A search returns a position, so it needs no share of the text.
        reserved -= readOverhead(action);
      } else if (reading) {
        // The server's tokenizer is not generally available. A byte per
        // remaining token is conservative for UTF-8 code. Keep room for a
        // reply and the tool message wrapper, also on legacy endpoints.
        const remaining = input.contextTokens
          ? input.contextTokens - used - (bytes - beforeResults)
          : Infinity;
        const budget = Math.floor((Math.min(maxBytes - bytes, remaining) - reserved) / readsLeft--);
        reserved -= readOverhead(action);
        if (budget < 8)
          return remaining < maxBytes - bytes
            ? pause("LOCAL_CONTEXT_FULL", "The local model has too little space left for another read.")
            : full();
        request._meta = { [budgetKey]: budget };
      }
      state.inFlight = action.name;
      const result = await client.callTool(request, undefined, options());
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
      if (rejected) rejectedActions.push({ name: action.name, problem: true });
      else {
        executed++;
        if (reading && !result.isError)
          trackRead(state.pendingReads, delivery, cwd, action, content, executed);
        resolveSkipped(state.skipped, action);
      }
      if (!append({ role: "tool", tool_call_id: action.id, content })) return full();
    }
    if (rejectedActions.length) {
      markSkipped(state.skipped, rejectedActions);
      state.invalidBatches++;
      if (++consecutiveInvalid >= maxInvalidBatches)
        return pause("LOCAL_TOOL_INVALID", "The model repeatedly supplied invalid tool arguments.");
    } else {
      consecutiveInvalid = consecutiveText = 0;
      state.skipped.delete("other");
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
    skipped: new Map(),
    pendingReads: new Map(),
    invalidBatches: 0,
    unparsedToolCalls: 0,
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
    answer = await runLoop(hub, client, live, input, signal, state);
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
    failure?.code === ErrorCode.RequestTimeout;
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
    ...readWarnings(state.pendingReads),
    ...(state.invalidBatches ? { invalidBatches: state.invalidBatches } : {}),
    ...(state.unparsedToolCalls ? { unparsedToolCalls: state.unparsedToolCalls } : {}),
    ...(state.skipped.size
      ? { skippedTools: [...new Set([...state.skipped.values()].map((entry) => entry.name))] }
      : {}),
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
  if (answer.paused && denied.every((t) => t === "workspace_read" || t === "workspace_list")) {
    return {
      ...result,
      ...answer,
      success: false,
      ok: false,
      status: "paused",
      retryable: false,
    };
  }
  if (denied.length && answer.paused) delete answer.paused;
  return { ...answer, ...result };
}
