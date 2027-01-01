import { analysisSchema } from "./analysis.js";
import { audioSchema } from "./audio.js";
import { imageSchema, editSchema } from "./images.js";
import { jobQuery } from "./jobs.js";
import { extensionSchema } from "./sound-extension.js";
import { soundSchema } from "./sound.js";
import { videoSchema } from "./videos.js";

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
    video_understand: analysisSchema,
    audio_understand: audioSchema,
    analysis_status: jobQuery,
    sound_generate: soundSchema,
    sound_extend: extensionSchema,
    sound_status: jobQuery,
  };
}
