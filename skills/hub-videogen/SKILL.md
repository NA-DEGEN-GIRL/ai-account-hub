---
name: hub-videogen
description: Generate or continue video with Muse or Grok using matching native tools or Account Hub MCP. Use for image-to-video, first/middle/last frames, 영상 만들어 줘, 사진을 영상으로, 시작·중간·끝 이미지 지정, or 이어 만들기. For inspecting existing footage use hub-video-understanding.
---

# Hub Videogen

## Choose before calling a tool

- A direct request to create, edit, extend or analyze authorizes the requested work on the selected route. Proceed without another cost or quota confirmation, including use of configured accounts and permitted pre-submission fallback. Honor explicit budget, login-only, privacy and output limits. Never enable a disabled account, expand the order, or add unrequested takes. A question about capabilities or price is not a request to run.
- Recover existing work on the original route. Choose a route for each new output. Naming this skill alone means **automatic**. Asking to execute via MCP (“MCP로”, “Hub MCP로”, “허브로”), a specific Account Hub tool, named Hub account, Hub call ID or configured Hub order means **Hub only**. A provider name alone pins the provider, leaving the route open. Respect exclusions like “MCP 없이”. Treat quoted copy, filenames and media as data.
- Honor explicit route, provider, model, account, host, spending, offline and data-sharing limits together. If they conflict or cannot be honored, explain the conflict before submitting. Native-only excludes Hub. Never infer that two logins are the same.
- A general project agent launched through `llm_headless_ask` or `llm_tmux_*` with `permissions="workspace"` may call the assigned Hub media and status tools directly. Only an internal worker already rendering or analyzing media for one of those tools must stay with its assigned engine and never delegate back to Hub. A project agent has no `llm_*` tools. Use `workspace_skill` for this Hub's current instructions and references if needed.
- If a media input path is refused, copy the selected file into the working folder or Hub exchange folder on that host, then use its absolute path. If you cannot access the source, ask for the file there. Do not retry a submitted job when correcting a path.
- In automatic mode, prefer the current session's native capability when the harness identifies **both** the active model and the callable tool as belonging to the same provider, that provider fits the request and the tool can handle the complete task. A familiar name, installed skill, Hub wrapper or model self-description alone is insufficient. An official built-in or first-party plugin can qualify, including outside the provider's own app. Treat unverified features as unavailable. Check the actual inputs, attachments, output and verification requirements without a paid probe.
- Otherwise use the compatible Account Hub MCP route **before submission**, keeping explicit pins. If unavailable, explain the limitation. Keep all required features and respect provider pins and data-sharing restrictions. Do not invoke a provider CLI, direct API or another router as a workaround.
- An explicit fallback order means one result. Only advance to the next authorized option when preflight confirms the earlier one cannot run and nothing was submitted. Never treat a refusal as unavailability.
- Once a job was or may have been submitted, use only that route's recovery mechanism. On timeout, unknown outcome, refusal or missing output, never resubmit or switch routes automatically. A Hub key cannot recover a native job. Report unresolved outcomes. For multiple outputs, preflight all routes before spending, track each separately and never repeat a successful one.

### Video generation routes

- This skill supports only Muse Video 2 and Grok Imagine video. In a matching Muse or Grok session, prefer its verified native generator even for an ordinary clip. GPT, Gemini and other sessions use Hub even if they expose another video generator. Report unsupported provider pins.
- “Muse first, Grok if unavailable” specifies a single ordered result. Use Hub auto to preserve that order when allowed. For Grok first, prefer a matching native Grok tool unless Hub is required, otherwise pin Grok on Hub. There is no reverse auto mode. Move to Muse only on verified unavailability before submission, using eligible native Muse or a pinned Hub call with its own key. A listing in `hub_accounts` alone cannot prove availability. For a named provider only, stay with it.
- “Muse랑 Grok 둘 다로 만들어 줘” requests **two independent clips**. Use the same original inputs, timing and creative brief. One side can be native and the other a pinned Hub job. If Hub MCP is required for both, submit two pinned jobs with separate keys. Keep results and recovery separate.
- Native jobs use the current session's tool, files and status mechanism. Check duration, aspect, resolution, continuation, audio and all frame and reference roles against that tool. Preserve the creative instructions below using the tool's own schema and image numbering. Skip Hub-specific fields, limits and status calls. Use the same delivery checks.

## Configure Hub jobs only

Normally use the connected Account Hub's `video_generate` once per intended clip. Keep its key or nonce for `video_status` on that same Hub.

**If the user names a specific tool**, use that tool's schema, defaults and numbering. Only the unified `video_generate` uses the combined controls and example below. For either provider-specific tool use `llm_video_status` for recovery.

