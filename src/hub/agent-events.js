import { stripVTControlCharacters } from "node:util";
import { workspaceTools } from "./workspace-tools.js";

const recognized = (name) => typeof name === "string" && /^[a-zA-Z][a-zA-Z0-9_.-]{0,120}$/.test(name);

// Grok's plain headless mode may exit zero with an empty answer when
// dontAsk blocks a tool. Only accept the CLI's complete stderr diagnostic.
const grokRequired =
  /^permission required: ([A-Za-z][A-Za-z0-9_.-]{0,120}) was not run, as a headless run cannot ask for approval\.?$/i;
const grokBuiltins = new Set(["Read", "Write", "Edit", "Bash", "Glob", "Grep"]);

export function grokScopedOutput(run) {
  const denied = [];
  for (const line of (run.stderr || "").split(/\r?\n/)) {
    const match = grokRequired.exec(stripVTControlCharacters(line).trim());
    if (!match) continue;
    const name = match[1].replace(/^(?:mcp__)?account[-_]hub__/, "");
    denied.push(workspaceTools.includes(name) || grokBuiltins.has(name) ? name : "other");
  }
  if (!denied.length) return run;
  // Diagnostics can also contain private arguments. Keep only known tool
  // names in the receipt and leave any partial assistant answer untouched.
  return {
    ...run,
    stderr: "",
    permissionDenials: { count: denied.length, tools: [...new Set(denied)] },
  };
}

// Scoped Muse can use its ordinary native tools. Only an explicit permission
// outcome identifies a denial. A missing file also gives tool.result "failure".
const museSession = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const museDenials = new Set(["permission_denied", "denied", "blocked", "rejected"]);

export function museScopedReceipt() {
  const denied = new Map();
  let session,
    answer,
    confirmedModel,
    invalid = false;
  return {
    onStdoutLine(line) {
      if (!line.trim() || invalid) return;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        invalid = true;
        return;
      }
      const id = e?.stream?.id;
      const type = e?.payload_type;
      if (
        (answer !== undefined && !(e.stream?.kind === "exec.usage" && type === "run.usage")) ||
        typeof type !== "string" ||
        typeof id !== "string" ||
        !museSession.test(id) ||
        (session && session !== id) ||
        (e.stream.kind !== "session" && !(e.stream.kind === "exec.usage" && type === "run.usage"))
      ) {
        invalid = true;
        return;
      }
      session = id;
      const p = e.payload;
      if (type === "run.model.configured") {
        if (confirmedModel || !recognized(p?.model_id)) invalid = true;
        else confirmedModel = p.model_id;
      } else if (type === "tool.result") {
        const facts = p?.correlation_facts;
        if (!museDenials.has(facts?.outcome)) return;
        const raw = facts.tool_name;
        const name = recognized(raw) ? raw.replace(/^mcp__account[-_]hub__/, "") : "other";
        denied.set(p.call_id ?? denied.size, name);
      } else if (type.startsWith("run.terminal.")) {
        if (type !== "run.terminal.completed" || p?.terminal !== "completed" || typeof p.text !== "string")
          invalid = true;
        else answer = p.text;
      }
    },
    parseOutput(run) {
      const complete = !invalid && !!confirmedModel && answer !== undefined;
      return {
        ...run,
        stdout: complete ? answer : "",
        stderr: "",
        confirmedModel,
        protocolError: !complete,
        ...(denied.size
          ? { permissionDenials: { count: denied.size, tools: [...new Set(denied.values())] } }
          : {}),
      };
    },
  };
}

// Keep tool identities from terminal CLI events. Never classify a normal
// assistant message or successful program output by its wording.
export function codexDenial(item) {
  if (item?.status !== "failed") return;
  const message = item.error?.message;
  if (
    !/permission denied|denied by|not allowed|rejected|requires approval/i.test(message) &&
    !(
      item.type === "command_execution" &&
      /\b(?:EACCES|EPERM|EROFS)\b|permission denied|operation not permitted|read-only file system/i.test(
        item.aggregated_output,
      )
    )
  )
    return;
  const name = item.tool || item.type;
  return recognized(name) ? name : "other";
}

export function agyDenial(step) {
  if (
    step?.state !== "ERROR" ||
    !/permission check failed|permission denied|not allowed/i.test(step.tool_info?.error?.message)
  )
    return;
  return recognized(step.tool_name) ? step.tool_name : "other";
}

export function codexReceipt() {
  const denied = new Map();
  let answer = "";
  return {
    onStdoutLine(line) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event?.type !== "item.completed") return;
      const item = event.item;
      if (item?.type === "agent_message" && typeof item.text === "string") answer = item.text;
      const name = codexDenial(item);
      if (name) denied.set(item.id ?? denied.size, name);
    },
    parseOutput(run) {
      return {
        ...run,
        stdout: answer,
        ...(denied.size
          ? { permissionDenials: { count: denied.size, tools: [...new Set(denied.values())] } }
          : {}),
      };
    },
  };
}

// Consume events as they arrive. Never retain raw tool inputs, tool outputs,
// denial payloads or account metadata in the CLI transcript.
export function claudeReceipt() {
  let receipt,
    malformed = false;
  return {
    onStdoutLine(line) {
      if (!line.trim()) return;
      let data;
      try {
        data = JSON.parse(line);
      } catch {
        malformed = true;
        return;
      }
      if (data?.type !== "result") return;
      if (receipt || !Array.isArray(data.permission_denials)) {
        malformed = true;
        return;
      }
      const names = data.permission_denials.map((d) => (recognized(d?.tool_name) ? d.tool_name : "other"));
      receipt = {
        stdout: typeof data.result === "string" ? data.result : "",
        protocolError: data.subtype !== "success" || data.is_error !== false,
        ...(names.length ? { permissionDenials: { count: names.length, tools: [...new Set(names)] } } : {}),
      };
    },
    parseOutput(result) {
      const safe = { ...result, stdout: "", ...receipt };
      if (result.timedOut || result.cancelled) return safe;
      if (malformed || !receipt) return { ...safe, protocolError: true };
      return safe;
    },
  };
}
