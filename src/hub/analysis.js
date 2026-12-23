import path from "node:path";
import { stat } from "node:fs/promises";
import { z } from "zod";
import { EFFORT_LEVELS } from "../providers.js";
import { current } from "./context.js";
import { NotSubmitted } from "./accounts.js";
import { codexModel, codexNative } from "./codex.js";
import { analysisInstructions, metadataAnswer } from "./analysis-instructions.js";
import { videoEvidence } from "./analysis-evidence.js";
export { videoEvidence };
import { apiAnalysis } from "./analysis-api.js";
import { analysisApiModel } from "./model-catalog.js";
import { requestKey, performJob, fingerprint, MediaError, replayJob } from "./jobs.js";

export const analysisSchema = {
  model: z
    .literal(analysisApiModel)
    .optional()
    .describe("Codex model with verified Video Understanding support."),
  effort: z
    .enum(EFFORT_LEVELS.codex.filter((e) => e !== "minimal"))
    .optional()
    .describe("Override the saved reasoning effort. API keys support low, medium, high, xhigh or max."),
  videoPath: z
    .string()
    .min(1)
    .describe(
      "Absolute local MP4 or WebM path on the MCP host. The API uploads the complete clip to OpenAI, including in interval mode.",
    ),
  mode: z
    .enum(["summary", "query", "interval", "compare", "metadata"])
    .default("summary")
    .describe(
      "Summary for an overview, query for a question, interval for [startSeconds,endSeconds), compare for two clips, metadata for technical properties only. Both routes may upload the original.",
    ),
  question: z.string().trim().min(1).max(16000).optional(),
  comparePath: z.string().min(1).optional().describe("Second local video for compare mode."),
  startSeconds: z.number().finite().min(0).optional(),
  endSeconds: z.number().finite().positive().optional(),
  audio: z
    .boolean()
    .default(false)
    .describe(
      "Sound, dialogue and music require a Codex login. API accounts are skipped before upload for audio:true. Check audioObserved before relying on sound.",
    ),
  retryFailed: z
    .boolean()
    .default(false)
    .describe(
      "Explicitly retry a failed or interrupted analysis under the same key. An interrupted API call may already have been billed. Completed jobs are never repeated.",
    ),
  idempotencyKey: requestKey
    .optional()
    .describe(
      "Reuse the same key on retries to avoid duplicate API charges. Omitted keys start new analyses.",
    ),
  timeoutMs: z.number().int().min(1000).max(3600000).default(600000),
};
async function prepare(input) {
  const options = z.object(analysisSchema).parse(input);
  if (options.mode === "metadata" && (options.audio || options.question))
    throw Error("For metadata only omit question and audio. Use query to inspect media.");
  if (options.mode === "query" && !options.question) throw Error("query mode requires a question");
  if ((options.mode === "compare") !== !!options.comparePath)
    throw Error("compare mode requires exactly two videos");
  if (options.mode === "interval") {
    if (!(options.endSeconds > options.startSeconds))
      throw Error("interval requires 0 <= startSeconds < endSeconds");
  } else if (options.startSeconds !== undefined || options.endSeconds !== undefined)
    throw Error("Use interval mode for startSeconds and endSeconds");
  const files = [options.videoPath, ...(options.comparePath ? [options.comparePath] : [])];
  if (files.length === 2 && path.relative(...files) === "")
    throw Error("Select two different files for comparison");
  const metadata = await Promise.all(
    files.map(async (file) => {
      const s = await stat(file);
      if (!s.isFile() || !s.size || !/\.(mp4|webm)$/i.test(file))
        throw Error("Expected a non-empty MP4 or WebM file");
      return [file, s.size, s.mtimeMs, s.ino];
    }),
  );
  const { mode, question, startSeconds, endSeconds, audio } = options;
  // An updated dashboard default must not invalidate a prior request.
  const requested = options.model ?? codexModel();
  const hash = fingerprint({
    metadata,
    mode,
    question,
    startSeconds,
    endSeconds,
    audio,
    model: requested,
    effort: options.effort,
  });
  const model =
    options.model ??
    input.modelDefaults?.model ??
    (current()?.account?.mode === "key" ? analysisApiModel : requested);
  const effort = options.effort ?? input.modelDefaults?.effort;
  return { options, files, metadata, model, effort, hash };
}
export async function analysisReplay(hub, input) {
  const { hash } = await prepare(input);
  return replayJob(hub, "analysis", input.idempotencyKey, hash, input);
}
async function cliAnalysis({ options, files, model, effort }, nonce, signal, run) {
  const { mode, question, startSeconds, endSeconds, audio, timeoutMs } = options;
  const instructions = [
    analysisInstructions(options, "login"),
    JSON.stringify({ files, mode, question, startSeconds, endSeconds }),
  ].join("\n");
  const evidence = videoEvidence(files);
  const answer = await codexNative({
    kind: "analysis",
    model,
    effort,
    nonce,
    instructions,
    timeoutMs,
    signal,
    observe: evidence.observe,
    run,
  });
  const clips = evidence.verify(options);
  return {
    answer: mode === "metadata" ? metadataAnswer(clips[0]) : answer,
    source:
      mode === "metadata"
        ? "codex_apps.video_understanding.get_metadata"
        : "codex_apps.video_understanding.video_view",
    clips,
    ...(audio
      ? {
          warning: clips.some((c) => !c.audioObserved)
            ? "Audio was not confirmed for every clip. Rely on the visual evidence only."
            : "Sound timing is approximate. requestedAudioRanges identifies requests that returned audio, not sound onsets or continuous coverage.",
        }
      : {}),
  };
}
export async function analyze(input, run, send) {
  if (current()?.account?.provider !== "codex") throw Error("Only Codex can analyze video");
  const prepared = await prepare(input);
  const { options, model, effort, metadata, hash } = prepared;
  const { mode, idempotencyKey, timeoutMs } = options;
  // The hosted adapter can read sound, but repeated tests misplaced it on
  // the source clock. Never weaken an audio request into a visual-only one.
  if (options.audio && current().account.mode === "key")
    throw Object.assign(new NotSubmitted("Audio analysis requires a Codex login"), {
      safeCode: "VIDEO_API_AUDIO_REQUIRES_CODEX_LOGIN",
    });
  return performJob(
    "analysis",
    idempotencyKey,
    hash,
    timeoutMs,
    async (nonce) => {
      const result =
        current().account.mode === "key"
          ? await apiAnalysis(prepared, input.signal, send)
          : await cliAnalysis(prepared, nonce, input.signal, run);
      const after = await prepare(input).catch(() => null);
      if (JSON.stringify(metadata) !== JSON.stringify(after?.metadata)) {
        if (current().account.mode !== "key") throw new MediaError("Video changed during analysis");
        // The API read the uploaded snapshot. Keep its already-billed answer
        // available by job ID even when the original was edited or removed.
        result.warning = [
          "Local video changed after upload. This answer describes the uploaded copy.",
          result.warning,
        ]
          .filter(Boolean)
          .join(" ");
      }
      return {
        provider: "codex",
        model,
        ...(effort ? { effort } : {}),
        mode,
        ...result,
      };
    },
    input,
  );
}
