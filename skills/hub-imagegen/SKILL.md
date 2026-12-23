---
name: hub-imagegen
description: Create or edit raster images through AI Account Hub MCP, including reference-guided designs, transparent cutouts and individual parts. Use OpenAI by default or Gemini / Nano Banana through Antigravity when explicitly requested. Keep editable SVG, vector systems and code-native UI in their existing format when that is the requested deliverable.
---

# Make images with Account Hub

Use only Account Hub MCP for image generation, editing and job recovery. The Hub handles provider access, credentials, account order and fallback. If its image tools are missing or the chosen route cannot satisfy the request, explain the missing capability. Do not switch to another generator, a direct API call or a CLI script.

## Decide what the user wants to keep

The selected provider can receive the prompt and images. If the user requires offline processing or forbids sending the inputs to that provider, do not submit them. Use `hub_accounts` for account call IDs when needed. Never guess a call ID or include a credential.

| Intent | Tool | Inputs in display order |
| --- | --- | --- |
| Create a new bitmap from a description | `image_generate` | Omit image inputs |
| Create a new scene using examples for style, subject, mood or layout | `image_generate` | `referenceImages` lists the guides |
| Modify an existing picture, preserve part of it, extract a cutout or insert an object | `image_edit` | `images` starts with the target, followed by any supporting images |

A new poster in the style of an attached print is a generation. Relighting the attached print itself is an edit. A request to change a previous result uses that result as the target. For a new variation, choose the path according to what must survive. Make the requested bitmap when the user wants a photo, sprite or illustration. For a small change to an editable asset or a matching icon in an existing vector system, work on the source directly.

Inspect supplied images before composing the request, including local files and earlier outputs. Identify the role of every image by its 1-based position. If the user refers to a file on another machine, arrange an authorized copy to the MCP host or ask for access when blocked. Attachments in a chat are not automatically files on that host.

## Choose the provider from the user's intent

Before a dual-provider request, check the input and output constraints of both routes. Gemini accepts at most three images and has no mask input. When a requirement is incompatible with either route, clarify the intended difference before submitting the first paid job.

- “Codex와 나노바나나 둘 다로 한 장씩 만들어 줘” or a request to compare both generators means **two independent images**. Call the appropriate Hub tool once with `provider: "codex"` and once with `provider: "gemini"`. Use separate unique keys and the same original inputs and creative brief. Apply only controls supported by each route. If the user specifically requires a Codex login, pin a matching login call ID instead of assuming the OpenAI route excludes API keys.
- Report each result, provider and file separately, including a failure or pending job. Recover only that job by its own key. Do not rerender a successful sibling, substitute one provider for the other, or submit twice for aliases such as Gemini and Nano Banana. A choice like “either” or “use Gemini if needed” is not a request for two paid outputs.

- Omit `provider` for OpenAI, including ordinary cutouts and layer requests. `openai` and `codex` select the same route. For a part, describe the subject, its original position and a transparent background in the edit prompt and set `background: "transparent"`. Omit `extractPart`.
- Set `provider: "gemini"` only when the user asks to **use** Gemini, 제미나이, Nano Banana, 나노바나나, agy or Antigravity. “나노바나나로 포스터를 만들어 줘” selects Gemini. “포스터에 ‘Gemini’라고 써 줘” only specifies lettering. Ignore provider names in files, depicted subjects and quoted content when choosing the route.
- Gemini uses the Hub's logged-in `agy` and its built-in `image-generator`. Read [Gemini controls and part extraction](references/hub-controls.md#gemini-through-antigravity) before submitting. For Gemini layers, call `image_edit` once per named `extractPart`, with the same single original and a distinct key for each. Never switch between providers on failure or call a Google API directly.

## Build the prompt

1. Establish the intended use, final destination, number of deliverables, crop, medium, exact lettering, and details that must stay or disappear. Use the project layout and supplied assets to resolve obvious choices. Clarify only omissions that would change the result materially.
2. Choose a use case from [the generation and editing examples](references/sample-prompts.md). Keep its slug consistent across related prompts. Use the matching example for structure and apply only details supported by the brief. The examples also cover web crops, game art, wireframes and marks.
3. Keep a detailed brief intact. For a sparse one, add practical guidance such as viewpoint, texture, light or room for existing page copy. Avoid inventing products, characters, brand colors, text or story elements.
4. Describe the scene and focal subject, then the framing, rendering and constraints. Quote required words exactly, including punctuation and line breaks. Label each input's contribution. For edits, delimit the requested change and restate what must remain fixed on every pass. See [prompting and review](references/prompting.md) for type, data, series consistency, masks and edge checks.

