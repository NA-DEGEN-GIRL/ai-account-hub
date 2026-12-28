import { sparseCoverage } from "./analysis-instructions.js";
import path from "node:path";
import { MediaError } from "./jobs.js";

const metadataTool = "video_understanding.get_metadata";
const readTool = "video_understanding.video_view";
const positive = (n) => Number.isFinite(n) && n > 0;
const time = (n) => Number.isFinite(n) && n >= 0;

// Read only the native header. Text after it can be a frame or audio caption.
function readHeader(blocks) {
  const text = blocks.find((block) => block?.type === "text")?.text;
  if (typeof text !== "string" || !text.trimStart().startsWith("{")) return;
  try {
    return JSON.parse(text);
  } catch {}
}

function decodePage(result) {
  if (!result || result.isError || result.is_error || result.error) return;
  let blocks = Array.isArray(result.content) ? result.content : [];
  let header = readHeader(blocks);
  let inner;
  // Codex exec may serialize a whole MCP result as a single text block,
  // even between two ordinary pages. Unwrap exactly one successful result.
  if (header?.content !== undefined) {
    if (
      blocks.length !== 1 ||
      !Array.isArray(header.content) ||
      (header.isError !== false &&
        header.is_error !== false &&
        !Object.hasOwn(header, "structuredContent") &&
        !Object.hasOwn(header, "structured_content")) ||
      header.isError ||
      header.is_error ||
      header.error
    )
      return;
    inner = header.structured_content ?? header.structuredContent;
    blocks = header.content;
    header = readHeader(blocks);
    if (header?.content !== undefined) return;
  }

  const outer = result.structured_content ?? result.structuredContent;
  const meta = Object.fromEntries(
    [header, inner, outer].flatMap((part) =>
      part && typeof part === "object" ? Object.entries(part).filter(([, value]) => value != null) : [],
    ),
  );
  // A null placeholder must not erase a cursor. Never choose between
  // contradictory references or cursor values in the same native result.
  for (const key of ["source_ref", "next_cursor"]) {
    const values = [header, inner, outer].map((part) => part?.[key]).filter((value) => value != null);
    if (values.some((value) => value !== values[0])) return { mismatch: true };
    if (values.length) meta[key] = values[0];
  }
  return { blocks, meta };
}

function canonical(file) {
  return process.platform === "win32"
    ? path.toNamespacedPath(path.resolve(file)).toLowerCase()
    : path.resolve(file);
}

function pageKey(args, cursor) {
  const { source_ref, start, end, fps, modalities, resolution } = args;
  const size =
    typeof resolution === "object" && resolution ? [resolution.width, resolution.height] : resolution;
  return JSON.stringify([cursor, source_ref, start ?? 0, end, fps, modalities, size]);
}

function noteMetadata(slot, meta, direct) {
  if (positive(meta.duration_seconds) && (direct || slot.durationSeconds == null))
    slot.durationSeconds = meta.duration_seconds;
  for (const key of ["width", "height"]) {
    if (Number.isSafeInteger(meta[key]) && meta[key] > 0 && (direct || slot[key] == null))
      slot[key] = meta[key];
  }
  if (positive(meta.source_fps) && (direct || slot.sourceFps == null)) slot.sourceFps = meta.source_fps;
  if (typeof meta.has_audio === "boolean" && (direct || slot.hasAudio == null))
    slot.hasAudio = meta.has_audio;
  if (direct && positive(meta.duration_seconds)) slot.verifiedMetadata = true;
}

function audioRange(block, caption, meta, args) {
  const label =
    /^Audio (?:from|at) (\d+(?:\.\d+)?)(?: seconds?)?(?: to (\d+(?:\.\d+)?))?\b/i.exec(caption) ??
    /^Audio \[(\d+(?:\.\d+)?)s,\s*(\d+(?:\.\d+)?)s\]/i.exec(caption);
  const start =
    block.start_seconds ?? meta.audio?.start_seconds ?? meta.audio_start_seconds ?? Number(label?.[1]);
  const end = block.end_seconds ?? meta.audio?.end_seconds ?? meta.audio_end_seconds ?? Number(label?.[2]);
  if (time(start)) return { start, end, observed: true };
  // A returned audio block with no time label can only establish evidence
  // inside an interval if its entire requested window falls inside it.
  return { start: args.start ?? 0, end: args.end, observed: false };
}

