# Account Hub image controls

Read the schema advertised by the connected Hub. If it lacks a field essential to the task, report that limitation before submitting. In particular, dropping a reference, mask or transparency flag can change the requested deliverable.

## Choose compatible options

| Field | Available through a Codex login or the Images API | Additional API features |
| --- | --- | --- |
| `size` | `auto`, `1024x1024`, `1536x1024`, `1024x1536` | Custom dimensions within the Hub limits below |
| `quality` | `auto`, `low`, `medium`, `high` | `xhigh` and `max` on supported models |
| `format` | `png` by default | `jpeg` or `webp` |
| `background` | `auto`, `opaque`, `transparent` subject to model and format support | Use a compatible model for transparent output |
| Inputs | Ordered generation references or target-first edits | An optional edit `mask` |
| `model` | Omit for the configured defaults | A versioned image model pin requires an API key route |

- A login requests dimensions and quality from Codex as guidance. Inspect actual dimensions. A login's reported model can describe the tool-calling model. Do not infer a particular image model from that value.
- The Hub recognizes GPT Image 2.5 and 2.6 Flare and Sunburst models, including their dated snapshots, for API transparency and `xhigh` or `max`. For example, `gpt-image-2.6-flare` is a supported pin. The `gpt-image-2` API model lacks these controls. Respect the selected version. Do not silently downgrade or switch models for alpha support.
- The Hub accepts custom sizes on `gpt-image-2` and the supported 2.5 and 2.6 API families above. Custom `WIDTHxHEIGHT` values use whole multiples of 16 on both axes. Each edge may be up to 3,840 pixels, the long edge at most three times the short one, and total area from 655,360 through 8,294,400 pixels. Examples include `2048x1152`, `2048x2048`, `3840x2160` and `2160x3840`. These require the API even when the aspect ratio matches a standard size.
- For a quick draft consider `low` quality at a standard size. For small lettering, diagrams and likeness-sensitive work prefer `auto` or a suitable higher quality within the authorized budget. API-specific fields can prevent a login fallback. Never enable or choose a paid account to work around a restriction.
- An explicit `account` is a Hub call ID. Omit it for normal routing. The user may have separate login and API defaults configured. A requested quality level, size or file format does not establish permission to incur a new kind of charge.
- Keep `idempotencyKey` within 200 characters. Keep `prompt` within 32,000 characters, leaving room for the Hub's role instructions for reference-guided generation. Changes to the prompt, input bytes, reference order or rendering settings can conflict with an existing key. Recover an existing job with `image_status`.
- Use only fields on the MCP tool. In particular, do not add `n`, `input_fidelity`, an output path, or raw provider credentials. The Hub emits one image per job. The default `timeoutMs` is 900000 and the allowed range is 1000–3600000. A timeout can leave the original job active.

## Masks and transparency

For a masked `image_edit`, supply a PNG target as `images[0]`. Pass `mask` as a separate path to a non-interlaced RGBA or grayscale-with-alpha PNG of the same dimensions. Its editable region must contain fully transparent pixels. Use opaque pixels for the areas to preserve. Limit the mask to 16,384 pixels per edge, 16,777,216 total pixels and 32 MiB. It counts toward the combined 80 MiB input limit. Inspect the result outside the mask because generative edits may spill beyond it.

The mask controls the area to change. Output alpha is a separate choice. For a cutout, request `background: "transparent"` in addition to a clear prompt and use PNG or a supported WebP route. JPEG cannot preserve alpha. For a new solid background, describe the actual scene or color and use `opaque` when needed.

For transparent requests, read the result's `transparency` and `warning`.

| Value | What to do |
| --- | --- |
| `verified` | Some PNG pixels are non-opaque. Confirm that the intended background is clear and the subject and fine edges are intact. |
| `opaque` | The file does not meet the alpha requirement. Disclose the issue and keep the original result available. |
| `unverified` or missing | Check with an alpha-aware viewer or decoder. This includes WebP when the Hub cannot verify its alpha. If inspection is unavailable, state that transparency is unconfirmed. |

## Example MCP arguments

Substitute real authorized host paths for the illustrative paths below. Replace `RUN_ID` with a unique value for this request. Keep it stable across recovery and use different keys for different outputs. Adapt each prompt to the actual images and omit unnecessary optional fields.

### New composition with references · `image_generate`

```json
{
  "prompt": "Create a new linocut of a river ferry at dawn. Use Image 1 only for the hull shape and Image 2 only for the cut marks and limited ink palette. Frame the full boat in profile. Omit signs and lettering.",
  "referenceImages": ["/exchange/ferry.png", "/exchange/print.jpg"],
  "size": "1536x1024",
  "idempotencyKey": "RUN_ID-ferry-v1",
  "includeImage": true
}
```

### Transparent cutout · `image_edit`

```json
{
  "prompt": "Extract the complete basket from Image 1. Keep its thin wires and handle intact. Make the background and the spaces between wires truly transparent. Remove the table and its shadow.",
  "images": ["/exchange/basket.png"],
  "background": "transparent",
  "format": "png",
  "idempotencyKey": "RUN_ID-basket-v1",
  "includeImage": true
}
```

### Mask and material reference on an authorized API route · `image_edit`

```json
{
  "prompt": "Change only the masked cushion in Image 1 to the herringbone fabric in Image 2. Follow the existing folds and keep the seam, chair frame, floor, lighting and crop intact.",
  "images": ["/exchange/chair.png", "/exchange/fabric.webp"],
  "mask": "/exchange/cushion-mask.png",
  "idempotencyKey": "RUN_ID-chair-v1",
  "includeImage": true
}
```

### Retrieve that job after a disconnect · `image_status`

```json
{
  "idempotencyKey": "RUN_ID-chair-v1",
  "includeImage": true
}
```

A lookup accepts either the job's `nonce` or its original `idempotencyKey`. Use the same Hub. Keep the key distinct from any subsequent revision and avoid resubmitting an unresolved job.
