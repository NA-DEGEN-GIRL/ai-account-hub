// Count completed calls separately from individual failed attempts. Never
// infer the success of one operation from another call to the same tool.
export function summarizeCalls(calls) {
  const counts = new Map();
  for (const { tool, status } of calls) {
    const bucket = ["completed", "succeeded", "success"].includes(status)
      ? "completed"
      : ["failed", "denied"].includes(status)
        ? status
        : "unconfirmed";
    const row = counts.get(tool) ?? {};
    row[bucket] = (row[bucket] ?? 0) + 1;
    counts.set(tool, row);
  }
  return Object.fromEntries(counts);
}

const outputs = new Set([
  "workspace_write",
  "image_generate",
  "image_edit",
  "video_generate",
  "video_understand",
  "audio_understand",
  "sound_generate",
  "sound_extend",
]);

function statusTool(tool) {
  if (tool.endsWith("_status")) return tool;
  return (tool.endsWith("_understand") ? "analysis" : tool.split("_")[0]) + "_status";
}

// A confirmed job or a retry of a particular write can resolve that operation.
// Only rerunning the same command can clear its failure. Never match anonymous writes,
// media submissions or unfinished calls just because they use the same tool.
export function unresolvedTools(calls) {
  const unresolved = new Set();
  const last = new Map();
  for (const call of calls) {
    const { tool, status, nonce, targetId } = call;
    if (status === "started" || status === "denied") {
      unresolved.add(tool);
      continue;
    }
    const key = nonce
      ? statusTool(tool) + ":" + nonce
      : outputs.has(tool) || tool === "workspace_run"
        ? targetId || Symbol()
        : tool;
    last.set(key, call);
  }
  for (const { tool, status } of last.values())
    if (!["completed", "succeeded", "success"].includes(status)) unresolved.add(tool);
  return unresolved;
}

export function hasCompletedWork(calls) {
  const submitted = new Map();
  for (const { tool, status, nonce } of calls) {
    const complete = ["completed", "succeeded", "success"].includes(status);
    if (outputs.has(tool)) {
      if (complete) return true;
      if (nonce && tool !== "workspace_write") submitted.set(nonce, statusTool(tool));
    } else if (complete && nonce && submitted.get(nonce) === tool) return true;
  }
  return false;
}
