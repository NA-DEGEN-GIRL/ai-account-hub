---
name: hub-videogen
description: Generate a video or animate stills through AI Account Hub. Use for video creation, image-to-video, first/middle/last frames, Muse Video 2, Grok Imagine video, 영상 만들어 줘, 사진을 영상으로, 시작·중간·끝 이미지 지정, or 이어 만들기. The default is Muse with safe Grok fallback. For inspecting an existing clip use hub-video-understanding.
---

# Hub Videogen

Use the connected AI Account Hub tools `video_generate` and `video_status` on the same host. If unavailable, report the missing Hub connection. Never switch to an old router, shell, direct provider, or another host to produce a substitute.

## Choose one route

- Omit `provider` for an ordinary clip. The server tries Muse first and can switch to Grok only before submission. Never implement a second attempt yourself.
- “Muse랑 Grok 둘 다로 만들어 줘” or an explicit comparison of both generators means **two independent clips**. Call `video_generate` once with `provider: "muse"` and once with `provider: "grok"`, with distinct unique keys and the same creative brief, timing, and original images. Do not use auto for either. Label both files and report each status independently. Recover only the affected job. Never repeat a successful sibling. “Muse first, Grok if unavailable” requests just one clip.
- Set `provider: "muse"` or `provider: "grok"` when requested by name. Pin an `account` only if requested, using a call ID from `hub_accounts` and its provider. Respect a provider restriction even when unavailable.
- Default to 4 seconds and 16:9. Auto supports 4–15 whole seconds, 16:9, 9:16, 1:1, 4:3 and 3:4. For a requirement outside that range, use the compatible provider and state the selection. If requested settings conflict, clarify before billing.
- Muse supports 4–30 seconds, also 21:9, and continuation with `previous_video` containing exactly `path` (local MP4) or `id` (Muse video ID). Grok supports 1–15 seconds, also 3:2 and 2:3, and `resolution` of 480p, 720p or 1080p. At 1080p use only text or a starting still.

## Map the images

For two providers, check both sets of limits before spending on either. Use the shared input range for a fair comparison. If an essential setting is exclusive to one provider, explain the incompatibility before submitting. Automatic fallback can spend a Grok API key only when the key is in an explicit Grok video account order.

Use local files on the MCP host in its exchange directory or allowed workspace. Do not send a URL or a client-only path to a remote server. Preserve the user's assignments and original ordering. If an image is missing, stop before generation. Never drop a reference to make a request fit.

| What the user wants | Field |
| --- | --- |
| Start on this still, animate this photo | `firstFramePath` |
| Reach this state around a given time | `keyframes` with `path` and `timestampSeconds` |
| End on this image | `lastFramePath` |
| Preserve a character, product, setting or style | `referenceImages` with `path` and explicit `role` |

Use up to four intermediate stills in strictly increasing order, after zero and before the end. Allow at least one third of a second between intermediate frames for auto or Grok. For “middle” use half the requested duration. If the user supplies opening and ending stills, use both endpoint fields. Do not duplicate them in references. If the intended roles are genuinely unclear, ask before spending.

Only `referenceImages` are numbered in your prompt. `@Image1` is the first general reference even when a starting still is present. Never invent frame tags or use Grok's internal image numbers. Auto and Grok accept up to 14 general references. Muse accepts up to 20 images total, including all frames. Prefer PNG or JPEG, at least 16 pixels per side for automatic routing.

Describe the subject, motion between states, camera movement, lighting, continuity and requested sound. The Hub adds opening, timing and ending instructions for Muse and sets native frame fields for Grok. Frame matching and timing can vary. Preserve any quoted dialogue and explicit constraints.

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

## Submit and recover

1. Use a fresh unique `idempotencyKey` for each intended take. Keep the key and host available for recovery. A new key can create a second charge. Submit once and allow several minutes.
2. After interruption or a running response, call `video_status` with just the same key or just the returned `nonce`. Never treat a successful status lookup as a completed generation.
3. For `running`, wait and check again. For `unknown` or a missing job after disconnection, check provider history before considering another submission. Do not auto-retry. For `failed_not_submitted`, correct the preflight problem and keep the key for unchanged inputs.
4. Report success only for `completed` with a verified `videoPath`. Give the local MP4 link, actual provider, any fallback and material warnings. On Muse, `submission.verified` confirms tool arguments only. Report mismatches or missing evidence without inventing an actual prompt or order. If asked to verify the resulting motion or timing, use `hub-video-understanding` on the saved clip.
