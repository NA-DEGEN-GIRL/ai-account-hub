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

export function hasCompletedWork(calls) {
  const submitted = new Map();
  for (const { tool, status, nonce } of calls) {
    const complete = ["completed", "succeeded", "success"].includes(status);
    if (outputs.has(tool)) {
      if (complete) return true;
      if (nonce && tool !== "workspace_write") {
        const kind = tool.endsWith("_understand") ? "analysis" : tool.split("_")[0];
        submitted.set(nonce, kind + "_status");
      }
    } else if (complete && nonce && submitted.get(nonce) === tool) return true;
  }
  return false;
}