function inWindow(range, options) {
  const { startSeconds, endSeconds } = options;
  if (range.observed)
    return (
      range.start < endSeconds &&
      (time(range.end) ? range.end > startSeconds && range.end > range.start : range.start >= startSeconds)
    );
  return (
    time(range.start) &&
    time(range.end) &&
    range.start >= startSeconds &&
    range.end > range.start &&
    range.end <= endSeconds
  );
}

// A media page proves an audio block was returned. The bounds below describe
// the request that produced it, never playback coverage or a sound onset.
function audioEvidence(slot, options) {
  if (slot.hasAudio === false) return { audioObserved: false };
  const ranges = new Map();
  for (const sample of slot.audio) {
    const { startSeconds, endSeconds } = sample.request;
    if (!time(startSeconds) || (endSeconds != null && (!time(endSeconds) || endSeconds <= startSeconds)))
      continue;
    if (
      options.mode === "interval" &&
      (startSeconds >= options.endSeconds ||
        (endSeconds != null && endSeconds <= options.startSeconds) ||
        !inWindow(sample, options))
    )
      continue;
    // Multiple blocks and cursor pages can belong to one requested window.
    ranges.set(JSON.stringify(sample.request), sample.request);
    if (ranges.size > 40) break;
  }
  if (!ranges.size) return { audioObserved: false };
  return {
    audioObserved: true,
    requestedAudioRanges: [...ranges.values()].slice(0, 40),
    ...(ranges.size > 40 ? { requestedAudioRangesTruncated: true } : {}),
  };
}

function hasMedia(block) {
  return (
    (block?.type === "image" || block?.type === "audio") &&
    typeof block.data === "string" &&
    block.data.length > 0
  );
}

function recordMedia(slot, blocks, meta, args) {
  let media = false,
    caption = "";
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") {
      caption = block.text.trim();
      continue;
    }
    if (hasMedia(block)) {
      if (block.type === "image") {
        slot.frames++;
        media = true;
        const ts = /^Frame at (\d+(?:\.\d+)?) seconds?\b/i.exec(caption);
        const timestamp = block.timestamp_seconds ?? Number(ts?.[1]);
        if (time(timestamp)) slot.timestamps.add(timestamp);
      } else if (block.type === "audio") {
        slot.audio.push({
          ...audioRange(block, caption, meta, args),
          request: {
            startSeconds: args.start ?? 0,
            endSeconds: args.end ?? null,
          },
        });
        media = true;
      }
    }
    caption = "";
  }
  if (media) slot.pages++;
  else slot.unverifiedReads++;
}

function report(slot, i, options) {
  const metadata = options.mode === "metadata";
  if (metadata && !slot.verifiedMetadata)
    throw new MediaError("No verified get_metadata result for clip " + (i + 1));
  if (metadata && (slot.pages || slot.unverifiedReads))
    throw new MediaError("Codex attempted a video_view read during metadata inspection.");
  if (!metadata && !slot.frames)
    throw new MediaError(
      "No verified video_view frames for clip " + (i + 1) + ". Check the Codex Video Understanding plugin.",
    );
  const interval = options.mode === "interval";
  const hits = [...slot.timestamps]
    .filter((ts) => !interval || (ts >= options.startSeconds && ts < options.endSeconds))
    .sort((a, b) => a - b);
  if (interval && !hits.length) throw new MediaError("No confirmed frames in the requested time interval");
  const first = hits[0] ?? null,
    last = hits.at(-1) ?? null;
  const span = interval ? options.endSeconds - options.startSeconds : slot.durationSeconds;
  const warnings = [];
  if (!metadata && span == null) warnings.push("Duration unknown. Full clip coverage could not be verified.");
  if (!metadata && sparseCoverage(hits, interval ? options.startSeconds : 0, span))
    warnings.push("Sparse sampling. Observations do not cover the full requested duration.");
  if (slot.pending.size)
    warnings.push("Additional video_view pages were available. Coverage may be incomplete.");
  if (slot.unverifiedReads) warnings.push("Coverage is unknown for some video_view calls.");
  return {
    clip: i + 1,
    durationSeconds: slot.durationSeconds,
    width: slot.width,
    height: slot.height,
    sourceFps: slot.sourceFps,
    hasAudio: slot.hasAudio,
    frames: slot.frames,
    pages: slot.pages,
    ...audioEvidence(slot, options),
    firstObserved: first,
    lastObserved: last,
    timestamps: hits.slice(0, 40),
    ...(hits.length > 40 ? { timestampsTruncated: true } : {}),
    unverifiedReads: slot.unverifiedReads,
    ...(warnings.length ? { warning: warnings.join(" ") } : {}),
  };
}

