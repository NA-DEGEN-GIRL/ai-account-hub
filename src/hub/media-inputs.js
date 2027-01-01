import { z } from "zod";
import { analysisSchema } from "./analysis.js";
import { audioSchema } from "./audio.js";
import { imageSchema, editSchema } from "./images.js";
import { jobQuery, requestKey } from "./jobs.js";
import { extensionSchema } from "./sound-extension.js";
import { soundSchema } from "./sound.js";
import { videoSchema } from "./videos.js";

// Video jobs allow caller-supplied nonces as well as generated UUIDs.
export const videoQuery = {
  nonce: z.string().optional().describe(
    "Optional caller-supplied unique nonce (6-96 letters, numbers, underscore, dash). Generated when omitted.",
  ),
  idempotencyKey: requestKey.optional().describe(
    "Use the same unique key for retries of one generation in this stateDir. A different key requests a new clip.",
  ),
};

// The local batch checker needs the same refinements (trim, decimal
// precision, etc.) as MCP, including those JSON Schema cannot express.
// Transport options such as includeImage and account are checked against
// the final published schema by the local client.
export function mediaInputShapes() {
  return {
    image_generate: imageSchema,
    image_edit: editSchema,
    image_status: jobQuery,
    video_generate: videoSchema,
    video_status: videoQuery,
    video_understand: analysisSchema,
    audio_understand: audioSchema,
    analysis_status: jobQuery,
    sound_generate: soundSchema,
    sound_extend: extensionSchema,
    sound_status: jobQuery,
  };
}
