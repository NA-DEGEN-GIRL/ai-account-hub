import { openAsBlob } from "node:fs";
import { lstat } from "node:fs/promises";
import { extname } from "node:path";
import { Agent } from "undici";
import { current } from "./context.js";
import { NotSubmitted } from "./accounts.js";
import { MediaError, ProviderRefusal } from "./jobs.js";
import { analysisApiModel, analysisApiEfforts } from "./model-catalog.js";
import { analysisInstructions, metadataAnswer, sparseCoverage } from "./analysis-instructions.js";

const api = "https://api.openai.com/v1";
const dispatcher = new Agent({ headersTimeout: 3600000, bodyTimeout: 3600000 });
const MiB = 1024 * 1024;
const cleanupWarning = "Could not confirm deletion of every OpenAI upload. A two-hour expiry was requested.";
export class ApiSubmissionUncertain extends MediaError {
  submissionUncertain = true;
}

// Hosted reads can return timestamps without media URLs. Only a server result
// paired with a call for one of our uploaded file IDs establishes coverage.
const time = (value) => Number.isFinite(value) && value >= 0;
const sorted = (list) => [...new Set(list)].sort((a, b) => a - b);
function clipsFrom(output, ids, options) {
  const clips = ids.map(() => ({
    frames: [],
    audio: [],
    pages: 0,
    duration: null,
    unverified: 0,
    width: null,
    height: null,
    sourceFps: null,
    hasAudio: null,
  }));
  const calls = new Map();
  const results = new Map();
  for (const item of output) {
    if (["message", "reasoning", "configuration_update"].includes(item?.type)) continue;
    const call = ["video_read_call", "video_metadata_call"].includes(item?.type);
    const result = ["video_read_call_output", "video_metadata_call_output"].includes(item?.type);
    const target = call ? calls : results;
    if (
      (!call && !result) ||
      typeof item.call_id !== "string" ||
      !item.call_id ||
      target.has(item.call_id) ||
      (item.execution !== "server" && !(call && item.execution === undefined)) ||
      (call && !ids.includes(item.file_id))
    )
      throw new MediaError("Unexpected tool or mismatched video source in the Responses API result");
    target.set(item.call_id, item);
  }
  for (const [id, result] of results) {
    const call = calls.get(id);
    if (
      !call ||
      result.type !== call.type + "_output" ||
      (result.file_id !== undefined && result.file_id !== call.file_id)
    )
      throw new MediaError("Unmatched video tool output in the Responses API result");
  }
  for (const [id, call] of calls) {
    const clip = clips[ids.indexOf(call.file_id)];
    const result = results.get(id);
    const data = result?.output;
    if (call.type === "video_metadata_call") {
      if ([call.status, result?.status].some((s) => s !== undefined && s !== "completed")) continue;
      if (time(data?.duration_seconds) && data.duration_seconds > 0) clip.duration = data.duration_seconds;
      if (Number.isSafeInteger(data?.width) && data.width > 0) clip.width = data.width;
      if (Number.isSafeInteger(data?.height) && data.height > 0) clip.height = data.height;
      if (time(data?.source_fps) && data.source_fps > 0) clip.sourceFps = data.source_fps;
      if (typeof data?.has_audio === "boolean") clip.hasAudio = data.has_audio;
      continue;
    }
    if (options.mode === "metadata")
      throw new MediaError("The API attempted a media read during metadata inspection. No automatic retry.");
    const before = clip.frames.length + clip.audio.length;
    if (call.status === "completed" && result?.status === "completed") {
      if (Array.isArray(data?.frames)) {
        for (const frame of data.frames)
          if (time(frame?.timestamp_seconds)) clip.frames.push(frame.timestamp_seconds);
      }
      if (time(data?.audio?.start_seconds)) clip.audio.push(data.audio.start_seconds);
    }
    if (clip.frames.length + clip.audio.length > before) clip.pages++;
    else clip.unverified++;
  }
  return clips.map((clip, i) => {
    const metadata = {
      clip: i + 1,
      durationSeconds: clip.duration,
      width: clip.width,
      height: clip.height,
      sourceFps: clip.sourceFps,
      hasAudio: clip.hasAudio,
    };
    if (options.mode === "metadata") {
      if (!clip.duration) throw new MediaError("No verified video metadata was returned.");
      return {
        ...metadata,
        frames: 0,
        pages: 0,
        audioObserved: false,
        timestamps: [],
        firstObserved: null,
        lastObserved: null,
      };
    }
    if (!clip.frames.length)
      throw new MediaError("No verified video_read frames for clip " + (i + 1) + ". Coverage is unknown.");
    const interval = options.mode === "interval";
    const included = (ts) => !interval || (ts >= options.startSeconds && ts < options.endSeconds);
    const hits = sorted(clip.frames.filter(included));
    if (!hits.length) throw new MediaError("No confirmed frames in the requested time interval");
    const audio = sorted(clip.audio.filter(included));
    const first = hits[0],
      last = hits.at(-1);
    const span = interval ? options.endSeconds - options.startSeconds : clip.duration;
    const warnings = [];
    if (span == null) warnings.push("Duration unknown. Full clip coverage could not be verified.");
    if (sparseCoverage(hits, interval ? options.startSeconds : 0, span))
      warnings.push("Sparse sampling. Observations do not cover the full requested duration.");
    if (clip.unverified) warnings.push("Coverage is unknown for some video_read calls.");
    return {
      ...metadata,
      frames: clip.frames.length,
      pages: clip.pages,
      audioObserved: clip.hasAudio !== false && audio.length > 0,
      audioStartSeconds: audio.slice(0, 40),
      firstObserved: first,
      lastObserved: last,
      timestamps: hits.slice(0, 40),
      ...(hits.length > 40 ? { timestampsTruncated: true } : {}),
      unverifiedReads: clip.unverified,
      ...(warnings.length ? { warning: warnings.join(" ") } : {}),
    };
  });
}

