import path from "node:path";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { childEnv } from "../process.js";
import { isolateWorkspaceProfile } from "./workspace-profile.js";
import { effortArgs } from "../providers.js";
import { ensurePrivateDir, writePrivateFile } from "../runtime.js";
import { workspaceTools } from "./workspace-tools.js";

const tools = workspaceTools.map((name) => "account_hub__" + name);
const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// The daemon can expose hosted connectors through use_tool even with all
// local imports disabled. Restrict the resolved name before execution.
function guard(allowed) {
  const event = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (event.toolName === "GetDynamicTools" && event.toolInput?.namespace === "account_hub") return;
  if (allowed.includes(event.toolName) && event.toolInput?.tool_name === event.toolName) return;
  console.error("Hub workspace policy denied");
  process.exit(2);
}

export async function grokLaunch({ model, effort, server, run, session, persistent, prompt }) {
  if (session && (!persistent || !sessionId.test(session))) throw Error("Invalid Grok workspace session");
  const source = childEnv();
  const base = path.dirname(run);
  const home = path.join(base, ".grok");
  // A stale login overrides XAI_API_KEY in this CLI. Give key accounts
  // the empty private home and let login accounts refresh in place.
  const authRoot = source.XAI_API_KEY
    ? home
    : source.GROK_HOME || path.join(source.HOME || source.USERPROFILE || homedir(), ".grok");
  await ensurePrivateDir(home);
  const input = path.join(home, "prompt.md");
  const config = [
    "[compat.codex]",
    "hooks = false",
    "skills = false",
    "[features]",
    "shared_daemon = false",
    "[workflows]",
    "enabled = false",
    "[[hooks.PreToolUse]]",
    "[[hooks.PreToolUse.hooks]]",
    'type = "command"',
    "failClosed = true",
    "timeout = 30",
    "command = " + JSON.stringify(process.execPath),
    "args = " + JSON.stringify(["-e", "(" + guard.toString() + ")(" + JSON.stringify(tools) + ")"]),
    "[mcp_servers.account_hub]",
    "command = " + JSON.stringify(server.command),
    "args = " + JSON.stringify(server.args),
    "tool_timeout_sec = 1500",
  ].join("\n");
  const args = [
    "--no-memory",
    "--no-plan",
    "--no-subagents",
    "--disable-web-search",
    "--permission-mode",
    "dontAsk",
    ...tools.flatMap((name) => ["--allow", "MCPTool(" + name + ")"]),
    "--deny",
    "MCPTool(user-*)",
    "--tools",
    "GetMcpTools,CallMcpTool",
    "--disallowed-tools",
    "FetchMcpResource,ListMcpResources",
    "--rules",
    "Use only account_hub. For discovery use search_tool with the exact query account_hub__<tool>, e.g. account_hub__workspace_read. Do not request the global catalog.",
    "--output-format",
    "streaming-messages-json",
    ...(model ? ["--model", model] : []),
    ...effortArgs("grok", effort),
    ...(session ? ["--resume", session] : []),
    "--prompt-file",
    input,
  ];
  const env = {
    HOME: base,
    USERPROFILE: base,
    GROK_HOME: home,
    GROK_AUTH_PATH: path.join(authRoot, "auth.json"),
    XDG_CONFIG_HOME: path.join(base, ".config"),
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    XDG_STATE_HOME: path.join(base, "state"),
    ...(process.platform === "win32" && {
      APPDATA: path.join(base, "roaming"),
      LOCALAPPDATA: path.join(base, "local"),
      HOMEDRIVE: path.parse(base).root.slice(0, 2),
      HOMEPATH: base.slice(2),
    }),
    GROK_MANAGED_MCPS_ENABLED: "false",
    GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: "false",
    GROK_CLAUDE_MCPS_ENABLED: "false",
    GROK_CURSOR_MCPS_ENABLED: "false",
    GROK_CLAUDE_HOOKS_ENABLED: "false",
    GROK_CURSOR_HOOKS_ENABLED: "false",
    GROK_CLAUDE_SKILLS_ENABLED: "false",
    GROK_CURSOR_SKILLS_ENABLED: "false",
  };
  await isolateWorkspaceProfile(run, base);
  await writePrivateFile(path.join(home, "config.toml"), config);
  await writePrivateFile(input, prompt);
  return {
    args,
    env,
    cleanup: () => rm(input, { force: true }),
  };
}

