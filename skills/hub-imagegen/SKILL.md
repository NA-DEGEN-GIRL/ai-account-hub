---
name: hub-imagegen
description: Generate or edit raster images through the configured AI Account Hub MCP when a user requests an image, variation, or reference-guided change. Use other tools for video analysis and purely programmatic diagrams.
---

Use `image_generate` for a new image. For edits use `image_edit` with the ordered `images` on the MCP server host. Describe which details to keep and which to change. Preserve the requested size, quality and output format when supported. Never put credentials, bearer tokens, or a provider URL in the prompt. Use a specific `account` only when requested. Otherwise let the hub apply its configured billing and fallback order.

Generating and editing can consume credits. Respect the user's authorization. Use a new, stable `idempotencyKey` for each intended output and reuse it for recovery. If the call disconnects or reports an uncertain result, query `image_status` with that key. Do not initiate a second paid attempt merely because an earlier call timed out. Return the confirmed local file and distinguish provider limitations from generation failures.

Images must be available on the server, in its exchange folder or an operator-approved workspace (AI_HUB_WORKSPACES). Set `includeImage: true` for clients that cannot read the server path. Codex accepts PNG requests and treats size and quality as guidance. Report the actual dimensions. An explicit API model, JPEG or WebP requires an API key route.
