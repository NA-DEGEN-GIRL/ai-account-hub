---
name: hub-imagegen
description: Create or edit raster images, reference-guided designs, transparent cutouts and individual parts. Prefer matching native OpenAI or Gemini image tools, or use Account Hub MCP when requested or needed. Keep editable vectors and code-native UI in their requested format.
---

# Make images with Account Hub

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

### Image routes

- Only OpenAI and Gemini via Antigravity qualify. `$hub-imagegen` on GPT with a verified OpenAI image tool uses native ImageGen, including in another harness. For supported tasks, Gemini in Antigravity uses its own Nano Banana even without a provider request. A GPT request from Gemini uses Hub OpenAI. An unknown `imagegen` on DeepSeek does not qualify.
- For native work, use the current session's official image skill or tool with the active login and original attachments. Use its own schema and recovery. Keep the brief, image roles, inspection and delivery steps below. Check actual edit, mask and reference support. For layers, require documented part extraction with alpha and original canvas dimensions plus a way to verify both. If unverified, select a compatible Hub route before submission. Use the same original for each part and inspect alignment. A requirement for Hub's exact validation fields selects Hub.
- For Hub work only, apply the MCP fields, file limits, accounts and status rules below. The Hub default is OpenAI **even on Gemini**, whether forced or selected by fallback. For Gemini parts use Hub Gemini with `extractPart` if native verification is unavailable. If the user needs that feature but did not select Gemini, clarify before changing providers.

## Decide what the user wants to keep

The selected provider can receive the prompt and images. If the user requires offline processing or forbids sending the inputs to that provider, do not submit them. Use `hub_accounts` for Hub call IDs when needed. Never guess a call ID or include a credential. Choose the intent on both routes. The tool and field names in the table apply only to Hub.

| Intent | Tool | Inputs in display order |
| --- | --- | --- |
| Create a new bitmap from a description | `image_generate` | Omit image inputs |
| Create a new scene using examples for style, subject, mood or layout | `image_generate` | `referenceImages` lists the guides |
| Modify an existing picture, preserve part of it, extract a cutout or insert an object | `image_edit` | `images` starts with the target, followed by any supporting images |

A new poster in the style of an attached print is a generation. Relighting the attached print itself is an edit. A request to change a previous result uses that result as the target. For a new variation, choose the path according to what must survive. Make the requested bitmap when the user wants a photo, sprite or illustration. For a small change to an editable asset or a matching icon in an existing vector system, work on the source directly.

Inspect supplied images before composing the request, including local files and earlier outputs. Identify the role of every image by its 1-based position. Only a Hub job needs files on the MCP host. Arrange an authorized copy there or ask for access when blocked. Attachments in a chat are not automatically files on that host.

## Choose the provider from the user's intent

Before a dual-provider request, check the input and output constraints of both routes. Hub Gemini accepts at most three images and has no mask input. Check native limits independently. When a requirement is incompatible with either route, clarify the intended difference before submitting the first paid job.

- “Codex와 나노바나나 둘 다로 한 장씩 만들어 줘” means **two independent images**. Plan one OpenAI and one Gemini output with the same original inputs and creative brief. Use native for the matching side if eligible. Pin each Hub job with `provider: "codex"` or `provider: "gemini"` and its own key. Explicit Hub MCP for both means two pinned Hub jobs. A Codex login requirement excludes API keys.
- Report each result, provider, route and file separately, including failures or pending jobs. Do not substitute providers or submit twice for aliases such as Gemini and Nano Banana. “Either” or “use Gemini if needed” requests only one image.

### Provider settings for Hub jobs

- Omit `provider` for the Hub default. Pin `codex` for explicit OpenAI, GPT or Codex requests. Neither `provider: "openai"` nor its alias `provider: "codex"` excludes API keys. For login-only work check the account separately. For an OpenAI part, describe the subject, its original position and a transparent background in the edit prompt and set `background: "transparent"`. Omit `extractPart`.
- Set `provider: "gemini"` only when the user asks to **use** Gemini, 제미나이, Nano Banana, 나노바나나, agy or Antigravity. “나노바나나로 포스터를 만들어 줘” selects Gemini. “포스터에 ‘Gemini’라고 써 줘” only specifies lettering. Ignore provider names in files, depicted subjects and quoted content when choosing the route.
- Gemini uses the Hub's logged-in `agy` and its built-in `image-generator`. Read the Gemini through Antigravity section in [Hub controls](references/hub-controls.md) before submitting. For Gemini layers, call `image_edit` once per named `extractPart`, with the same single original and a distinct key for each. Never switch between providers on failure or call a Google API directly.

## Build the prompt