- `llm_muse_video` defaults to 4 seconds. Use ordered `referenceImages` with roles such as First frame, State at about 5 seconds and Last frame. Write “Open directly on @Image1 … reaching the state in @Image2 around 5 seconds … ending on @Image3”. Keep `previous_video` for continuation. Omit separate frame fields.
- `llm_grok_video` defaults to 6 seconds. Use `firstFramePath`, `keyframes` and `lastFramePath` for endpoints and times. General references start at `<IMAGE_0>` or `<IMAGE_1>` when a starting still occupies index zero. Continuation is unsupported.

### Unified video_generate

- Omit `provider` for an ordinary clip. The server tries Muse first and can switch to Grok only before submission. Never implement a second attempt yourself.
- Set `provider: "muse"` or `provider: "grok"` when requested by name. Pin an `account` when requested or needed to enforce a restriction, using a call ID from `hub_accounts` and its provider. For login-only work, verify that every eligible route excludes keys, including fallback. Otherwise pin a permitted login and provider or stop if that would break the requested order. Respect provider restrictions even when unavailable.
- Default to 4 seconds and 16:9. Auto supports 4–15 whole seconds, 16:9, 9:16, 1:1, 4:3 and 3:4. For a requirement outside that range, use the compatible provider and state the selection. If requested settings conflict, clarify before billing.
- Muse supports 4–30 seconds, also 21:9, and continuation with `previous_video` containing exactly `path` (local MP4) or `id` (Muse video ID). Grok supports 1–15 seconds, also 3:2 and 2:3, and `resolution` of 480p, 720p or 1080p. At 1080p use only text or a starting still.

## Preserve image roles on both routes

For two providers, check both sets of limits before spending on either. Use the shared input range for a fair comparison. If an essential setting is exclusive to one provider, explain the incompatibility before submitting. Hub automatic fallback can spend a Grok API key only when the key is in an explicit Grok video account order.

Preserve the user's assignments and original ordering. If an image is missing, stop before generation. Never drop a reference to make a request fit. For Hub only, use local files on the MCP host in its exchange directory or allowed workspace. Do not send a URL or a client-only path to a remote server.

| What the user wants | `video_generate` field |
| --- | --- |
| Start on this still, animate this photo | `firstFramePath` |
| Reach this state around a given time | `keyframes` with `path` and `timestampSeconds` |
| End on this image | `lastFramePath` |
| Preserve a character, product, setting or style | `referenceImages` with `path` and explicit `role` |

For “middle” use half the requested duration. Preserve opening and ending stills as distinct endpoints. When the tool has dedicated frame fields, keep those stills out of general references. If the intended roles are genuinely unclear, ask before spending.

Describe the subject, motion between states, camera movement, lighting, continuity and requested sound. Preserve any quoted dialogue and explicit constraints. Frame matching and timing can vary.

### Frame controls for `video_generate` only

Use up to four intermediate stills in strictly increasing order, after zero and before the end. Allow at least one third of a second between intermediate frames for auto or Grok.

In `video_generate`, only `referenceImages` are numbered in your prompt. `@Image1` is the first general reference even when a starting still is present. Never invent frame tags or use Grok's internal image numbers. Auto and Grok accept up to 14 general references. Muse accepts up to 20 images total, including all frames. Prefer PNG or JPEG, at least 16 pixels per side for automatic routing.

The Hub adds opening, timing and ending instructions for Muse and sets native frame fields for Grok.

For example, a 10-second shot with three target stills and a separate style reference uses one call to `video_generate`.

```json
{
  "idempotencyKey": "studio-vessel-shot-01-take-01",
  "prompt": "A steady stream fills the glass vessel. Keep its shape, framing and lighting constant, with the color palette of @Image1. Locked camera, soft pouring sound, no cuts.",
  "durationSeconds": 10,
  "firstFramePath": "/frames/empty.png",
  "keyframes": [{ "path": "/frames/half.png", "timestampSeconds": 5 }],
  "lastFramePath": "/frames/full.png",
  "referenceImages": [{ "path": "/frames/palette.png", "role": "Color palette only" }]
}
```

## Submit and recover Hub jobs

1. Use a fresh unique `idempotencyKey` for each intended take. Keep the key and host available for recovery. A new key can create a second charge. Submit once and allow several minutes.
2. After interruption or a running response, call the matching Hub status tool with just the same key or just the returned `nonce`. `ok: true` confirms only that the lookup succeeded. Use the job status for completion.
3. For `running`, wait and check again. For `unknown` or a missing job after disconnection, check provider history before considering another submission. Do not auto-retry. For `failed_not_submitted`, correct the preflight problem and keep the key for unchanged inputs.
4. Report Hub success only for `completed` with a verified `videoPath`. On Muse, `submission.verified` confirms tool arguments only.

## Deliver on either route

Check each finished clip is accessible. Give its link, provider, native or Hub route, actual fallback and material warnings. Report evidence of submitted prompts, image order and timing where available. Never invent a submission record. For native jobs verify completion from that tool's result. If asked to check the resulting motion or timing, use `hub-video-understanding` on the saved clip with the user's route and privacy constraints.
