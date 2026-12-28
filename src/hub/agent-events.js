const recognized = (name) => typeof name === "string" && /^[a-zA-Z][a-zA-Z0-9_.-]{0,120}$/.test(name);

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