1. Establish the intended use, final destination, number of deliverables, crop, medium, exact lettering, and details that must stay or disappear. Use the project layout and supplied assets to resolve obvious choices. Clarify only omissions that would change the result materially.
2. Choose a use case from [the generation and editing examples](references/sample-prompts.md). Keep its slug consistent across related prompts. Use the matching example for structure and apply only details supported by the brief. The examples also cover web crops, game art, wireframes and marks.
3. Keep a detailed brief intact. For a sparse one, add practical guidance such as viewpoint, texture, light or room for existing page copy. Avoid inventing products, characters, brand colors, text or story elements.
4. Describe the scene and focal subject, then the framing, rendering and constraints. Quote required words exactly, including punctuation and line breaks. Label each input's contribution. For edits, delimit the requested change and restate what must remain fixed on every pass. See [prompting and review](references/prompting.md) for type, data, series consistency, masks and edge checks.

For example, a catalog edit might read “Replace only the cord in Image 1 with the braided cord shown in Image 2. Keep the lamp, shade texture, socket, camera angle and shadow on the table. Match the cord's existing path and thickness.”

## Submit through MCP (Hub only)

- An OpenAI route can use a paid Images API key. A request for a mask or another API-only control can use an eligible key in the configured route immediately. For login-only use, pin the authorized login call ID or verify that the route excludes keys. Stop if the restriction cannot be honored.
- Otherwise leave `account` and `model` unset unless requested. Hub Gemini cannot pin a Nano Banana version. Report an incompatible pin before submission, otherwise omit `model` for Gemini. Never request secrets in chat or include credentials in prompts.
- The only required fields for a plain generation are `prompt` and a fresh `idempotencyKey` for that intended output. Use a unique run ID plus an asset and variant identifier. Retain the exact key and inputs for recovery. Use `includeImage: true` when the client needs inline image content or cannot read the host path.
- Supply regular PNG, JPEG or WebP files on the MCP host. Use absolute paths in the exchange folder, an allowed workspace (`AI_HUB_WORKSPACES`), or a verified earlier Hub output. Input arrays accept 1–16 paths for OpenAI and 1–3 for Gemini, including the edit target. Allow up to 32 MiB per file and 80 MiB total including a mask. Keep file paths and execution settings in the tool fields.
- For a cutout, request `background: "transparent"` and actual transparency in the prompt. Use PNG by default. Preserve existing transparency during edits unless the user asks to fill it. Read [Hub controls and request examples](references/hub-controls.md) before choosing an API-only feature, a mask, custom dimensions, WebP, a model pin or a transparency-sensitive route.
- Submit one job for each requested asset or variant. Give distinct assets their own prompts. Keep shared art direction consistent and vary only what the user wants changed. Follow the same routing rules for each batch item. Track the asset, variant, exact submitted prompt, key, returned nonce and final path together.

## Recover a Hub job

Use `image_status` on the **same Hub and state directory** after a disconnect, timeout or missing attachment. Pass exactly one of `idempotencyKey` or `nonce`. Set `includeImage: true` to retrieve the image again without regenerating it.

- `running` means keep checking the same job at reasonable intervals. A successful transport response alone does not prove completion.
- `completed` means inspect the verified output and any `warning`. An unavailable attachment can still have a valid `imagePath`.
- For `unknown`, an unresolved lookup or an interrupted request, keep the original key and report the uncertainty if recovery fails. A new key, account or host can create a second charge. A `failed` job may have been billed. For `rejected`, check whether submission was ruled out. Never resubmit to recover a file. Use a fresh key for a separately authorized new attempt.

## Inspect both native and Hub results

View the result at the intended display size and zoom in on text, boundaries and changed details. Check the count, subject, framing, lighting, reference roles and protected elements. Compare actual dimensions and format with the requested output. Verify real alpha for cutouts and inspect edges against light and dark backgrounds. Flag any checks you could not perform.

For Hub Gemini part extraction, report `transparency` and `canvasAlphaVerified`. Require `"verified"` and `true` respectively to confirm alpha and matching canvas dimensions. Check alignment against the original separately. If either check fails or is missing, flag the limitation and avoid automatic retries.

For a necessary, authorized revision, make one targeted change and repeat the important constraints. Give a Hub revision its own key. Use the closest good version as the edit target, returning to the original if details have drifted. Recheck the whole result, including areas outside the edit.

## Deliver

For previews, show the image inline when possible. For a named destination or a project asset, copy the selected output there, keep the verified Hub original intact and update consuming references when in scope. Avoid overwriting existing files unless replacement was requested. Save every requested final in a batch. Distinguish a remote `imagePath` from a local project file.

Return the final image or accessible path for each deliverable, its verified dimensions and format, actual provider and route (native or Hub), and relevant limitations. Include the submitted prompt or a prompt manifest when available. For Hub include the tool and returned source. Distinguish your brief from any provider rewrite. Never invent native job IDs, account identity or verification fields.