function summarize(data, ids, options, key) {
  if (!data || !Array.isArray(data.output) || !data.status)
    throw new ApiSubmissionUncertain("Invalid Responses API result. Inspect the job before retrying.");
  if (data.status !== "completed" || data.error)
    throw new MediaError("The Responses API did not complete video analysis. No automatic retry.");
  const clips = clipsFrom(data.output, ids, options);
  const messages = data.output.filter(
    (item) =>
      item?.type === "message" &&
      item.role === "assistant" &&
      item.status === "completed" &&
      item.phase !== "commentary" &&
      Array.isArray(item.content),
  );
  let answer = messages
    .flatMap((item) => item.content)
    .filter((part) => part?.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (options.mode === "metadata") answer = metadataAnswer(clips[0]);
  if (
    !answer ||
    answer === "VIDEO_TOOL_UNAVAILABLE" ||
    Buffer.byteLength(answer) > 512000 ||
    /data:(?:audio|image|video)\//i.test(answer) ||
    answer.includes(key)
  )
    throw new MediaError("Missing or invalid Responses API video answer");
  ids.forEach((id, i) => {
    answer = answer.replaceAll(id, "clip " + (i + 1));
  });
  const usage = {};
  for (const name of ["input_tokens", "output_tokens", "total_tokens"]) {
    if (Number.isSafeInteger(data.usage?.[name]) && data.usage[name] >= 0) usage[name] = data.usage[name];
  }
  return {
    source: "openai.responses.video_read",
    answer,
    clips,
    usage,
    ...(options.audio
      ? {
          warning: clips.some((c) => !c.audioObserved)
            ? "Audio was not confirmed for every clip. Rely on the visual evidence only."
            : "Sound timing is approximate. audioStartSeconds marks sampled ranges, not sound onsets.",
        }
      : {}),
  };
}

function request({ options, model, effort }, ids) {
  const { mode, question, startSeconds, endSeconds, audio } = options;
  const instructions = analysisInstructions(options, "api");
  return {
    model,
    ...(effort ? { reasoning: { effort } } : {}),
    store: false,
    tool_choice: "required",
    instructions,
    tools: [{ type: "video_read", execution: "server" }],
    input: [
      {
        role: "user",
        content: [
          ...ids.map((file_id) => ({
            type: "input_video_reference",
            execution: "server",
            file_id,
          })),
          {
            type: "input_text",
            text: JSON.stringify({ mode, question, startSeconds, endSeconds }),
          },
        ],
      },
    ],
  };
}

async function readJson(response, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    if ((bytes += chunk.length) > limit) throw Error("Oversized API response");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function rejected(response) {
  const status = response.status;
  let code;
  if ([400, 403, 404].includes(status)) {
    try {
      code = (await readJson(response, 64 * 1024))?.error?.code;
    } catch {}
  } else await response.body?.cancel().catch(() => {});
  if (
    [401, 429].includes(status) ||
    (status === 400 && code === "billing_hard_limit_reached") ||
    ([403, 404].includes(status) &&
      ["insufficient_permissions", "model_not_found", "organization_verification_required"].includes(code))
  ) {
    const retry = response.headers.get("retry-after");
    const seconds = Number(retry) || (retry && (Date.parse(retry) - Date.now()) / 1000) || 60;
    const safeCode =
      {
        400: "VIDEO_API_BILLING",
        401: "VIDEO_API_AUTH",
        429: "VIDEO_API_RATE_LIMIT",
      }[status] ?? "VIDEO_API_ACCESS";
    // File or video-model permissions say nothing about this key's ability
    // to handle unrelated chat and image requests.
    const cooldown = safeCode === "VIDEO_API_ACCESS" ? 0 : Math.max(1000, seconds * 1000);
    throw Object.assign(new NotSubmitted("OpenAI declined this account's request", cooldown), { safeCode });
  }
  if (status >= 400 && status < 500 && status !== 408)
    throw new ProviderRefusal(
      "OpenAI declined the video request with HTTP " + status + ". No automatic retry.",
    );
  throw Error("Unconfirmed submission");
}

async function post(send, headers, signal, path, body) {
  const upload = path === "/files";
  if (signal.aborted) throw new MediaError("Video analysis stopped before submission.");
  try {
    let response;
    try {
      response = await send(api + path, {
        method: "POST",
        redirect: "error",
        dispatcher,
        signal,
        headers: upload ? headers : { ...headers, "Content-Type": "application/json" },
        body,
      });
    } catch (error) {
      const cause = error?.cause ?? error;
      if (
        ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"].includes(cause?.code) ||
        (cause?.code === "ETIMEDOUT" && cause.syscall === "connect")
      )
        throw Object.assign(new NotSubmitted("OpenAI connection failed"), {
          safeCode: "VIDEO_API_CONNECT",
        });
      throw error;
    }
    if (!response.ok) await rejected(response);
    return await readJson(response, upload ? MiB : 32 * MiB);
  } catch (error) {
    if (error instanceof NotSubmitted || error instanceof ProviderRefusal) throw error;
    if (upload)
      throw Object.assign(new MediaError("Video upload interrupted before analysis."), { cleanupWarning });
    throw new ApiSubmissionUncertain(
      "Video request interrupted after possible submission. No automatic retry.",
    );
  }
}

async function remove(send, headers, id) {
  try {
    const response = await send(api + "/files/" + id, {
      method: "DELETE",
      headers,
      dispatcher,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return response.status === 404;
    }
    const result = await readJson(response, 64 * 1024);
    return result?.deleted === true && result.id === id;
  } catch {
    return false;
  }
}

async function matchesOriginal(file, metadata) {
  const st = await lstat(file).catch(() => null);
  return (
    st?.isFile() &&
    st.size > 0 &&
    metadata[0] === file &&
    metadata[1] === st.size &&
    metadata[2] === st.mtimeMs &&
    metadata[3] === st.ino
  );
}

async function videoBody(file, metadata, index) {
  const ext = extname(file).toLowerCase();
  if (![".mp4", ".webm"].includes(ext)) throw new MediaError("Expected an MP4 or WebM file");
  try {
    // File-backed Blobs let fetch stream multipart uploads and detect mutations
    // while reading, without buffering up to two full clips in memory.
    const blob = await openAsBlob(file, {
      type: ext === ".mp4" ? "video/mp4" : "video/webm",
    });
    if (blob.size !== metadata[1] || !(await matchesOriginal(file, metadata))) throw Error("Changed");
    const form = new FormData();
    form.append("purpose", "user_data");
    form.append("expires_after[anchor]", "created_at");
    form.append("expires_after[seconds]", "7200");
    form.append("file", blob, "clip-" + (index + 1) + ext);
    return form;
  } catch {
    throw new MediaError("Could not open the original video safely. Check for changes.");
  }
}

export async function apiAnalysis(prepared, externalSignal, send = fetch) {
  const { account, env } = current();
  const key = env.CODEX_API_KEY;
  const { options, files, metadata, model, effort } = prepared;
  if (account?.provider !== "codex" || account.mode !== "key" || !key)
    throw Object.assign(new NotSubmitted("An OpenAI API key is required for hosted video analysis"), {
      safeCode: "VIDEO_API_AUTH",
    });
  if (model !== analysisApiModel)
    throw Object.assign(new NotSubmitted("Unsupported Responses API video model"), {
      safeCode: "VIDEO_API_MODEL_UNSUPPORTED",
    });
  if (effort !== undefined && !analysisApiEfforts.includes(effort))
    throw Object.assign(new NotSubmitted("Unsupported Responses API video effort"), {
      safeCode: "VIDEO_API_EFFORT_UNSUPPORTED",
    });
  if (metadata.some(([, size]) => size > 512 * MiB))
    throw Object.assign(new NotSubmitted("The Files API accepts up to 512 MiB per video"), {
      safeCode: "VIDEO_API_TOO_LARGE",
    });
  const deadline = performance.now() + options.timeoutMs;
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout;
  const headers = { Authorization: "Bearer " + key };
  const ids = [];
  let result, failure;
  try {
    for (const [i, file] of files.entries()) {
      const form = await videoBody(file, metadata[i], i);
      const upload = await post(send, headers, signal, "/files", form);
      if (
        typeof upload?.id !== "string" ||
        !/^file-[a-zA-Z0-9_-]{1,180}$/.test(upload.id) ||
        ids.includes(upload.id) ||
        upload.object !== "file" ||
        upload.purpose !== "user_data"
      )
        throw Object.assign(new MediaError("Invalid OpenAI file reference. Analysis was not submitted."), {
          cleanupWarning,
        });
      ids.push(upload.id);
      if (upload.bytes != null && upload.bytes !== metadata[i][1])
        throw new MediaError("Uploaded video size did not match the original. Analysis was not submitted.");
    }
    // Recheck both clips before billing, including the first one while a
    // potentially long second upload was in progress.
    for (const [i, file] of files.entries()) {
      if (!(await matchesOriginal(file, metadata[i])))
        throw new MediaError("Original video changed during upload. Analysis was not submitted.");
    }
    // Reserve part of the caller's deadline for inference. Do not start a paid
    // operation when uploads already used nearly the entire request budget.
    if (signal.aborted || deadline - performance.now() < Math.min(30000, options.timeoutMs / 4))
      throw new MediaError("Insufficient time after upload. Analysis was not submitted. Allow more time.");
    const data = await post(send, headers, signal, "/responses", JSON.stringify(request(prepared, ids)));
    result = summarize(data, ids, options, key);
  } catch (error) {
    failure =
      error instanceof MediaError || error instanceof NotSubmitted
        ? error
        : new MediaError("Video analysis failed. No automatic retry.");
  } finally {
    // Cleanup is independent of the request deadline and caller cancellation.
    const removed = await Promise.all(ids.map((id) => remove(send, headers, id)));
    if (removed.includes(false)) {
      if (failure) failure.cleanupWarning = cleanupWarning;
      else result.warning = [result.warning, cleanupWarning].filter(Boolean).join(" ");
    }
  }
  if (failure) throw failure;
  return result;
}
