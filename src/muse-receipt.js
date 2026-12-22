import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { runCommand } from "./process.js";
import { readJson, writeJson } from "./runtime.js";

const nativeNames = new Set(["video_generation", "muse.video_generation"]);
const missing = (reason) => ({ verified: false, source: null, prompt: null, imageOrder: null, reason });

// Muse Code 1.5 export schema v1. Never parse arbitrary text, nested
// transcripts, model messages or instructions as evidence of execution.
export function museSubmission(doc, sessionId) {
  if (
    !sessionId ||
    doc?.export_schema_version !== 1 ||
    doc.redaction !== "raw" ||
    !doc.sessions?.some((s) => s.session_id === sessionId && !s.is_copied_context) ||
    !Array.isArray(doc.events)
  )
    return missing("No matching raw Muse Code session export");
  const malformed = [],
    calls = [],
    started = new Map(),
    completed = new Set(),
    results = new Set();
  for (const event of doc.events) {
    if (event.kind !== "record" || event.derived?.session_id !== sessionId) continue;
    const { payload_type: type, payload: p } = event.envelope || {};
    if (!p?.run_id) continue;
    const key = (id) => p.run_id + "/" + id;
    const e = p.event,
      r = p.record;
    if (
      type === "runtime.session" &&
      e?.kind === "assistant_tool_calls_committed" &&
      Array.isArray(e.tool_calls)
    ) {
      for (const c of e.tool_calls) {
        if (!nativeNames.has(c.name) || !c.call_id) continue;
        let a;
        try {
          a = JSON.parse(c.args);
        } catch {
          malformed.push(key(c.call_id));
          continue;
        }
        if (["status", "download"].includes(a?.operation)) continue;
        if (a?.operation !== "generate" || typeof a.prompt !== "string" || !a.prompt.trim()) {
          malformed.push(key(c.call_id));
          continue;
        }
        const images = a.reference_image_paths ?? a.reference_images ?? [];
        if (!Array.isArray(images) || !images.every((s) => typeof s === "string")) {
          malformed.push(key(c.call_id));
          continue;
        }
        calls.push({ key: key(c.call_id), name: c.name, callId: c.call_id, args: a, images });
      }
    } else if (type === "runtime.session" && e?.kind === "tool_result_batch_committed") {
      for (const result of e.results || []) if (result.tool_call_id) results.add(key(result.tool_call_id));
    } else if (
      type === "tool_batch.effect.started" &&
      r?.kind === "started" &&
      r.call_id &&
      r.effect_id &&
      nativeNames.has(r.tool_name)
    ) {
      started.set(key(r.call_id), { effect: key(r.effect_id), name: r.tool_name });
    } else if (
      type === "tool_batch.effect.terminal" &&
      r?.kind === "terminal" &&
      r.effect_id &&
      r.outcome?.kind === "completed"
    ) {
      completed.add(key(r.effect_id));
    }
  }
  if (malformed.some((id) => started.has(id)))
    return missing("Malformed executed video generation arguments");
  const executed = calls.filter((c) => started.get(c.key)?.name === c.name);
  if (executed.length !== 1)
    return missing(
      executed.length
        ? "Multiple generation calls, final submission is ambiguous"
        : "No executed video_generation call in session",
    );
  const c = executed[0];
  if (!completed.has(started.get(c.key).effect) || !results.has(c.key))
    return missing("Video tool execution incomplete");
  const proof = {
    verified: true,
    source: "muse.export.tool_call",
    tool: c.name,
    callId: c.callId,
    prompt: c.args.prompt,
    imageOrder: c.images,
    ...(typeof c.args.previous_video_path === "string"
      ? { previousVideoPath: c.args.previous_video_path }
      : {}),
    ...(typeof c.args.previous_video_id === "string" ? { previousVideoId: c.args.previous_video_id } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(proof)) > 48000)
    return missing("Video tool arguments exceed receipt limit");
  return proof;
}

export async function captureMuseSubmission(job, run = runCommand) {
  const { record, filename } = job;
  // Outside the model workspace. Keep only the verified arguments. Never use
  // --last, which can refer to an unrelated concurrent session.
  const output = path.join(path.dirname(filename), randomUUID() + ".export.tmp");
  try {
    await run("muse", ["export", "--session", record.sessionId, "--out", output], {
      cwd: record.cwd,
      timeoutMs: 30000,
      killTree: true,
      onStdoutLine: () => {},
    });
    const doc = await readJson(output, 64 * 1024 * 1024);
    const proof = museSubmission(doc, record.sessionId);
    if (proof.verified && job.expected) {
      const expected = job.expected;
      const local = (file, name) =>
        typeof file === "string" &&
        path.relative(path.resolve(record.cwd, file), path.resolve(record.cwd, name)) === "";
      proof.matchesRequest =
        proof.imageOrder.length === job.filenames.length &&
        proof.imageOrder.every((file, i) => local(file, job.filenames[i])) &&
        (expected.previousPath ? local(proof.previousVideoPath, "previous.mp4") : !proof.previousVideoPath) &&
        proof.previousVideoId === expected.previousId;
      if (!proof.matchesRequest)
        proof.warning =
          "Tool input order or continuation differs from the requested files. Inspect this clip before another submission.";
    }
    record.submission = proof;
  } catch {
    record.submission = missing("Muse Code export unavailable or invalid");
  } finally {
    await fs.unlink(output).catch(() => {});
  }
  try {
    await writeJson(filename + ".receipt", { sessionId: record.sessionId, submission: record.submission });
  } catch {
    /* finishVideo will also save the proof in the job record */
  }
}
