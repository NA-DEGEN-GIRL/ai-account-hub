import { z } from "zod";
import { NoAvailableAccount } from "./accounts.js";
import { grokVideoSchema } from "../grok-video.js";
import { museReferenceImagesSchema, previousMuseVideoSchema } from "../muse-video.js";
import { LlmRouterError } from "../runtime.js";

export const videoSchema = {
  provider: z
    .enum(["auto", "muse", "grok"])
    .optional()
    .describe(
      "Default auto tries Muse, then Grok only before submission. Specify muse or grok to pin one provider. Required when pinning an account.",
    ),
  prompt: grokVideoSchema.prompt.describe(
    "Describe subject, motion between frames, camera and sound. Frame timing is added automatically. Optional @Image1 etc. refer ONLY to referenceImages, starting at 1.",
  ),
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("Unique per intended clip. Keep this key and the same host on retries."),
  durationSeconds: z
    .number()
    .int()
    .min(1)
    .max(30)
    .optional()
    .describe("Default 4. Auto 4–15, Muse 4–30, Grok 1–15. A keyframe at 5s requires a longer clip."),
  aspectRatio: z
    .enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3"])
    .optional()
    .describe("Default 16:9. 21:9 requires Muse. 3:2 and 2:3 require Grok."),
  firstFramePath: grokVideoSchema.firstFramePath.describe(
    "Local starting still at 0s. Use this for 'open on this image'. Do not repeat it in referenceImages.",
  ),
  keyframes: grokVideoSchema.keyframes.describe(
    "1–4 intermediate stills in increasing order, e.g. [{path:'/frames/middle.png',timestampSeconds:5}] in a 10s clip. Use firstFramePath and lastFramePath at the endpoints. Auto and Grok need at least 1/3 second between keyframes. Muse timing is approximate.",
  ),
  lastFramePath: grokVideoSchema.lastFramePath.describe(
    "Local closing still at the end of the clip. Use this for 'end on this image'. Do not put it in keyframes.",
  ),
  referenceImages: museReferenceImagesSchema.describe(
    "Ordered local subject, setting or style references with roles. Up to 14 in auto/Grok. Muse allows 20 images including all frame inputs. Use firstFramePath, keyframes and lastFramePath for timed targets.",
  ),
  previous_video: previousMuseVideoSchema.describe("Muse only. Continue a local MP4 or a Muse video ID."),
  resolution: grokVideoSchema.resolution.describe(
    "Grok only. 480p or 720p. 1080p accepts text or a single starting still.",
  ),
};

function prepare(input, provider) {
  const { firstFramePath, lastFramePath, keyframes = [], referenceImages = [], ...args } = input;
  const offset = Number(!!firstFramePath);
  // User-facing numbers never include dedicated frames. Each native tool
  // counts the opening frame, but their tag syntax and index base differ.
  function translate(text) {
    if (/<image_\d+>/i.test(text)) throw new LlmRouterError("Use @Image1, @Image2, etc. for referenceImages");
    return text.replace(/@image(\d+)/gi, (tag, digits) => {
      const n = Number(digits);
      if (n < 1 || n > referenceImages.length || tag !== "@Image" + n)
        throw new LlmRouterError(
          "Invalid reference tag " + tag + ". Number only referenceImages, starting at @Image1.",
        );
      return provider === "muse" ? "@Image" + (n + offset) : "<IMAGE_" + (n + offset - 1) + ">";
    });
  }
  const prompt = translate(args.prompt);
  const refs = referenceImages.map((ref) => ({
    ...ref,
    role: translate(ref.role),
  }));
  if (provider === "grok")
    return {
      ...input,
      prompt,
      referenceImages: refs.length ? refs : undefined,
    };

  const instructions = [];
  if (firstFramePath) {
    refs.unshift({ path: firstFramePath, role: "First frame" });
    instructions.push("Open directly on @Image1.");
  }
  for (const { path, timestampSeconds } of keyframes) {
    const index = refs.push({
      path,
      role: "State at about " + timestampSeconds + " seconds",
    });
    instructions.push("Reach the state in @Image" + index + " around " + timestampSeconds + " seconds.");
  }
  if (lastFramePath) {
    const index = refs.push({ path: lastFramePath, role: "Last frame" });
    instructions.push("End on @Image" + index + ".");
  }
  if (refs.length > 20) throw new LlmRouterError("Muse accepts up to 20 images including frames");
  return {
    ...args,
    prompt: [prompt, ...instructions].join("\n"),
    referenceImages: refs.length ? refs : undefined,
  };
}