// Bind metadata, paging cursors, frames and timestamps to the selected file.
// Ignore agent prose even when it contains a transcript-shaped JSON string.
export function videoEvidence(files) {
  const slots = files.map((file) => ({
    file: canonical(file),
    frames: 0,
    pages: 0,
    unverifiedReads: 0,
    durationSeconds: null,
    width: null,
    height: null,
    sourceFps: null,
    hasAudio: null,
    verifiedMetadata: false,
    timestamps: new Set(),
    pending: new Map(),
    audio: [],
  }));
  const refs = new Map();
  let invalid = false;
  function observe(item, event) {
    if (!item || event !== "item.completed") return;
    if (
      ["web_search", "command_execution", "image_generation", "file_change", "collab_tool_call"].includes(
        item.type,
      )
    ) {
      invalid = true;
      return;
    }
    if (item.type !== "mcp_tool_call") return;
    if (item.server !== "codex_apps" || ![readTool, metadataTool].includes(item.tool)) {
      invalid = true;
      return;
    }
    const args = item.arguments || {};
    const byPath =
      typeof args.path === "string" &&
      path.isAbsolute(args.path) &&
      slots.find((s) => s.file === canonical(args.path));
    const byRef = refs.get(args.source_ref);
    const slot = byPath || byRef;
    // A failed call to a different file must not disappear from the audit.
    // Only consume a page cursor after the corresponding tool has succeeded.
    if (
      !slot ||
      (args.path != null && !byPath) ||
      (args.source_ref != null && byRef !== slot) ||
      (item.tool === metadataTool && !byPath)
    ) {
      invalid = true;
      return;
    }
    const page = item.status === "completed" && !item.error && decodePage(item.result);
    if (!page) {
      if (item.tool === readTool && item.status !== "in_progress") slot.unverifiedReads++;
      return;
    }
    if (page.mismatch) {
      invalid = true;
      return;
    }
    if (args.cursor != null) {
      let key = pageKey(args, args.cursor);
      if (!slot.pending.has(key)) {
        // A read by path can issue the exact source_ref used on the continuation.
        key = pageKey({ ...args, source_ref: undefined }, args.cursor);
        if (!args.source_ref || slot.pending.get(key) !== args.source_ref) {
          invalid = true;
          return;
        }
      }
      if (!page.meta.next_cursor && !page.blocks.some(hasMedia)) {
        // A cut-off copy is not a receipt. Keep the cursor for a genuine retry.
        slot.unverifiedReads++;
        return;
      }
      slot.pending.delete(key);
    }
    const { blocks, meta } = page;
    if (typeof meta.source_ref === "string" && meta.source_ref) {
      if (refs.has(meta.source_ref) && refs.get(meta.source_ref) !== slot) {
        invalid = true;
        return;
      }
      refs.set(meta.source_ref, slot);
    }
    noteMetadata(slot, meta, item.tool === metadataTool);
    if (item.tool !== readTool) return;
    if (typeof meta.next_cursor === "string" && meta.next_cursor)
      slot.pending.set(pageKey(args, meta.next_cursor), meta.source_ref);
    recordMedia(slot, blocks, meta, args);
  }
  function verify(options) {
    if (invalid) throw new MediaError("Unexpected tool or mismatched video source or page in Codex run");
    return slots.map((slot, i) => report(slot, i, options));
  }
  return { observe, verify };
}