function deniedResult(content) {
  // Native errors can be serialized JSON or structured Messages API blocks.
  const texts = Array.isArray(content) ? content.map((item) => item?.text ?? item?.content?.text) : [content];
  return texts.some(
    (text) =>
      typeof text === "string" &&
      /permission denied|denied by permission policy|execution blocked|permission required|Hub workspace policy denied|fail-closed hook/i.test(
        text,
      ),
  );
}

// One Grok catalog search can probe multiple namespaces. Its blocked
// branches emit separate SearchTool results, even before tool_use. Match
// only our own guard's diagnostic. A fully blocked catalog probe can lack
// a tool_use altogether. Require successful scoped discovery and an actual
// Hub tool result before accepting a retry under a new ID.
function blockedSearchBranch(block) {
  if (block.is_error !== true || typeof block.content !== "string") return false;
  try {
    const item = JSON.parse(block.content);
    return item?.type === "SearchTool" && item.content === "Hub workspace policy denied";
  } catch {
    return false;
  }
}

export function grokEvent(e, state = {}) {
  if (e.type === "system" && e.subtype === "init") {
    if (
      state.id ||
      typeof e.session_id !== "string" ||
      !sessionId.test(e.session_id) ||
      e.permissionMode !== "dontAsk" ||
      !Array.isArray(e.tools) ||
      e.tools.length !== 2 ||
      !e.tools.includes("search_tool") ||
      !e.tools.includes("use_tool") ||
      !Array.isArray(e.mcp_servers) ||
      e.mcp_servers.length !== 1 ||
      e.mcp_servers[0]?.name !== "account_hub" ||
      !["pending", "connected"].includes(e.mcp_servers[0]?.status)
    )
      return { invalid: true };
    state.id = e.session_id;
    state.pending = new Map();
    state.blockedSearches = new Set();
    state.successfulSearches = new Set();
    state.seen = new Set();
    state.failed = new Set();
    return { confirmedModel: e.model };
  }
  if (!state.id || state.ended || e.session_id !== state.id) return { invalid: true };
  if (e.type === "assistant" || e.type === "user") {
    const denied = [];
    for (const block of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (block?.type === "tool_use" && e.type === "assistant") {
        if (!block.id || typeof block.id !== "string" || state.seen.has(block.id)) return { invalid: true };
        state.seen.add(block.id);
        const name = block.name === "use_tool" ? block.input?.tool_name : undefined;
        const discovery =
          block.name === "search_tool" &&
          (block.input?.namespace === undefined || block.input.namespace === "account_hub");
        state.pending.set(
          block.id,
          tools.includes(name) ? name.slice("account_hub__".length) : discovery ? "search_tool" : "other",
        );
      }
      if (block?.type === "tool_result" && e.type === "user") {
        const id = block.tool_use_id;
        if (!id || typeof id !== "string") return { invalid: true };
        const name = state.pending.get(id);
        if ((!name || name === "search_tool") && blockedSearchBranch(block)) {
          state.blockedSearches.add(id);
          continue;
        }
        state.pending.delete(id);
        if (!name || typeof block.is_error !== "boolean") return { invalid: true };
        if (name === "other" && !block.is_error) return { invalid: true, denied: ["other"] };
        // Discovery is an internal CLI lookup. A blocked global lookup can
        // recover via a scoped lookup. Never clear an actual tool denial.
        if (name === "search_tool" && !block.is_error) state.successfulSearches.add(id);
        if (workspaceTools.includes(name) && !block.is_error) state.usedHub = true;
        if (!block.is_error && name !== "other") {
          state.discoveryDenied = false;
          state.failed.delete("search_tool");
        }
        if (name === "other" || (block.is_error && deniedResult(block.content))) {
          if (name === "search_tool") state.discoveryDenied = true;
          else denied.push(name);
        } else if (block.is_error) state.failed.add(name);
        else state.failed.delete(name);
      }
    }
    return { denied };
  }
  if (e.type === "result") {
    state.ended = true;
    const recovered = state.usedHub && state.successfulSearches.size > 0;
    const unmatched = [...state.blockedSearches].some(
      (id) => !state.successfulSearches.has(id) && (state.seen.has(id) || !recovered),
    );
    return {
      complete:
        !state.pending.size &&
        !unmatched &&
        e.subtype === "success" &&
        e.is_error === false &&
        e.stop_reason === "end_turn",
      // A failed tool can still have a valid native session for follow-ups.
      ...(state.failed.size ? { failedTools: [...state.failed] } : {}),
      answer: typeof e.result === "string" ? e.result : "",
      session: state.id,
      ...(state.discoveryDenied || unmatched ? { denied: ["search_tool"] } : {}),
    };
  }
  return {};
}
