import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import pkg from "../../package.json" with { type: "json" };
import { childEnv, findExecutable, killProcessTree, resolveSpawn } from "../process.js";
import { current } from "./context.js";

const generate = "sound.generate_audio";
const lookup = "sound.get_audio_result";
const extend = "sound.extend_audio";
const listVoices = "sound.list_voices";
const getVoice = "sound.get_voice";
const createVoice = "sound.create_voice";
const capabilities = new Map([
  [generate, []],
  [lookup, []],
  [extend, ["voice_id", "caption", "seconds", "transcript"]],
  [listVoices, ["source"]],
  [getVoice, ["voice_id", "include_preview"]],
  [createVoice, ["description", "script_hint"]],
]);
const commonAudio = ["caption", "seconds", "sections", "seed", "retry_task_id"];
const speechAudio = [...commonAudio, "voice_id", "transcript", "transcript_mode"];
const plugin = "audiogen@openai-curated-remote";
const taskId = /^(?:ag|audiogen)_[a-f0-9]{32}$/;

function argumentsFor(tool, input) {
  // Check the JSON that will go on the wire, including any toJSON transforms.
  let args;
  try {
    args = JSON.parse(JSON.stringify(input));
  } catch {
    throw Error("Invalid Sound input");
  }
  const validId = (value) => typeof value === "string" && taskId.test(value);
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const keys = Object.keys(args);
    if (tool === lookup && keys.length === 1 && validId(args.task_id)) return args;
    const only = (fields) => keys.every((key) => fields.includes(key));
    const text = (v) => typeof v === "string" && !!v.trim();
    if (
      tool === listVoices &&
      only(["source", "limit", "after"]) &&
      [undefined, "personal", "voicecaster"].includes(args.source) &&
      (args.source !== "voicecaster" || keys.length === 1) &&
      (args.limit === undefined || (Number.isSafeInteger(args.limit) && args.limit > 0)) &&
      (args.after == null || text(args.after))
    )
      return args;
    if (
      tool === getVoice &&
      only(["voice_id", "include_preview"]) &&
      text(args.voice_id) &&
      (args.include_preview === undefined || typeof args.include_preview === "boolean")
    )
      return args;
    if (
      tool === createVoice &&
      only(["description", "script_hint"]) &&
      text(args.description) &&
      text(args.script_hint)
    )
      return args;
    if (
      text(args.caption?.description) &&
      typeof args.seconds === "number" &&
      (!Object.hasOwn(args, "retry_task_id") || validId(args.retry_task_id))
    ) {
      if (tool === generate && only(commonAudio)) return args;
      // The direct MCP RPC does not upload signed continuation files. Never
      // forward source_state, paths or encoded file contents to this method.
      if (
        tool === extend &&
        only(speechAudio) &&
        text(args.voice_id) &&
        Array.isArray(args.transcript) &&
        args.transcript.length > 0 &&
        [undefined, "transcript", "description"].includes(args.transcript_mode)
      )
        return args;
    }
  }
  throw Error("Invalid Sound operation");
}

function identityOf(login) {
  const account = login?.account;
  if (account?.type !== "chatgpt") throw Error("Sound requires a ChatGPT login");
  const user = login.userId || account.id || account.email?.trim().toLowerCase();
  const workspace = login.workspaceRouting?.chatgptAccountId || account.workspaceName || "";
  if (typeof user !== "string" || !user.trim() || typeof workspace !== "string")
    throw Error("Sound account identity unavailable");
  return createHash("sha256")
    .update(JSON.stringify(["hub-sound-v1", user, workspace]))
    .digest("hex");
}

