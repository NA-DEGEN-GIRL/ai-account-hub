import { spawn } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import path from "node:path";
import { childEnv, killProcessTree, resolveSpawn, trackChild } from "../process.js";
import { IS_WINDOWS, LlmRouterError, throwIfAborted } from "../runtime.js";
import { effortArgs, providerConfig } from "../providers.js";
import { privateDir } from "./store.js";
import { current } from "./context.js";
import { codexProtocol } from "./chat-codex.js";

// Keep credentials in the selected CLI profile. Never launch in the source tree,
// use shell quoting, or relax this policy for a large prompt or a failed CLI.
const deny = [
  "command",
  "unsandboxed",
  "mcp",
  "read_file",
  "write_file",
  "read_url",
  "execute_url",
  "download_url",
];
const agySettings = JSON.stringify({
  modelProvider: "",
  permissions: { deny: deny.map((action) => action + "(*)") },
});

export function chatArgs(provider, model, effort) {
  if (provider === "codex") return ["app-server", "--listen", "stdio://"];
  if (!["antigravity", "claude"].includes(provider)) throw Error("Unsupported chat provider");
  return [
    ...(provider === "claude"
      ? [
          "-p",
          "--verbose",
          "--no-session-persistence",
          "--safe-mode",
          "--strict-mcp-config",
          "--tools",
          "",
          "--disallowedTools",
          "mcp__*",
          "--permission-mode",
          "dontAsk",
        ]
      : ["--no-server", "--settings", agySettings, "--print-timeout", "0s"]),
    ...(model ? ["--model", model] : []),
    ...effortArgs(provider, effort),
    "--disable-slash-commands",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ];
}

const failure = (message, code = "CHAT_PROTOCOL_ERROR") =>
  new LlmRouterError(message, { code, retryable: false, sessionClosed: true });

