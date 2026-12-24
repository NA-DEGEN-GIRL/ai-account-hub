# Account Hub image controls

These fields and limits apply only to the Account Hub MCP route. For a native tool, follow its own schema and check the same creative and output requirements. Read the schema advertised by the connected Hub before a Hub submission. If it lacks a field essential to the task, report that limitation before submitting. In particular, dropping a reference, mask or transparency flag can change the requested deliverable.

## Shared controls

- Omit `account` for normal routing. Use a Hub call ID belonging to the selected provider when an account is required. Never enable a paid account to work around a restriction.
- Keep `idempotencyKey` within 200 characters. Keep `prompt` within 32,000 characters, leaving room for the Hub's role instructions for reference-guided generation. Choose a fresh key for a new provider, part, prompt, input image, reference order or rendering setting. Recover an existing job with `image_status`.
- Use only fields on the MCP tool. In particular, do not add `n`, `input_fidelity`, an output path, or raw provider credentials. The Hub emits one image per job. The default `timeoutMs` is 900000 and the allowed range is 1000–3600000. A timeout can leave the original job active.

## Gemini through Antigravity

Use `provider: "gemini"` for an explicit Gemini or Nano Banana request. The alias `"nano-banana"` uses the same route. Check that the connected tool exposes `provider` before submitting. A server that ignores this field could send the request to OpenAI.

- The selected Gemini model delegates to Antigravity's `image-generator` through the logged-in `agy` CLI. The exact Nano Banana version is unpinned. The Hub requests one generation. If the [native subagent](https://antigravity.google/docs/subagents/) retries or the Hub cannot verify a single call, check `image_status` before any further action. Credits may have been used.
- Use up to three local PNG, JPEG or WebP input files in total, including the target. Keep their order. If an input or control is essential and unsupported, explain the constraint before proceeding.
- Omit `model` and `mask`. Omit `size` and `quality` or set them to `auto`. Omit `format` or use `png` as a preference. Check the returned file's actual format, which can be PNG or JPEG. Use `background: "transparent"` for an ordinary cutout.

### Extract one part · `image_edit`

Use `extractPart` (up to 500 characters) to identify one element to keep. Supply exactly one original in `images`. The Hub requests a transparent PNG on the original canvas. Name the part unambiguously, including the viewer's left or right when appropriate.

```json
{
  "provider": "gemini",
  "images": ["/exchange/avatar.png"],
  "background": "transparent",
  "extractPart": "Only the eye on the viewer's left, including its upper lashes",
  "prompt": "Keep the visible eye in its original position and scale. Preserve its ink lines and iris highlight. Exclude the fringe, eyebrow, skin and all other parts. Leave all other pixels transparent.",
  "idempotencyKey": "RUN_ID-avatar-eye-left-v1",
  "includeImage": true
}
```

For a VTuber avatar with separate fringe, eye and chest ornament, submit three jobs with distinct keys and part descriptions. Start each job from the **same original**, never the isolated result of the previous job. Ask which pieces are needed if the requested split is unclear. Distinguish visible details from details the user wants reconstructed behind occluding hair or clothing.

Inspect the part before naming it. State left and right from the viewer's perspective. Name any small details that belong to it and exclude nearby objects explicitly. For example, “the full red bow with the turquoise brooch and small gold gear embroidered on the lower tail at the viewer's right, excluding the chain behind it”. Zoom in and check those details after extraction.

Check `transparency: "verified"` and `canvasAlphaVerified: true` before reporting a successful technical check. These verify alpha and original dimensions only. Overlay the output on the original to inspect drift, missing edges, holes and unwanted overlap. Flag hidden or reconstructed areas. Deliver the individual images with their checks and limitations. Avoid promising a layered PSD, exact pixel alignment or recovery of hidden source pixels. Disclose failed or unknown checks without automatically retrying.

## OpenAI controls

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
- The user may have separate login and API defaults configured. A requested mask, model pin, quality level, size or file format does not establish permission to incur a new kind of charge. Confirm that Images API billing is authorized before using an API-only control.

## Masks and transparency

For a masked `image_edit` on the OpenAI API route, supply a PNG target as `images[0]`. Pass `mask` as a separate path to a non-interlaced RGBA or grayscale-with-alpha PNG of the same dimensions. Its editable region must contain fully transparent pixels. Use opaque pixels for the areas to preserve. Limit the mask to 16,384 pixels per edge, 16,777,216 total pixels and 32 MiB. It counts toward the combined 80 MiB input limit. Inspect the result outside the mask because generative edits may spill beyond it.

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

### Explicit Nano Banana request · `image_generate`

```json
{
  "provider": "gemini",
  "prompt": "Create a square linocut of a river ferry at dawn. Borrow the ink palette from Image 1. Show the full boat in profile without signs or lettering.",
  "referenceImages": ["/exchange/print.jpg"],
  "idempotencyKey": "RUN_ID-ferry-gemini-v1",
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