async function verifyTools(rpc, required) {
  let cursor;
  for (let i = 0; i < 50; i++) {
    const page = await rpc("mcpServerStatus/list", {
      limit: 100,
      detail: "toolsAndAuthOnly",
      cursor,
    });
    const apps = page?.data?.find((row) => row?.name === "codex_apps");
    if (apps) {
      if (
        required.every((key) => {
          const tool = apps.tools?.[key];
          return (
            tool?.name === key &&
            tool._meta?.connector_id === "connector_openai_audiogen" &&
            capabilities.get(key).every((field) => Object.hasOwn(tool.inputSchema?.properties ?? {}, field))
          );
        })
      )
        return;
      break;
    }
    if (!page?.nextCursor || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  throw Error("Official Sound tools unavailable in Codex");
}

// No prompt, task ID or response goes on the command line or into diagnostics.
// Only one RPC can be in flight. A timeout or broken pipe ends this connection
// without replaying anything, even if a tool call's outcome is ambiguous.
export async function openSound({ cwd, signal, requiredTools = [generate, lookup] }) {
  if (
    !Array.isArray(requiredTools) ||
    !requiredTools.length ||
    !requiredTools.every((key) => capabilities.has(key))
  )
    throw Error("Invalid Sound capabilities");
  const required = [...new Set(requiredTools)];
  const account = current()?.account;
  if (account?.provider !== "codex" || !["profile", "system"].includes(account.mode))
    throw Error("Sound requires a Codex login profile");
  const cancelled = () => new DOMException("Sound request cancelled", "AbortError");
  if (signal?.aborted) throw cancelled();
  const group = process.platform !== "win32";
  let child;
  try {
    const env = childEnv();
    if (!findExecutable("codex", env)) throw Error();
    const launch = resolveSpawn("codex", ["app-server", "--listen", "stdio://"], env);
    child = spawn(launch.command, launch.args, {
      cwd,
      env,
      detached: group,
      windowsHide: true,
      windowsVerbatimArguments: launch.verbatim,
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    throw Error("Could not launch Codex for Sound");
  }

  let serial = 0,
    pending,
    closed = false,
    closeTimer,
    killTimer;
  const { promise: done, resolve: release } = Promise.withResolvers();
  const abort = () => stop(cancelled());
  const failed = () => stop(Error("Codex Sound connection closed"));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  function stop(error) {
    if (closed) return done;
    closed = true;
    signal?.removeEventListener("abort", abort);
    lines.close();
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      pending = undefined;
    }
    if (child.pid && child.exitCode === null && !child.signalCode) {
      closeTimer = setTimeout(release, 4000);
      // Codex normally exits on EOF. Give the app server time to shut down
      // cleanly before escalating to taskkill / process-group termination.
      killTimer = setTimeout(() => {
        if (child.exitCode === null && !child.signalCode) killProcessTree(child, group);
      }, 500);
      child.stdin.end();
    } else release();
    return done;
  }
  child.once("close", () => {
    failed();
    clearTimeout(closeTimer);
    clearTimeout(killTimer);
    release();
  });
  for (const stream of [child, child.stdin, child.stdout, lines]) stream.on("error", failed);
  signal?.addEventListener("abort", abort, { once: true });
  lines.on("line", (line) => {
    if (closed) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.method) {
      // Do not answer approval, login or other server-initiated requests.
      if (msg.id !== undefined) stop(Error("Sound requires interaction in Codex"));
      return;
    }
    if (!pending || msg?.id !== pending.id) return;
    if (msg.error || !Object.hasOwn(msg, "result")) return stop(Error("Codex Sound RPC failed"));
    clearTimeout(pending.timer);
    pending.resolve(msg.result);
    pending = undefined;
  });

  function rpc(method, params, timeout = 60000) {
    return new Promise((resolve, reject) => {
      if (closed || pending) return reject(Error("Sound connection unavailable"));
      const id = ++serial;
      const timer = setTimeout(() => stop(Error("Codex Sound request timed out")), timeout);
      pending = { id, timer, resolve, reject };
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      } catch {
        failed();
      }
    });
  }
  try {
    await rpc("initialize", {
      clientInfo: { name: "ai_account_hub", version: pkg.version },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"method":"initialized","params":{}}\n');
    const identity = identityOf(await rpc("account/read", { refreshToken: false }));
    const inventory = await rpc("plugin/installed", {});
    const installed = inventory?.marketplaces?.some((market) =>
      market.plugins?.some(
        (p) =>
          p.id === plugin &&
          p.installed === true &&
          p.enabled === true &&
          p.availability === "AVAILABLE" &&
          !p.disabledReason,
      ),
    );
    if (!installed) throw Error("Install and enable the official Sound plugin in Codex");
    const { thread } = await rpc("thread/start", {
      ephemeral: true,
      cwd,
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    if (typeof thread?.id !== "string" || !thread.id) throw Error("Sound thread unavailable");
    await verifyTools(rpc, required);
    return {
      identity,
      async call(tool, args) {
        if (!required.includes(tool)) throw Error("Invalid Sound operation");
        return rpc(
          "mcpServer/tool/call",
          {
            server: "codex_apps",
            tool,
            arguments: argumentsFor(tool, args),
            threadId: thread.id,
          },
          [generate, extend, createVoice].includes(tool) ? 16 * 60000 : 120000,
        );
      },
      close: failed,
    };
  } catch (error) {
    await failed();
    if (signal?.aborted) throw cancelled();
    if (error instanceof TypeError) throw Error("Invalid Codex Sound preflight response");
    throw error;
  }
}
