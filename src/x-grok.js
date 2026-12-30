import path from "node:path";
import { postLink } from "./x-posts.js";
import { createAgentDirectory, removeAgentDirectory } from "./hub/workspace-lifecycle.js";
import { grokSearchLaunch } from "./hub/workspace-grok.js";
import { ensurePrivateDir, LlmRouterError } from "./runtime.js";
import { runCommand } from "./process.js";

const xTools = new Set([
  "x_search",
  "x_keyword_search",
  "x_semantic_search",
  "x_user_search",
  "x_thread_fetch",
]);

function receipt(block, call) {
  try {
    const info = JSON.parse(block.content);
    if (info.error) return;
    // Unified Grok wraps the *native x_search* reply in a WebSearch
    // payload. Check the invocation, matching query and ID, never the
    // payload type by itself. A general web_search cannot pass this gate.
    if (info.type === "WebSearch") {
      if (
        call.name !== "x_search" ||
        typeof info.query !== "string" ||
        !info.query.trim() ||
        info.query.trim() !== call.input?.query?.trim() ||
        typeof info.content !== "string" ||
        !info.content.trim() ||
        !Array.isArray(info.citations)
      )
        return;
      const urls = info.citations
        .map(postLink)
        .filter(Boolean)
        .map((p) => p.url);
      return { name: "x_search", query: info.query.slice(0, 4096), citations: [...new Set(urls)] };
    }
    if (
      !xTools.has(info.name) ||
      info.id !== block.tool_use_id ||
      (call.input?.variant !== "XSearch" && call.name !== info.name)
    )
      return;
    const args = typeof info.input === "string" ? JSON.parse(info.input) : info.input;
    const record = { name: info.name };
    for (const key of ["query", "mode", "limit", "post_id", "tweet_id"]) {
      if (typeof args?.[key] === "string" || Number.isSafeInteger(args?.[key]))
        record[key] = String(args[key]).slice(0, 4096);
    }
    return record;
  } catch {
    return undefined;
  }
}

// Observe CLI events, never a transcript or "tool calls" quoted by the
// model. The hosted service may return only a receipt, not the actual rows.
export function searchTrace(onInvalid) {
  let session,
    model,
    end,
    invalid,
    failedCalls = 0;
  const ids = new Set();
  const pending = new Map();
  const completed = [];
  const reject = (reason) => {
    invalid = reason;
    onInvalid?.();
  };
  const onLine = (line) => {
    if (invalid || !line.trim()) return;
    try {
      const e = JSON.parse(line);
      if (end || e.parent_tool_use_id != null || e.permission_denials?.length)
        return reject("unexpected-session-or-denial");
      if (e.type === "system" && e.subtype === "init") {
        if (session || !e.session_id || e.permissionMode !== "dontAsk") return reject("session-policy");
        if (!Array.isArray(e.tools) || e.tools.length) return reject("local-tools-enabled");
        if (!Array.isArray(e.mcp_servers) || e.mcp_servers.length) return reject("mcp-enabled");
        session = e.session_id;
        model = e.model;
        return;
      }
      if (!session || e.session_id !== session) return reject("session-mismatch");
      if (e.type === "result") {
        end = e;
        return;
      }
      if (!["assistant", "user"].includes(e.type)) return reject("unexpected-event");
      for (const b of e.message.content) {
        if (["thinking", "redacted_thinking", "text"].includes(b.type)) continue;
        if (e.type === "assistant" && ["tool_use", "server_tool_use"].includes(b.type)) {
          const native = b.input?.variant === "XSearch" && b.input.backend === true && b.name === "X search:";
          if ((!native && !xTools.has(b.name)) || typeof b.id !== "string" || !b.id || ids.has(b.id))
            return reject("unexpected-tool");
          ids.add(b.id);
          pending.set(b.id, b);
        } else if (e.type === "user" && b.type === "tool_result" && pending.has(b.tool_use_id)) {
          const result = receipt(b, pending.get(b.tool_use_id));
          if (b.is_error || !result) failedCalls++;
          else completed.push(result);
          pending.delete(b.tool_use_id);
        } else return reject("unexpected-block");
      }
    } catch {
      reject("invalid-json");
    }
  };
  return {
    onLine,
    finish(code, stderr) {
      const diagnostic = [stderr, end?.is_error ? end.result : ""].join(" ");
      if (
        (code || end?.is_error) &&
        /not signed in|no auth credentials|invalid_grant|refreshTokenRejected/i.test(diagnostic)
      )
        throw new LlmRouterError("Sign in to Grok to use X search.", {
          code: "X_SEARCH_LOGIN_REQUIRED",
        });
      if (code !== 0 && !session && (!invalid || invalid === "invalid-json"))
        throw new LlmRouterError(
          "Grok exited before starting X search. Check the CLI version and launch options.",
          {
            code: "X_SEARCH_CLI_FAILED",
          },
        );
      if (invalid)
        throw new LlmRouterError("Grok returned unexpected tools or events. Search results withheld.", {
          code: "X_SEARCH_UNEXPECTED_TRACE",
          reason: invalid,
        });
      if (
        code !== 0 ||
        !end ||
        end.is_error ||
        end.subtype !== "success" ||
        end.stop_reason !== "end_turn" ||
        (failedCalls && !completed.some((call) => call.citations?.length)) ||
        pending.size
      )
        throw new LlmRouterError("Grok did not complete the X search. Check CLI access and quota.", {
          code: "X_SEARCH_FAILED",
        });
      if (!completed.length)
        throw new LlmRouterError(
          "No completed native X search was observed. Check the selected Grok CLI and account for hosted X search access. This is not a zero-result search.",
          {
            code: "X_SEARCH_UNAVAILABLE",
          },
        );
      return {
        text: end.result,
        model,
        total_cost_usd: end.total_cost_usd,
        toolCalls: completed,
        failedCalls,
      };
    },
  };
}

export async function runGrokSearch({ model, effort, stateDir, prompt, signal, deadline }) {
  const base = await createAgentDirectory(path.join(stateDir, "workspace-agents"));
  try {
    const run = path.join(base, "work");
    await ensurePrivateDir(run);
    const launch = await grokSearchLaunch({ model, effort, run, prompt, signal });
    const invalid = new AbortController();
    const trace = searchTrace(() => invalid.abort());
    let result;
    try {
      result = await runCommand("grok", launch.args, {
        cwd: run,
        env: launch.env,
        signal: AbortSignal.any([signal, invalid.signal]),
        noCmd: true,
        allowFailure: true,
        killTree: true,
        timeoutMs: Math.max(1, deadline - Date.now()),
        onStdoutLine: trace.onLine,
      });
    } catch (e) {
      if (invalid.signal.aborted && !signal.aborted) trace.finish(1, "");
      throw e;
    }
    return { ...trace.finish(result.code, result.stderr), elapsedMs: result.elapsedMs };
  } finally {
    await removeAgentDirectory(base);
  }
}