// Both attempts use the same key, ordered content hashes and original
// instructions. A CLI error alone is never grounds for a second submission.
export async function routeVideo(input, execute, signal) {
  const { provider = "auto", durationSeconds = 4, aspectRatio = "16:9", ...rest } = input;
  const args = { ...rest, durationSeconds, aspectRatio };
  if (args.account && provider === "auto")
    throw new LlmRouterError("Pin a provider when specifying an account");
  if (args.previous_video && provider !== "muse")
    throw new LlmRouterError("previous_video requires provider muse");
  if (args.resolution && provider !== "grok") throw new LlmRouterError("resolution requires provider grok");
  const times = (args.keyframes ?? []).map((frame) => frame.timestampSeconds);
  if (provider !== "muse" && times.some((t, i) => i && t - times[i - 1] < 1 / 3 - 1e-9))
    throw new LlmRouterError("Auto and Grok require at least 1/3 second between intermediate keyframes");
  const frames = new Set([
    args.firstFramePath,
    args.lastFramePath,
    ...(args.keyframes ?? []).map((k) => k.path),
  ]);
  if (args.referenceImages?.some((ref) => frames.has(ref.path)))
    throw new LlmRouterError(
      "Place each frame in its dedicated field only. Do not repeat it in referenceImages.",
    );
  if (times.some((t, i) => t <= (times[i - 1] ?? 0) || t >= durationSeconds))
    throw new LlmRouterError(
      "keyframes must have increasing times strictly inside the clip. Use firstFramePath and lastFramePath for the endpoints.",
    );
  signal?.throwIfAborted();
  async function finalAttempt(name, prepared, previous) {
    try {
      return await execute(name, prepared);
    } catch (error) {
      // Once there is no further provider to try, preserve the job's
      // original diagnostic, nonce and retryability for status recovery.
      if (error instanceof NoAvailableAccount) {
        if (error.cause instanceof LlmRouterError) throw error.cause;
        if (!error.cause && previous?.cause instanceof LlmRouterError) throw previous.cause;
      }
      throw error;
    }
  }
  if (provider !== "auto") return finalAttempt(provider, prepare(args, provider));
  if (
    durationSeconds < 4 ||
    durationSeconds > 15 ||
    !["16:9", "9:16", "1:1", "4:3", "3:4"].includes(aspectRatio) ||
    args.referenceImages?.length > 14
  )
    throw new LlmRouterError(
      "Auto video supports 4–15 seconds, 16:9, 9:16, 1:1, 4:3 or 3:4 and up to 14 references. Specify a compatible provider for other options.",
    );
  args.autoVideoIdentity = {
    prompt: args.prompt,
    durationSeconds,
    aspectRatio,
    roles: (args.referenceImages ?? []).map((ref) => ref.role),
    first: !!args.firstFramePath,
    last: !!args.lastFramePath,
    times,
  };
  let result;
  try {
    result = await execute("muse", prepare(args, "muse"));
  } catch (error) {
    if (!(error instanceof NoAvailableAccount) || error.provider !== "muse") throw error;
    signal?.throwIfAborted();
    const fallback = prepare(args, "grok");
    fallback.fallbackReason = "muse_unavailable_before_submission";
    result = await finalAttempt("grok", fallback, error);
  }
  return {
    ...result,
    requestedProvider: "auto",
    fallbackUsed: result.provider === "grok",
  };
}