// One NDJSON stream per conversation. A broken protocol or a cancelled turn
// permanently retires the child. No later turn can consume a stale answer.
export function openChatStream(hub, policy, onClose) {
  const { provider, model, effort } = policy;
  const agy = provider === "antigravity";
  const env = childEnv();
  const args = chatArgs(provider, model, effort);
  const keyed = provider === "codex" && current()?.account?.mode === "key";
  if (keyed) {
    if (!env.CODEX_API_KEY) throw failure("Missing Codex key", "CHAT_AUTH_FAILED");
    // The app-server does not use the exec API-key environment variable.
    // Require in-memory storage, then authenticate over its private stdin.
    args.push("-c", "cli_auth_credentials_store=ephemeral");
    delete env.CODEX_API_KEY;
  }
  const launch = resolveSpawn(providerConfig(provider).executable, args, env);
  if (launch.via === "cmd") throw Error("Restricted chat requires a native CLI executable or an npm shim");
  const cwd = mkdtempSync(path.join(privateDir(path.join(hub.state, "chat-workdirs")), "run-"));
  const removeEmpty = () => {
    try {
      rmdirSync(cwd);
    } catch {}
  };
  let child;
  try {
    child = spawn(launch.command, launch.args, {
      env,
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: !IS_WINDOWS,
    });
  } catch {
    removeEmpty();
    throw failure("Could not start the restricted CLI", "CHAT_START_FAILED");
  }
  trackChild(child, !IS_WINDOWS);
  let closed = false,
    pending,
    streamId,
    confirmedModel,
    initialized = false;
  const stop = (error, force = true) => {
    if (closed) return;
    closed = true;
    onClose();
    pending?.reject(error ?? failure("Conversation closed", "SESSION_LOST"));
    if (force && child.exitCode === null && child.signalCode === null) killProcessTree(child, !IS_WINDOWS);
    else child.stdin.end();
  };
  child.on("error", () =>
    stop(failure("Cannot start the restricted CLI. Check its installation.", "CHAT_START_FAILED")),
  );
  child.stdin.on("error", () => stop(failure("CLI stopped reading input")));
  child.stderr.on("error", () => {});
  child.stderr.resume(); // Never return or log CLI diagnostics containing auth data.
  child.on("close", () => {
    stop(failure("CLI exited. Check login and restricted chat support.", "SESSION_LOST"), false);
    removeEmpty();
  });

  const send = (event) => child.stdin.write(JSON.stringify(event) + "\n");
  const codex =
    provider === "codex" && codexProtocol(policy, cwd, send, keyed ? current().env.CODEX_API_KEY : undefined);
  function onEvent(event) {
    if (codex) return codex.receive(event, pending);
    const type = agy ? event.event : event.type;
    if (!pending) {
      if (type === "result") throw failure("Unexpected extra result");
      if (
        (agy && event.step_update?.tool_name) ||
        (!agy && type === "assistant" && event.message?.content?.some((x) => x.type === "tool_use"))
      )
        throw failure("Unexpected tool activity outside a turn", "CHAT_POLICY_MISMATCH");
      return;
    }
    if (agy ? type === "init" : type === "system" && event.subtype === "init") {
      if (!agy && (!Array.isArray(event.tools) || event.tools.length !== 0))
        throw failure("Claude did not disable its tools", "CHAT_POLICY_MISMATCH");
      const modelName = agy ? event.init?.model : event.model;
      if (typeof modelName === "string" && modelName.length < 160) {
        if (confirmedModel && confirmedModel !== modelName) throw failure("CLI model changed");
        confirmedModel = modelName;
      }
      initialized = true;
    }
    if (!agy && type === "assistant" && event.message?.content?.some((item) => item.type === "tool_use"))
      throw failure("Unexpected tool call from Claude", "CHAT_POLICY_MISMATCH");
    if (agy && type === "step_update" && event.step_update?.tool_name) {
      const step = event.step_update;
      // Denied calls can be followed by a normal answer. Count only the
      // terminal event. Do not expose tool arguments, errors or command text.
      if (!Number.isSafeInteger(step.step_index)) throw failure("Unidentified agy tool event");
      const err = step.tool_info?.error;
      if (
        step.state === "ERROR" &&
        err?.type === "TOOL_ERROR" &&
        /^permission check failed/i.test(err.message)
      ) {
        pending.tools.delete(step.step_index);
        pending.denied.add(step.step_index);
      } else if (step.state === "ERROR" || step.state === "DONE") {
        throw failure("Unexpected tool activity from agy", "CHAT_POLICY_MISMATCH");
      } else pending.tools.add(step.step_index);
    }
    if (type !== "result") return;
    const result = agy ? event.result : event;
    const answer = agy ? result?.response : result.result;
    const id = agy ? result?.conversation_id : result.session_id;
    if (
      (agy ? result?.status !== "SUCCESS" : result.is_error !== false) ||
      typeof answer !== "string" ||
      !answer.trim()
    )
      throw failure(
        "Restricted CLI returned no complete answer. Inspect the request before retrying.",
        "CHAT_INCOMPLETE",
      );
    if (!initialized || !id || (streamId && id !== streamId) || pending.tools.size)
      throw failure("Unverified conversation or tool activity", "CHAT_POLICY_MISMATCH");
    streamId = id;
    pending.resolve({
      answer,
      confirmedModel,
      deniedToolCalls: pending.denied.size,
      policy: agy ? "permission_deny" : "tools_disabled",
    });
  }

  let buffered = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("error", () => stop(failure("CLI output stream failed")));
  child.stdout.on("data", (chunk) => {
    if (closed) return;
    try {
      const lines = (buffered + chunk).split("\n");
      buffered = lines.pop();
      if (buffered.length > 16 * 1024 * 1024) throw failure("Oversized CLI event");
      for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
    } catch (error) {
      stop(error instanceof LlmRouterError ? error : failure("Invalid CLI event"));
    }
  });

  return {
    close() {
      if (closed) return;
      stop(undefined, Boolean(pending));
      // Let idle providers shut down cleanly before escalating.
      if (child.exitCode === null && child.signalCode === null) {
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) killProcessTree(child, !IS_WINDOWS);
        }, 3000).unref();
        child.once("close", () => clearTimeout(timer));
      }
    },
    ask(text, signal) {
      throwIfAborted(signal);
      if (closed || pending) throw failure("Conversation unavailable", "SESSION_LOST");
      return new Promise((resolve, reject) => {
        function settle(fn, value) {
          signal.removeEventListener("abort", cancel);
          pending = undefined;
          fn(value);
        }
        const cancel = () => {
          const timedOut = signal.reason?.name === "TimeoutError";
          stop(
            new LlmRouterError(timedOut ? "Chat timed out" : "Chat cancelled", {
              timedOut,
              cancelled: !timedOut,
              retryable: false,
              sessionClosed: true,
            }),
          );
        };
        pending = {
          resolve: (value) => settle(resolve, value),
          reject: (error) => settle(reject, error),
          denied: new Set(),
          tools: new Set(),
        };
        signal.addEventListener("abort", cancel, { once: true });
        if (codex) {
          codex.ask(text);
          return;
        }
        const event = agy
          ? { event: "user", message: { content: text } }
          : { type: "user", message: { role: "user", content: text } };
        send(event);
      });
    },
  };
}