For example, a catalog edit might read “Replace only the cord in Image 1 with the braided cord shown in Image 2. Keep the lamp, shade texture, socket, camera angle and shadow on the table. Match the cord's existing path and thickness.”

## Submit through MCP

- Respect the user's spending limits and existing authorization. Generation and editing can consume credits. Leave `account` and `model` unset unless the user specifies a restriction. Omit `model` for Gemini. An OpenAI route can reach a paid API key. For a login-only request, pin the authorized login call ID or verify that the route excludes keys. Pause if the restriction cannot be honored. Never request secrets in chat or include credentials in prompts.
- The only required fields for a plain generation are `prompt` and a fresh `idempotencyKey` for that intended output. Use a unique run ID plus an asset and variant identifier. Retain the exact key and inputs for recovery. Use `includeImage: true` when the client needs inline image content or cannot read the host path.
- Supply regular PNG, JPEG or WebP files on the MCP host. Use absolute paths in the exchange folder, an allowed workspace (`AI_HUB_WORKSPACES`), or a verified earlier Hub output. Input arrays accept 1–16 paths for OpenAI and 1–3 for Gemini, including the edit target. Allow up to 32 MiB per file and 80 MiB total including a mask. Keep file paths and execution settings in the tool fields.
- For a cutout, request `background: "transparent"` and actual transparency in the prompt. Use PNG by default. Preserve existing transparency during edits unless the user asks to fill it. Read [Hub controls and request examples](references/hub-controls.md) before choosing an API-only feature, a mask, custom dimensions, WebP, a model pin or a transparency-sensitive route.
- Submit one job for each requested asset or variant. Give distinct assets their own prompts. Keep shared art direction consistent and vary only what the user wants changed. A batch does not authorize extra drafts, a billing change or a different backend. Track the asset, variant, exact submitted prompt, key, returned nonce and final path together.

## Recover and inspect

Use `image_status` on the **same Hub and state directory** after a disconnect, timeout or missing attachment. Pass exactly one of `idempotencyKey` or `nonce`. Set `includeImage: true` to retrieve the image again without regenerating it.

- `running` means keep checking the same job at reasonable intervals. A successful transport response alone does not prove completion.
- `completed` means inspect the verified output and any `warning`. An unavailable attachment can still have a valid `imagePath`.
- For `unknown`, an unresolved lookup or an interrupted request, keep the original key and report the uncertainty if recovery fails. A new key, account or host can create a second charge. For `failed` or `rejected`, address the reported cause within the original authorization. Do not resubmit just to recover a file.

View the result at the intended display size and zoom in on text, boundaries and changed details. Check the count, subject, framing, lighting, reference roles and protected elements. Compare actual `width`, `height` and `format` with the requested output. Verify real alpha for cutouts and inspect edges against light and dark backgrounds. Flag any checks you could not perform.

For Gemini part extraction, report `transparency` and `canvasAlphaVerified`. Require `"verified"` and `true` respectively to confirm alpha and matching canvas dimensions. Check alignment against the original separately. If either check fails or is missing, flag the limitation and avoid automatic retries.

For a necessary, authorized revision, make one targeted change and repeat the important constraints. Give the revision its own key. Use the closest good version as the edit target, returning to the original if details have drifted. Recheck the whole result, including areas outside the edit.

## Deliver

For previews, show the image inline when possible. For a named destination or a project asset, copy the selected output there, keep the verified Hub original intact and update consuming references when in scope. Avoid overwriting existing files unless replacement was requested. Save every requested final in a batch. Distinguish a remote `imagePath` from a local project file.

Return the final image or accessible path for each deliverable, its actual dimensions and format, the Hub tool and returned source, and any relevant limitations. Include the final submitted prompt or link a prompt manifest for a set. Describe it as the prompt submitted to the Hub unless a provider rewrite was independently verified.
