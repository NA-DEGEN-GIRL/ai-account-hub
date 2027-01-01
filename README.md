# AI Account Hub

**English** · [한국어](#한국어)　|　[Skills](#included-skills) · [Quick start](#quick-start) · [MCP setup](#connect-an-mcp-client)

**Use several AI services from the chat you already have open.** AI Account Hub is a local multi-account manager and Model Context Protocol (MCP) server for Windows and Ubuntu. It connects an AI assistant to your other accounts, local models and media tools.

For example, while coding in Codex, you can ask it to get a second opinion.

> Ask Claude and Gemini to review my changes independently. Show me the problems they both found first, then explain where they disagree.

Codex sends the relevant changes to each reviewer through Hub and compares their answers in the same conversation. You can keep working in one window.

## Included skills

A skill tells your assistant how to use your references and check the result. These six skills prefer a matching tool in your current chat when it can handle the whole request. Say **“via Hub MCP”** to use your Hub accounts.

| Skill | What it does | Try asking |
| --- | --- | --- |
| [`$hub-imagegen`](skills/hub-imagegen/SKILL.md) | Generate and edit images with OpenAI or Gemini (Nano Banana). | “Draw this character twice, once with GPT and once with Nano Banana.” |
| [`$hub-videogen`](skills/hub-videogen/SKILL.md) | Generate video with Muse or Grok. Continue an existing clip with Muse. | “Make a six-second clip of this train leaving the station. Use this photo for the opening shot.” |
| [`$hub-audio-understanding`](skills/hub-audio-understanding/SKILL.md) | Listen to voice acting, effects, ambience, music and mixes. Compare multiple recordings without video. | “Which hit has more weight? Does the tail cover the next cue?” |
| [`$hub-video-understanding`](skills/hub-video-understanding/SKILL.md) | Inspect footage and audio, find timestamps or compare clips. Hub uses Codex Video Understanding. | “Find the first moment the sound falls out of sync in this gameplay recording.” |
| [`$hub-soundgen`](skills/hub-soundgen/SKILL.md) | Make sound effects, ambience and instrumental music with OpenAI Sound. | “Make a short sound effect of a gold coin bouncing on stone.” |
| [`$hub-x-search`](skills/hub-x-search/SKILL.md) | Find public X (Twitter) posts with Grok. Compare reactions and follow links to the original posts. | “Find NASA’s latest Artemis posts on X and give me the dates and links.” |

Give a tool-capable local model the project folder and the same task. It can find the recording, consult the relevant Hub skill and use the analysis to investigate the bug. [Local models](#local-models) · [How skills choose tools](#how-skills-choose-tools) · [Install the skills](#install-the-skills)

**Choose a different account order for each task.** With two Codex accounts, you might use `1 → 2` for chat and `2 → 1` for video analysis. If Hub confirms that account 2 is out of quota before analysis starts, it can try account 1.

Hub runs on your PC or server. Your chat app needs MCP support to call Hub. Content you delegate goes to the selected service and may use your quota or incur charges.

## Quick start

To run Hub from a checkout, use **Node.js 22.13 or later** on Windows or Ubuntu Server. Install the CLI for each service you plan to use with a login. Hub video analysis and sound generation require the Codex CLI and a ChatGPT login. You can generate and edit images with an OpenAI API key without installing Codex.

From the repository root, run the following commands.

```shell
npm ci --ignore-scripts
node bin/ai-account-hub.js init --adopt
node bin/ai-account-hub.js probe
node bin/ai-account-hub.js serve
```

Open the [local dashboard](http://127.0.0.1:4765/) to manage accounts and routing. The dashboard opens without an admin key. HTTP MCP requires a separate token. [Connect your assistant](#connect-an-mcp-client) to start using Hub in a chat.

**Run Hub only on a trusted, single-user machine.** Hub listens on `127.0.0.1` and checks browser origins. Other users or processes that can access the local port can change your settings. Keep the dashboard off the LAN and the public internet. Use an [SSH tunnel](docs/desktop.md#ssh-연결) for Ubuntu.

`--adopt` registers one standard CLI login location per provider for the current OS user. It ignores profile overrides such as `CODEX_HOME` in the calling shell. Each CLI manages its own credentials. Register API keys separately. If a login fails, sign in to the affected account and run `probe` again.

Hub stores data in `~/.local/state/ai-account-hub` by default. Use `AI_HUB_HOME` or `--home` to choose a dedicated directory. Avoid existing document folders and repository roots. Hub restricts access with NTFS permissions on Windows and owner-only permissions on Ubuntu. Run the CLI and server as the same user with the same data directory.

### Windows desktop app

The native Windows app uses WPF for all four management tabs and connects directly to the same Hub API as the web dashboard. It does not require WebView2.

Once [the desktop app is installed](docs/desktop.md), double-click **AI Account Hub**. **이 PC** starts the local Hub automatically. **SSH 연결** opens a remote Hub. Each machine keeps its own accounts and model settings. The labels below match the Korean interface.

- **계정 전송 → 신규 계정** copies file-based Codex and Claude logins from Windows to the SSH server. Switch on **인증 정보 복사** to include selected API keys. Copied keys start disabled on the server. [Transfer precautions](docs/desktop.md#계정-전송)
- **계정 전송 → 기존 계정 설정** copies routing order and saved model and effort defaults in either direction for services with matching accounts. Credentials and enabled states stay in place. [Copy settings](docs/desktop.md#기존-계정-설정)
- **계정 추가 → API 키 → 직접 입력** saves a key. Use **계정 관리** to replace or delete a key or remove an account registration. [What gets deleted](docs/operations.md#계정-삭제)
- **계정 추가 → 로컬 모델** registers a model from an OpenAI-compatible server on the same machine. You can register several models from one server. [Local models](#local-models)

The dashboard, account CLI, stdio server and Streamable HTTP server are all included. Hub runs independently of the previous account manager and router.

## Connect an MCP client

For stdio, set the command to `node` and pass the absolute path to `bin/ai-account-hub.js` followed by `mcp`. For example, in a Codex profile’s `config.toml`, replace the example path with your checkout.

```toml
[mcp_servers.account-hub]
command = "node"
args = ["C:/src/ai-account-hub/bin/ai-account-hub.js", "mcp"]
tool_timeout_sec = 1800
```

For Streamable HTTP, `node bin/ai-account-hub.js serve` starts the dashboard and `http://127.0.0.1:4765/mcp`. Run `node bin/ai-account-hub.js token mcp` to obtain the Bearer token. The Ubuntu installer defaults to port 4766. Replace `hub-host` with your SSH alias in `ssh -N -L 127.0.0.1:4766:127.0.0.1:4766 hub-host` to forward it locally.

Hub reads local files from the `exchange` directory in its data folder and from `AI_HUB_WORKSPACES`. Separate roots with a semicolon on Windows or a colon on Linux. Stdio also includes the working directory. HTTP rejects custom tmux launch commands and folder trust approvals. Project agents follow the [command setting on the Hub host](docs/chat.md#where-commands-run). The managed server uses one state directory. Only trusted stdio clients can opt into custom tmux commands with `AI_HUB_ALLOW_COMMANDS=1`.

Use `hub_accounts` to see account IDs and explicit routing orders. The [17 compatible router tools](docs/router.md) are also available. The standalone executable and its default permissions apply to compatibility mode only. Managed Hub restricts execution per provider. To call a tool once with the MCP schema, pipe one JSON object to `node bin/ai-account-hub.js call TOOL`.

### Install the skills

Run this from the project root **on the machine running your chat client**. Use the parent directory your client searches for skills. This example works in PowerShell and Bash for clients that read `~/.agents/skills`.

```shell
node scripts/install-skills.js --target "$HOME/.agents/skills"
```

Restart the client or refresh its skills. Run the same command after an update. The installer manages only the six Hub skills and leaves built-in skills such as `imagegen` alone. Clients that support MCP resources can also read the instructions directly from Hub. [Installation and resource paths](docs/skills.md)

## How skills choose tools

A skill first checks whether the current model and the available tool come from the same provider and can handle the entire request. If they can, it uses the current login. Otherwise, it looks for a suitable Hub route before starting work. Say **“via Hub MCP”** or **“use my Hub account order”** to go straight to Hub. Direct MCP calls always run on Hub.

**A direct request is enough.** The skills proceed with the requested outputs using eligible logins, API keys and configured fallback without asking again just because usage may cost money. You can say “login only”, “no uploads” or set a budget. If a submission is uncertain, the skill checks the original job before doing anything else. Your client may have its own tool permissions.

For example, in Antigravity with Gemini, `$hub-imagegen` prefers the built-in Nano Banana tool. Asking for GPT sends the job to OpenAI through Hub. Asking for “Gemini via Hub MCP” uses an Antigravity account registered in Hub.

Asking for “both Muse and Grok” or “one image each from GPT and Nano Banana” creates two independent jobs. Each may incur a charge. If one fails, the other result is still available.

## Get a second opinion from Codex, Claude, Gemini or a local model

Ask your assistant to **review a change with Claude and Gemini, then ask each about its findings without running shell commands**. Hub keeps each conversation separate. You can follow up on a finding without copying the whole discussion back into a new prompt.

On Windows and Ubuntu, `llm_chat` supports **Codex, Claude, Gemini, Grok, Muse Code and local models**. It needs no terminal or project trust prompt. Hub sends the selected files to the chosen provider. A local vision model can also inspect images attached to that turn.

For example, ask Grok to review two files, then ask which issue to fix first. Hub keeps the conversation in memory and resends the text to the same account on each Grok or Muse follow-up. Use a new chat for an independent review. [See how Hub restricts each CLI](docs/chat.md).

| Task | What the assistant passes to `llm_chat` |
| --- | --- |
| Discuss a design | `markdown` and a provider such as `claude` or `agy` |
| Review code | `files` with the paths of the text files to read |
| Edit one file | `editPath` with an existing file, plus optional read-only `files` |
| Follow up | The same provider and the returned `sessionId` |

The first turn fixes the account, model, reasoning effort and mode. The session ends after 15 idle minutes, on cancellation or when the Hub process exits. [See examples, limits and recovery steps](docs/chat.md). Use `llm_tmux_ask` for interactive work that needs a terminal.

## Give an agent a project and Hub tools

Ask Claude, Codex, Gemini, Grok, Muse Code or a local model with tool calling to **watch a gameplay clip, create a sound effect and run the project's tests**. Choose `permissions: "workspace"` and supply the absolute path of a permitted project on the Hub host. For example, call `llm_headless_ask` with the following arguments.

```json
{
  "provider": "claude",
  "permissions": "workspace",
  "cwd": "D:/projects/my-game",
  "markdown": "Find the gameplay clip in the project. Make a short sound for the first impact and save the cue time and sound path in cues.md."
}
```

The agent can list the project, read and write text files, run commands, consult the Hub skills, check accounts and use media and status tools. Workspace agents cannot call `llm_*` tools. Run [X search](docs/router.md#x-search) from the parent client. Requested media uses your configured routes and can incur charges.

**Project commands run on the computer serving Hub.** New installations use a sandbox. On a trusted machine the owner can [enable host execution once](docs/chat.md#where-commands-run) for browser, Blender and network tests. This gives project commands access to that user's other files, credentials and network. Restricted chat and internal media jobs keep their permissions.

For a continuing local session, use `llm_chat` with the same workspace settings. For CLI sessions, repeat the same `permissions` and `cwd` on `llm_tmux_start`, `llm_tmux_send` and `llm_tmux_ask`. The default `scoped` follows each CLI's own access rules. For a review without shell access, choose a provider that supports `llm_chat`. [See command requirements and how to recover a blocked turn](docs/chat.md#project-agents).

## Local models

Start an OpenAI-compatible model server on the machine running Hub. In **모델 · CLI → 로컬 모델**, add or edit a model. Enter a base URL such as `http://localhost:8000/v1`, fetch the list and select a model ID. Adjust the port and ID for your server. You can also enter the ID manually while the server is offline.

- The server must support `GET /v1/models` and `POST /v1/chat/completions` without authentication. **모델 확인** checks the catalog and any reported load state without starting a chat.
- `localhost` resolves only to IPv4 or IPv6 loopback. Use `127.0.0.1` or `[::1]` to pin the address. Hub rejects HTTP and HTTPS redirects. When managing Ubuntu over SSH, the URL refers to Ubuntu. Account transfers skip local models.
- Give a long ID a short **모델 호출명** such as `writer`. Pass either the exact ID or the case-insensitive shortcut as `model` in `llm_chat` or `llm_headless_ask`. MCP clients can see this shortcut. Your private display name stays private.
- **호출 순서 → 로컬 모델** controls which connections are eligible and which server to try first for the same model. An explicit `account` pins one connection. Hub never substitutes a different model or repeats a submitted request. Follow-ups stay on the original connection.
- **Automatic selection requires a confirmed load.** Omit both fields to use the one eligible model reported as `loaded`. If several are loaded, specify one. Use `hub_accounts` with `{"checkLocal":true}` for a live check. If the server reports an unloaded model, Hub asks you to load it yourself. If the server only lists IDs (`listed`), you must name the model or connection explicitly. That server may load on demand.
- If the server offers both a shared ID and device-specific IDs, register the shared ID to use whichever copy of the same model is ready. Register a device ID to use only that device. Hub never guesses a different ID by removing a suffix.
- Set reasoning effort per account in **계정 추가** or **모델 관리**. **서버 기본값** omits `reasoning_effort` and preserves the behavior of existing registrations. Hub displays the choices and default when `/v1/models` returns `reasoning_efforts` and `default_reasoning_effort`. Otherwise, check what your server supports.
- Override effort for one `llm_headless_ask` call with `"effort":"high"`. Hub checks the request first, then the selected account’s setting, then the server default. The server can change or reject the value. `requestedEffort` shows what Hub sent. `appliedEffort` shows what the server reported in `x-local-llm-reasoning-effort`, when available.

To register a local model from the terminal, replace the URL and model ID below. Optionally append `--effort high` to the registration command.

```shell
node bin/ai-account-hub.js add local local-01 --base-url http://localhost:8000/v1 --model example-model --model-alias writer
node bin/ai-account-hub.js probe local-01
```

Use `llm_chat` with `"provider": "local"` to continue a conversation by `sessionId`. Hub retains text in memory and sends images only on the turn that attaches them. Attach an image again to ask the model to inspect it again.

Each `llm_headless_ask` call starts a fresh conversation. Try these MCP arguments.

```json
{"provider":"local","model":"writer","markdown":"What is 17 plus 26? Reply with just the number."}
```

**To ask a local vision model about a screenshot**, attach it in `images` on the same call as `markdown` or `inputPath`. A path in the prompt alone sends only text. For example, to compare two versions of a screen, replace the paths with files in a permitted workspace or Hub’s `exchange` directory.

```json
{"provider":"local","account":"local-01","markdown":"Which labels overlap in the second screenshot compared with the first?","images":["D:/work/before.png","D:/work/after.png"]}
```

Hub sends the original files in order to the local Chat Completions server as `image_url` data URLs. Use 1–16 PNG, JPEG or WebP files on the Hub host, up to 32 MiB combined. The server and model must support image input. If any file fails validation or the server rejects the request, Hub stops without retrying as text. The reply and `llm_requests` show `imageCount` (zero for text). This records attachments and cannot confirm how the model interpreted them.

Hub omits `max_tokens` by default. Server and model limits still apply. A response with `finish_reason=length` raises `LOCAL_RESPONSE_TRUNCATED`. Check the error’s `details` or `llm_requests` for `maxTokens` (`null` if omitted), requested effort and any reported effort or token counts. Hub discards the partial response, skips tool execution and does not retry automatically.

**To give the model a project**, pass `permissions: "workspace"`, the absolute project `cwd` and a task to `llm_headless_ask` or `llm_chat`. The model can find files, choose [Hub skills](docs/skills.md) and use the same project tools as the CLI agents. For example, this request works without naming a file or tool.

```json
{"provider":"local","permissions":"workspace","cwd":"D:/work/game","markdown":"Find the door animation in the recordings folder. Does the door sound match the movement? Write your findings to timing.md."}
```

Ordinary local chat has no tools. In a workspace, requested media jobs can send files to configured providers and consume quota. Set `hubMedia: false` to exclude those tools. Repeat your access settings on each follow-up. Check `toolSummary` and `toolCalls` for completed work before retrying. [Project access and local agent limits](docs/chat.md#local-workspace-tools)

Local project agents can correct invalid tool arguments during the turn. If a long task returns `paused`, check the receipts and send the next instruction with the same `llm_chat` session ID. [How to continue an interrupted project](docs/chat.md#continuing-an-interrupted-project)

You can ask a local agent to read a long file, find a phrase in a log or check specific lines. Hub sizes each read to the available space and flags gaps in a requested read with `incompleteReads`. [Reading project files](docs/chat.md#local-workspace-tools)

## Accounts and routing

Open **계정 관리** on an account row to edit the display name and call ID, then select **이름 저장**. Hub also shows the login email when available.

- **표시 이름** is a label for the dashboard, such as “Work” or “Personal”.
- **호출 ID** is the identifier used by the CLI and the MCP `account` argument. Hub suggests an available ID such as `codex-01`. If you rename `codex-local` to `codex-home`, both IDs continue to point to the same account. The old ID stays reserved. Logins, sessions and routing order stay intact.

In **호출 순서**, choose a service and task. Drag the handles or use **↑** and **↓**, then select **변경한 순서 저장**. **제외** removes an account from that task only. **추가** puts it back.

Remove every account and choose **모두 제외하고 저장** to stop automatic selection for that task. Explicitly selected accounts and active sessions still work. Choose **기본 순서로 복원** and save to restore priority-based routing.

For a second login, choose **계정 추가 → 새 로그인 전용 프로필**, then **로그인 · 관리**. Existing accounts offer login, re-login and logout under **계정 관리**. Signing out of **기본 CLI** affects other apps sharing that login. To pause an account in Hub, turn off **사용 중**. [Login instructions](docs/operations.md#로그인-관리)

```shell
node bin/ai-account-hub.js add codex codex-02 --priority 10
node bin/ai-account-hub.js login codex-02 --device
node bin/ai-account-hub.js route codex analysis codex-02 codex-local
node bin/ai-account-hub.js route codex sound codex-02 codex-local
node bin/ai-account-hub.js add codex openai-api --key-ref HUB_KEY_OPENAI
node bin/ai-account-hub.js route codex image openai-api codex-02 codex-local
node bin/ai-account-hub.js accounts
node bin/ai-account-hub.js status
```

- You can register multiple profiles for `codex`, `claude`, `antigravity`, `grok` and `muse`. The CLI supports `login ID [--device]`, `relogin ID [--device]` and `logout ID`. Re-login signs out first. Cancelling midway leaves you signed out.
- Set separate routes for `chat`, `analysis`, `image`, `video`, `sound` and `search` in the dashboard or with `route`. An explicit route uses only its listed accounts. The default favors lower priority numbers, then logins on a tie, then original registration IDs within a billing method. To mix logins and API keys for supported tasks, list them explicitly. Hub video analysis and sound generation accept only Codex logins.
- Use `enable ID`, `disable ID` and `priority ID N` to manage accounts. The `account` argument pins a call to one account. Each tmux session stays with its starting account. Avoid reusing a profile directory for a different person.
- Keys entered directly are stored **in plaintext** under `.private` in the Hub data directory, with access restricted to the OS user. You can also register a `HUB_KEY_*` environment variable by name. Finding a key or login file does not confirm remote authentication. Hub tracks requests locally. Check the provider for actual charges and remaining quota.
- Profiles separate login settings. They cannot isolate untrusted code running as the same OS user. Use only trusted local users and MCP clients.

## Models and CLI updates

Open **모델 · CLI** at the top or beside an account group. These settings apply to all accounts on the connected Hub. Windows and Ubuntu save them independently.

- **업데이트 확인** compares the installed CLI version with the latest one. **전체 업데이트 확인** checks all five services. If the installation method supports updates, finish active jobs, choose **업데이트** and confirm. Hub reads the installed version again afterward.
- **기능별 기본값** lets you choose models and reasoning effort separately for chat, video analysis, image generation and editing, video generation and X search. **기본값 저장** applies defaults to omitted fields on new requests. Existing conversations keep their settings. To reset, choose **기본 설정으로 복원** and save.
- For Codex, **이미지 · 로그인** selects the model that calls the image tool. **이미지 · API 키** selects the GPT Image version for the Images API and has no reasoning effort setting. Antigravity selects the Gemini model that calls its built-in image tool. It cannot pin a Nano Banana version. Model settings leave billing and routing unchanged. **영상 분석** supports `gpt-6.3-astra` and its supported effort levels.
- **모델 목록 갱신** queries the installed CLIs and available keys. Newly discovered versions leave your saved choice unchanged. [Model discovery and update scope](docs/operations.md#모델과-cli-관리)

## Listen to audio files

Ask [`$hub-audio-understanding`](skills/hub-audio-understanding/SKILL.md) to compare takes, describe a sound effect, or explain how a piece of background music develops. No video is needed. For example, “Listen to the three lines without reading the script. Where does the actor start to sound uncertain?” For picture and sound together, use video understanding.

Share the scene when you want a fit check. “She finally found her friend. Does she sound relieved?” The listener checks the brief against audible details and describes a closer interpretation if it differs. Ask for a blind listen to withhold the script and creative direction. You can compare those impressions with the brief later without sending the audio again.

By default, the answer includes approximate times for the most useful changes, such as a shift in delivery or the arrival of percussion. Ask for a detailed breakdown (`timeline: "detailed"`) or just an overall impression (`"off"`). Times follow each original recording even when you select an excerpt. The listening model estimates these cues in the same request.

Hub MCP exposes `audio_understand` for up to 24 ordered recordings or intervals. It uses a Codex login with GPT-6.3 Astra by default. Request Gemini to use Neon via Antigravity. Each provider has its own **Audio analysis** order and effort. The selected audio and question go to that provider. The login route works without an API key or a media plugin. Install FFmpeg for compressed formats and long previews. Check per-file observations and any missing ranges before ranking. [Inputs and recovery](docs/media.md#오디오-분석)

## Sound effects, ambience and music

Try asking [`$hub-soundgen`](skills/hub-soundgen/SKILL.md) for “40 seconds of instrumental music for exploring a dark dungeon.” GPT uses the current login when the official Sound tool is available. With a model such as DeepSeek, a tool-enabled client can send the request through Hub MCP. OpenAI Sound generates the audio.

You can also make crowd ambience such as distant chatter at a theme park or cheers from the stands. The skill covers nonverbal sound and instrumental music. It excludes spoken dialogue.

For Hub, enable the Sound plugin on your Codex login and set **호출 순서 → Codex → 사운드 생성**. If the connection drops, check `sound_status` on the same Hub. [Sound requests and results](docs/media.md#사운드-생성)

[Extending a recording](docs/media.md#기존-녹음-이어-만들기) requires a client on the original Hub machine that can transfer the file to the official Sound tool. A standard MCP connection alone cannot complete that step.

## Video generation

[`$hub-videogen`](skills/hub-videogen/SKILL.md) supports the built-in video tools in Muse and Grok. On Hub, `video_generate` tries Muse first. It switches to Grok only if no account is available or Hub can confirm the job was never submitted. After a timeout or an uncertain submission, check the original service. For Hub jobs, use `video_status`. [First, middle and last frame examples](docs/media.md#영상-생성)

## Video understanding and image generation

[`$hub-video-understanding`](skills/hub-video-understanding/SKILL.md) prefers the current provider’s own video tool when it can inspect the requested footage and audio. **Hub MCP’s `video_understand` requires a Codex login.** It uses the Video Understanding plugin’s `video_view` for picture and sound. In `metadata` mode, `get_metadata` reports only the duration, resolution, frame rate and presence of an audio track. Set [account order](docs/operations.md#영상-분석-계정-선택) under **호출 순서 → Codex → 영상 분석**.

Ask for an overview, a scene, a time range or a comparison of two clips. Set `audio:true` for dialogue, music or effects. Audio boundaries are estimates. Supply an `idempotencyKey` per job. After a disconnect, check `analysis_status`. It can also retrieve older analyses. [Analysis examples](docs/media.md#codex-video-understanding)

[`$hub-imagegen`](skills/hub-imagegen/SKILL.md) installs alongside the original `imagegen` skill. For Hub MCP, pass `referenceImages` to `image_generate`. For `image_edit`, put the original first in `images`.

- **OpenAI is the Hub default.** Omitting `provider` uses the `route codex image` order. The OpenAI Images API also supports edit masks.
- Ask for **“Nano Banana via Hub MCP”** to send `provider: "gemini"`. Hub uses signed-in Antigravity (`agy`) accounts in `route antigravity image` order. It never falls back to a Google API key or OpenAI.
- Ask **“Use Gemini via Hub MCP to separate the fringe and the chest ornament.”** The skill requests a transparent PNG for each part in a separate `image_edit` job using the same source. Overlay each result on the original to check alignment and hidden areas. [Examples and checks](docs/media.md#gemini와-나노바나나)

## Muse Code keyframes and continuations

`llm_muse_video` accepts the original prompt and `referenceImages` format. Following [Meta’s Muse Video 2 keyframe guide](https://dev.meta.ai/docs/skills/muse-video-2-guide.md), you can describe the first, middle and last frames in order. Treat timing and composition as directions. Exact frame matches are not guaranteed.

> Open directly on @Image1 … reaching the state in @Image2 around 5 seconds … ending on @Image3

```json
{
  "prompt": "Open directly on @Image1 with the door closed, reaching the state in @Image2 around 5 seconds as the door swings open, ending on @Image3.",
  "durationSeconds": 8,
  "referenceImages": [
    {"path": "/srv/frames/closed.png", "role": "First frame"},
    {"path": "/srv/frames/half-open.png", "role": "State at about 5 seconds"},
    {"path": "/srv/frames/open.png", "role": "Last frame"}
  ],
  "idempotencyKey": "door-shot-01"
}
```

To continue a video, optionally pass `"previous_video":{"path":"/srv/frames/previous.mp4"}` or `"previous_video":{"id":"VIDEO_ID"}`. These map to Muse Code’s `previous_video_path` and `previous_video_id`. Availability depends on the CLI and subscription.

For video jobs, Hub uses a dedicated session ID and checks the tool call, execution, completion and result ID in the local `muse export --session` log. It deletes the raw export after inspection. The provider CLI may retain its own session history. The result, `llm_video_status` and local job record show the submitted tool arguments in `submission.prompt` and `submission.imageOrder`. Hub cannot see further changes inside the service. If evidence is missing or ambiguous, Hub reports `verified:false`, null values and a reason. It does not rely on the agent’s description of the call. The general `llm_requests` list omits prompts.

For each billable job, use a unique `idempotencyKey` and keep it for status checks. If the status is `unknown` after a timeout or lost output, check the provider’s history before submitting anything else. Never reuse a key for another job, even after files expire.

Hub’s `video_generate` requires an `idempotencyKey`. The compatibility tools `llm_muse_video` and `llm_grok_video` can reuse a matching request when you omit the key, including pending, completed and uncertain submissions. Supply a new key only when you intend to generate another video from the same input. The standalone legacy router requires an explicit key.

## Further reading

The detailed guides below are in Korean.

| Guide | Covers |
| --- | --- |
| [Windows desktop app](docs/desktop.md) | Installation, automatic startup, SSH connections and local preferences |
| [Installation and operations](docs/operations.md) | Windows, Ubuntu user services, SSH, profiles and API keys |
| [Media tools](docs/media.md) | Sound, video, image editing, references and job recovery |
| [Skill guide](docs/skills.md) | Native tools, Hub MCP, examples, installation and updates |
| [Router compatibility](docs/router.md) | The 17 original tools, tmux, headless calls, Grok, Muse and X search |
| [Verification notes](docs/verification.md) | Tests on both operating systems, paid requests, independent reviews and limitations |

[Back to top](#ai-account-hub) · [한국어](#한국어)

---

## 한국어

[English](#ai-account-hub) · **한국어**　|　[스킬 목록](#기본-제공-스킬) · [빠른 시작](#빠른-시작) · [MCP 연결](#mcp)

AI Account Hub는 **지금 쓰는 대화창에서 여러 AI에게 일을 나눠 맡길 수 있도록** 내 AI 계정과 도구를 연결해 주는 개인용 앱입니다.

예를 들어 Codex에서 코드를 작성하다가 이렇게 부탁할 수 있습니다.

> 방금 바꾼 코드를 Claude와 Gemini에게 각각 검토받아 줘. 둘 다 지적한 문제부터 정리하고, 의견이 갈린 부분도 알려 줘.

Codex가 검토할 내용을 골라 Hub를 통해 두 모델에 각각 보내고, 돌아온 답변을 비교해 같은 대화에서 알려 줍니다. 직접 세 앱을 오가며 코드와 답변을 복사할 필요가 없습니다.

## 기본 제공 스킬

스킬은 AI가 참고 자료를 활용하고 결과를 확인할 때 읽는 작업 안내서입니다. 아래 여섯 스킬은 현재 대화에서 요청을 모두 처리할 수 있는 같은 공급자의 도구를 우선합니다. 허브에 등록한 계정을 쓰려면 **“Hub MCP로”**라고 덧붙이세요.

| 스킬 | 할 수 있는 일 | 이렇게 부탁해 보세요 |
| --- | --- | --- |
| [`$hub-imagegen`](skills/hub-imagegen/SKILL.md) | OpenAI와 Gemini(나노바나나)로 이미지 생성·편집 | “이 캐릭터를 GPT와 나노바나나로 한 장씩 그려 줘.” |
| [`$hub-videogen`](skills/hub-videogen/SKILL.md) | Muse·Grok으로 영상 생성, Muse로 기존 영상 이어 만들기 | “이 사진을 첫 장면으로 써서 열차가 역을 떠나는 6초짜리 영상을 만들어 줘.” |
| [`$hub-audio-understanding`](skills/hub-audio-understanding/SKILL.md) | 대사 연기, 효과음, 환경음, 배경음악과 믹스를 듣고 여러 파일 비교 | “두 타격음 중 어느 쪽이 더 묵직해? 잔향이 다음 동작을 가릴까?” |
| [`$hub-video-understanding`](skills/hub-video-understanding/SKILL.md) | 영상과 소리 분석, 시점 찾기, 두 영상 비교. Hub에서는 Codex로 분석 | “이 게임 녹화에서 화면과 소리가 처음 어긋나는 시점을 찾아 줘.” |
| [`$hub-soundgen`](skills/hub-soundgen/SKILL.md) | OpenAI Sound로 효과음·환경음·연주곡 생성 | “금화가 돌바닥에 튀는 짧은 효과음을 만들어 줘.” |
| [`$hub-x-search`](skills/hub-x-search/SKILL.md) | Grok으로 X(트위터) 공개 게시물 검색, 반응 비교, 원문과 첨부 자료 확인 | “NASA가 X에 올린 최근 아르테미스 소식을 날짜와 원문 링크까지 정리해 줘.” |

도구를 쓸 수 있는 로컬 모델에도 프로젝트 폴더와 같은 요청을 전달할 수 있습니다. 모델이 녹화 파일을 찾아 적절한 Hub 스킬을 읽고 분석 결과를 토대로 버그를 조사합니다. [로컬 모델](#로컬-모델) · [스킬이 도구를 고르는 방식](#hub-스킬-사용하기) · [스킬 설치](#스킬-설치)

**어떤 계정을 먼저 쓸지도 매번 설명할 필요가 없습니다.** Codex 계정이 두 개라면 대화는 `1번 → 2번`, 영상 분석은 `2번 → 1번` 순으로 정해 둘 수 있습니다. 영상 분석을 시작하기 전에 2번의 사용 한도가 소진된 것으로 확인되면, 사용 가능한 1번 계정으로 넘어갑니다.

Hub는 내 Windows PC나 Ubuntu 서버에서 실행됩니다. 대화하는 앱은 외부 도구 연결(MCP)을 지원해야 합니다. 다른 AI에 맡긴 내용은 해당 서비스로 전송되며, 계정의 사용 한도가 차감되거나 비용이 발생할 수 있습니다.

## 더 알아보기

| 바로가기 | 내용 |
| --- | --- |
| [Windows 데스크톱 앱](docs/desktop.md) | 아이콘으로 실행, 로컬 허브 자동 시작, SSH 서버 연결과 개인 설정 |
| [설치와 운영](docs/operations.md) | Windows 실행, Ubuntu 사용자 서비스, SSH, 프로필과 API 키 |
| [미디어 도구](docs/media.md) | 사운드 생성, 영상 생성·분석, 이미지 생성·편집, 참고 이미지 지정과 작업 복구 |
| [스킬 사용 설명서](docs/skills.md) | 네이티브 자동 선택, Hub MCP 지정, 요청 예시와 설치·업데이트 |
| [기존 라우터](docs/router.md) | 호환 도구 17개, tmux, headless, Grok·Muse·X 검색 |
| [검증 기록](docs/verification.md) | 두 OS의 테스트, 실제 과금 요청, 독립 코드 검토와 제한 |

## 빠른 시작

Windows 앱은 계정, 호출 순서, 모델·CLI, 최근 활동을 WPF로 표시합니다. WebView2 설치 없이 사용할 수 있고, 기존 브라우저 화면과 같은 Hub API에 연결합니다.

Windows 데스크톱 앱을 설치했다면 **AI Account Hub** 아이콘을 더블클릭하세요. **이 PC**는 로컬 허브를 자동으로 시작하고, **SSH 연결**은 원격 서버의 허브를 엽니다. 두 환경의 계정과 모델 설정은 각각 유지됩니다. [앱 설치와 연결 설정](docs/desktop.md)

- **계정 전송 → 신규 계정**에서 Codex와 Claude의 파일 로그인 및 개별 선택한 API 키를 Windows에서 SSH 서버로 복사합니다. 키를 복사하려면 **인증 정보 복사**를 켜세요. 서버에서 복사된 키는 처음에 꺼져 있습니다. [전송 방법과 동시 사용 주의사항](docs/desktop.md#계정-전송)
- **계정 전송 → 기존 계정 설정**에서 양쪽의 계정 구성이 같은 서비스를 골라 호출 순서와 저장한 모델·추론 강도를 어느 방향으로든 복사할 수 있습니다. 인증 정보와 계정의 켜짐·꺼짐 상태는 유지됩니다. [설정만 복사하는 방법](docs/desktop.md#기존-계정-설정)
- **계정 추가 → API 키 → 직접 입력**에서 키를 저장합니다. **계정 관리**에서는 키 교체와 삭제, 계정 등록 삭제를 할 수 있습니다. [저장 위치와 삭제 범위](docs/operations.md#계정-삭제)
- **계정 추가 → 로컬 모델**에서 이 기기의 OpenAI 호환 서버 주소를 입력한 뒤 모델을 선택합니다. 같은 서버에 있는 여러 모델을 각각 등록할 수 있습니다. [로컬 모델 설정과 MCP 호출](#로컬-모델)

### 직접 설치하고 실행하기

Windows와 Ubuntu Server에서 한 명의 운영체제 사용자가 쓰는 로컬 앱입니다. Node.js 22.13 이상이 필요하며, 로그인 방식으로 사용할 서비스의 CLI를 설치합니다. Hub에서 영상 분석과 사운드 생성을 쓰려면 Codex CLI와 ChatGPT 로그인이 필요합니다. OpenAI API 키로 이미지 생성·편집만 사용한다면 Codex CLI 없이 실행할 수 있습니다.

저장소에는 관리 화면, 계정 CLI, stdio 및 Streamable HTTP MCP 서버가 함께 들어 있습니다. 이전 계정 관리 프로그램이나 별도 라우터 프로세스 없이 터미널에서 바로 실행할 수 있습니다.

```shell
npm ci --ignore-scripts
node bin/ai-account-hub.js init --adopt
node bin/ai-account-hub.js probe
node bin/ai-account-hub.js serve
```

[로컬 관리 화면](http://127.0.0.1:4765/)을 열면 바로 계정과 호출 순서를 관리할 수 있습니다. v0.5.1부터 Windows와 Ubuntu 모두 브라우저에서 관리 키를 입력할 필요가 없습니다. HTTP MCP에는 별도의 MCP 키가 필요합니다.

**혼자 사용하는 신뢰할 수 있는 컴퓨터에서만 실행하세요.** 서버는 `127.0.0.1`에서만 연결을 받고 브라우저 요청의 출처를 검사합니다. 로컬 포트에 접근할 수 있는 다른 사용자나 프로그램도 설정을 바꿀 수 있습니다. 관리 화면을 LAN이나 인터넷에 공개하지 마세요. Ubuntu에는 [SSH 터널](docs/desktop.md#ssh-연결)로 연결합니다.

`--adopt`는 현재 OS 사용자의 표준 CLI 로그인 경로를 공급자당 하나씩 등록합니다. API 키 계정은 별도 등록합니다. 별도 프로필에서 실행 중인 셸의 `CODEX_HOME` 등은 상속하지 않습니다. 각 CLI가 자체 인증 파일을 관리합니다. 로그인 문제가 생기면 해당 ID로 로그인한 뒤 다시 검사합니다.

기본 저장소는 `~/.local/state/ai-account-hub`입니다. `AI_HUB_HOME` 또는 `--home`으로 전용 디렉터리를 정할 수 있습니다. 기존 문서 폴더나 저장소 루트를 지정하지 마세요. Windows는 전용 로컬 NTFS 폴더의 ACL을 제한하고 Ubuntu는 소유자 전용 디렉터리를 사용합니다. CLI와 서버는 같은 사용자, 같은 설정 경로에서 실행합니다.

## Codex, Claude, Gemini, 로컬 모델에 검토 맡기기

**“이 변경을 Claude와 Gemini에게 각각 검토받고, 셸 명령 없이 각자 지적한 부분을 한 번 더 물어봐 줘.”** 이렇게 요청하면 두 모델은 각자의 대화에서 검토를 이어갈 수 있습니다. 처음부터 다시 설명할 필요가 없습니다.

Windows와 Ubuntu에서 `llm_chat`으로 **Codex, Claude, Gemini, Grok, Muse Code, 로컬 모델**에 검토를 맡길 수 있습니다. 터미널을 열거나 프로젝트 폴더를 신뢰할 필요가 없습니다. 선택한 서비스에 지정한 파일 내용이 전달됩니다. 이미지를 볼 수 있는 로컬 모델에는 해당 질문에 그림도 첨부할 수 있습니다.

예를 들어 Grok에 파일 두 개를 검토시킨 뒤 어떤 문제부터 고칠지 이어서 물어볼 수 있습니다. Grok과 Muse Code에서는 Hub가 대화 내용을 메모리에 보관하고 후속 질문마다 같은 계정에 이전 내용을 함께 보냅니다. 독립적인 검토가 필요하면 새 대화로 시작하세요. [프로바이더별 권한 제한 방식](docs/chat.md)도 확인할 수 있습니다.

| 요청 | AI가 `llm_chat`에 전달하는 정보 |
| --- | --- |
| 설계 자문 | 질문과 공급자 이름(`claude`, `agy` 등) |
| 코드 검토 | 읽을 텍스트 파일 목록인 `files` |
| 파일 한 개 수정 | 기존 파일을 지정하는 `editPath`와 필요한 경우 읽기 전용 참고 파일 |
| 후속 질문 | 같은 공급자 이름과 앞서 받은 `sessionId` |

처음 선택한 계정, 모델, 추론 강도, 작업 모드는 대화가 끝날 때까지 유지됩니다. 15분 동안 사용하지 않거나, 요청을 취소하거나, Hub 프로세스가 종료되면 대화가 끝납니다. 셸이 필요한 개발 작업에는 기존 `llm_tmux_ask`를 사용합니다. [사용 예시와 복구 방법](docs/chat.md)을 참고하세요.

## 에이전트에 프로젝트 작업과 Hub 도구 맡기기

Claude, Codex, Gemini, Grok, Muse Code와 도구 호출을 지원하는 로컬 모델에 **게임 영상을 보고 충돌 시점에 맞는 효과음을 만든 뒤 프로젝트 테스트까지 실행해 달라**고 할 수 있습니다. `permissions`를 `workspace`로 지정하고 Hub가 실행되는 컴퓨터에서 접근 가능한 프로젝트의 절대 경로를 `cwd`에 넣습니다. 다음은 `llm_headless_ask` 호출 예시입니다.

```json
{
  "provider": "claude",
  "permissions": "workspace",
  "cwd": "D:/projects/my-game",
  "markdown": "프로젝트 안에서 게임 플레이 영상을 찾아 첫 충돌에 쓸 짧은 효과음을 만들고, 재생 시점과 소리 파일 경로를 cues.md에 적어 줘."
}
```

모든 에이전트가 프로젝트의 폴더 목록을 확인하고 텍스트 파일을 읽고 쓰며 명령을 실행할 수 있습니다. Hub 스킬을 읽고 계정 조회, 미디어 생성·분석, 상태 조회를 직접 사용합니다. 작업공간 에이전트에는 `llm_*` 도구가 없으므로 [X 검색](docs/router.md#x-search)은 상위 클라이언트에서 실행하세요. 미디어 작업에는 설정된 계정이 쓰이며 비용이 발생할 수 있습니다.

**명령은 Hub가 실행되는 컴퓨터에서 돌아갑니다.** 처음 설치하면 명령을 격리합니다. 신뢰하는 개인용 컴퓨터는 [호스트에서 직접 실행하도록 한 번 설정](docs/chat.md#where-commands-run)하면 브라우저, Blender, 네트워크 테스트에 설치된 프로그램을 쓸 수 있습니다. 프로젝트 명령이 같은 사용자의 다른 파일, 저장된 로그인 정보와 네트워크에도 접근할 수 있습니다. 제한 대화와 내부 미디어 작업 권한은 그대로입니다.

로컬 모델과 대화를 이어갈 때는 같은 작업 권한과 폴더를 지정해 `llm_chat`을 씁니다. CLI 모델의 경우 `llm_tmux_start`, `llm_tmux_send`, `llm_tmux_ask`에 같은 `permissions`와 `cwd`를 계속 넣습니다. 기본값 `scoped`에서는 각 CLI의 접근 규칙이 적용됩니다. 셸을 금지한 검토에는 `llm_chat`을 지원하는 프로바이더를 선택하세요. [명령 실행 조건과 거부된 작업 확인 방법](docs/chat.md#project-agents)을 참고하세요.

## 로컬 모델

Hub가 실행 중인 기기에서 OpenAI 호환 모델 서버를 시작하세요. **모델 · CLI → 로컬 모델**에서 등록 목록을 확인하고 모델을 추가하거나 편집할 수 있습니다. **계정 → 계정 추가 → 로컬 모델**에서도 등록할 수 있습니다. `http://localhost:8000/v1` 같은 Base URL을 입력한 뒤 모델 목록을 불러오고 Model ID를 선택하세요. 포트와 모델 ID는 사용 중인 서버에 맞게 지정하세요. 서버가 꺼져 있으면 ID를 직접 입력해 미리 저장할 수 있습니다.

- 서버는 로그인이나 API 키 없이 `GET /v1/models`와 `POST /v1/chat/completions`를 지원해야 합니다. **모델 확인**은 대화를 시작하지 않고 모델 목록과 서버가 제공하는 로딩 상태를 확인합니다.
- `localhost`는 IPv4와 IPv6 루프백만 사용합니다. 주소를 고정하려면 `127.0.0.1`이나 `[::1]`을 입력하세요. HTTP와 HTTPS 모두 리디렉션을 거부합니다. SSH로 Ubuntu를 관리할 때 주소는 Ubuntu 기준입니다. 로컬 설정은 계정 전송에서 제외됩니다.
- 긴 ID에는 `작가`처럼 짧은 **모델 호출명**을 붙일 수 있습니다. `llm_chat`과 `llm_headless_ask`의 `model`에 정확한 ID 또는 호출명을 넣으세요. 호출명은 영문 대소문자를 구분하지 않고 MCP에 공개됩니다. 개인용 표시 이름은 공개되지 않습니다.
- **호출 순서 → 로컬 모델**에서 자동 선택에 포함할 연결을 정하고, 같은 모델을 제공하는 서버끼리 우선순위를 설정합니다. `account`를 지정하면 해당 연결만 씁니다. 다른 모델로 바꾸거나 제출한 요청을 자동으로 다시 보내지 않습니다. 후속 대화도 처음 선택한 연결을 유지합니다.
- **자동 선택은 로딩이 확인된 모델만 대상으로 합니다.** 둘 다 생략하면 등록된 후보 중 `loaded`인 모델이 하나일 때 선택합니다. 여러 개면 모델명을 지정하세요. `hub_accounts`에 `{"checkLocal":true}`를 전달하면 현재 상태를 조회합니다. 모델이 로딩되지 않았으면 Hub는 요청을 보내지 않고 알려 줍니다. 목록만 제공하는 서버(`listed`)는 모델이나 연결을 직접 지정해야 쓸 수 있습니다. 이 경우 서버가 자체 설정에 따라 모델을 로딩할 수 있습니다.
- 서버가 공통 ID와 장치별 ID를 함께 제공한다면, 같은 모델이 올라온 장치를 쓰려면 공통 ID를 등록하세요. 장치별 ID를 등록하면 해당 장치만 씁니다. Hub가 이름 끝의 글자를 임의로 떼어 다른 ID를 추측하지 않습니다.
- **계정 추가** 또는 **모델 관리**에서 계정별 기본 추론 강도(`effort`)를 설정할 수 있습니다. **서버 기본값**을 선택하면 Hub가 요청에서 `reasoning_effort`를 생략합니다. 기존 등록도 이 설정을 유지합니다. 서버가 `/v1/models`에 `reasoning_efforts`와 `default_reasoning_effort`를 제공하면 모델별 선택지와 기본값을 표시합니다. 정보가 없으면 서버가 지원하는 값을 확인하고 선택하세요.
- 한 번만 강도를 바꾸려면 `llm_headless_ask` 요청에 `"effort":"high"`처럼 지정하세요. 요청 값, 실제로 선택된 계정의 저장값, 서버 기본값 순으로 적용됩니다. 서버는 요청한 수준을 다른 값으로 바꾸거나 거부할 수 있습니다. 응답의 `requestedEffort`는 Hub가 보낸 값입니다. 서버가 `x-local-llm-reasoning-effort` 헤더로 알려 준 값은 `appliedEffort`에 별도로 표시합니다.

터미널에서 등록할 때는 다음 예시의 주소와 모델 ID를 바꾸세요. 강도도 지정하려면 등록 명령 뒤에 `--effort high` 등을 추가합니다.

```shell
node bin/ai-account-hub.js add local local-01 --base-url http://localhost:8000/v1 --model example-model --model-alias 작가
node bin/ai-account-hub.js probe local-01
```

대화를 이어가려면 `llm_chat`에 `"provider": "local"`과 앞서 받은 `sessionId`를 전달하세요. Hub는 대화 내용을 메모리에 글로만 보관합니다. 이미지를 다시 확인하려면 그 질문에 한 번 더 첨부하세요.

MCP의 `llm_headless_ask`에 다음 인자를 전달하면 매번 새 대화로 응답합니다.

```json
{"provider":"local","model":"작가","markdown":"17과 26의 합을 숫자로만 알려 줘."}
```

**로컬 모델에 그림을 보여 주려면** `markdown` 또는 `inputPath`와 함께 `images`에 파일을 넣으세요. 질문에 경로만 적으면 글자만 전달됩니다. 아래 예시는 수정 전후 화면을 비교합니다. 경로는 Hub가 실행 중인 기기의 허용된 작업 폴더나 Hub의 `exchange`에 있는 파일로 바꾸세요.

```json
{"provider":"local","account":"local-01","markdown":"수정 전과 비교해 두 번째 화면에서 겹치는 글자를 찾아줘.","images":["D:/work/before.png","D:/work/after.png"]}
```

Hub는 원본 파일을 지정한 순서대로 로컬 Chat Completions 서버에 `image_url` 데이터 URL로 보냅니다. PNG, JPEG, WebP를 한 번에 1~16장, 합계 32 MiB까지 첨부할 수 있습니다. 서버와 모델이 모두 이미지 입력을 지원해야 합니다. 파일 하나라도 검사를 통과하지 못하거나 서버가 요청을 거부하면 글만 다시 보내지 않고 오류를 알립니다. 응답과 `llm_requests`의 `imageCount`는 첨부한 장수입니다. 글만 보내면 0이며, 모델이 이미지를 정확히 이해했는지는 답변으로 확인하세요.

로컬 대화에서 Hub는 기본적으로 `max_tokens`를 보내지 않습니다. 서버와 모델의 한도는 적용됩니다. `finish_reason=length`로 응답이 잘리면 `LOCAL_RESPONSE_TRUNCATED` 오류가 발생합니다. 오류의 `details`와 `llm_requests`에서 지정한 한도(`maxTokens`, 미지정 시 `null`), 요청한 추론 강도와 서버가 보고한 적용 강도 및 토큰 수를 확인할 수 있습니다. 서버가 알려주지 않은 수치는 생략합니다. 잘린 응답을 저장하거나 도구를 실행하거나 자동으로 다시 요청하지 않습니다.

**로컬 모델에 프로젝트 작업을 맡기려면** `llm_headless_ask` 또는 `llm_chat`에 `permissions: "workspace"`와 프로젝트의 절대 경로 `cwd`, 할 일을 전달하세요. 파일명이나 도구 이름을 몰라도 됩니다. 모델이 프로젝트를 살펴보고 [Hub 스킬](docs/skills.md)과 도구를 고릅니다.

```json
{"provider":"local","permissions":"workspace","cwd":"D:/work/game","markdown":"녹화 폴더에서 문이 열리는 영상을 찾아 문소리가 움직임과 맞는지 확인하고 timing.md에 적어 줘."}
```

일반 로컬 대화에서는 도구가 꺼져 있습니다. 프로젝트에서 요청한 미디어 작업은 설정된 서비스로 파일을 보내고 사용량을 소모할 수 있습니다. 외부 미디어 도구를 끄려면 `hubMedia: false`를 추가하세요. 후속 질문에는 같은 권한과 경로를 전달하세요. 재시도하기 전에 `toolSummary`와 `toolCalls`에서 이미 끝난 작업을 확인할 수 있습니다. [작업 권한과 로컬 모델의 제약](docs/chat.md#local-workspace-tools)

로컬 모델이 도구 인자를 잘못 입력하면 같은 턴에서 고칠 수 있도록 오류를 알려줍니다. 긴 작업이 `paused`로 멈추면 실행 기록을 확인한 뒤 같은 `llm_chat` 세션 ID로 다음 지시를 보내세요. [중단한 프로젝트 이어가기](docs/chat.md#continuing-an-interrupted-project)

로컬 모델에 긴 파일 전체를 읽거나 로그에서 특정 문구를 찾아 주변 줄만 확인해 달라고 할 수 있습니다. Hub는 한 번에 읽을 분량을 자동으로 조절합니다. 요청한 범위에 빠진 부분이 있으면 `incompleteReads`에 이어 읽을 위치를 표시합니다. [프로젝트 파일 읽기](docs/chat.md#local-workspace-tools)

## 계정과 호출 순서

계정 행의 **계정 관리**에서 두 이름을 각각 수정한 뒤 **이름 저장**을 누르세요. 로그인 이메일은 확인할 수 있는 경우 함께 표시됩니다.

- **표시 이름**은 화면에서 계정을 구분하는 이름입니다. `업무용`, `개인용`처럼 한글로 적을 수 있습니다.
- **호출 ID**는 MCP의 `account`와 CLI에서 씁니다. 새 계정에는 `codex-01`처럼 사용 가능한 ID가 자동으로 제안됩니다. `codex-local`을 `codex-home`으로 바꿔도 두 ID 모두 같은 계정을 가리킵니다. 이전 ID는 다른 계정에 할당할 수 없습니다. 로그인, 세션과 호출 순서는 유지됩니다.

**호출 순서**에서 서비스와 기능을 선택하면 현재 순서가 보입니다. 왼쪽 손잡이를 드래그하거나 **↑** **↓** 버튼으로 옮기고 **변경한 순서 저장**을 누르세요. **제외**는 선택한 기능의 순서에서만 계정을 뺍니다. 계정 등록과 로그인은 유지되며 **추가**로 다시 넣을 수 있습니다.

마지막 계정까지 빼고 **모두 제외하고 저장**을 누르면 해당 기능의 자동 선택이 중단됩니다. 계정을 직접 지정한 호출과 이미 연결된 세션은 유지됩니다. **기본 순서로 복원**을 누르고 저장하면 계정 우선순위에 따라 순서가 자동으로 바뀝니다.

두 번째 계정은 **계정 추가 → 새 로그인 전용 프로필**로 등록한 뒤 목록에서 **로그인 · 관리**를 누르세요. 기존 계정의 **계정 관리**에서도 로그인, 재로그인, 로그아웃을 선택할 수 있습니다. **기본 CLI**에서 로그아웃하면 같은 로그인을 공유하는 프로그램에도 영향을 줍니다. 허브에서만 잠시 제외하려면 **사용 중**을 끄세요. [Windows와 Ubuntu에서 로그인하는 방법](docs/operations.md#로그인-관리)을 참고하세요.

```shell
node bin/ai-account-hub.js add codex codex-02 --priority 10
node bin/ai-account-hub.js login codex-02 --device
node bin/ai-account-hub.js route codex analysis codex-02 codex-local
node bin/ai-account-hub.js route codex sound codex-02 codex-local
node bin/ai-account-hub.js add codex openai-api --key-ref HUB_KEY_OPENAI
node bin/ai-account-hub.js route codex image openai-api codex-02 codex-local
node bin/ai-account-hub.js accounts
node bin/ai-account-hub.js status
```

- `codex`, `claude`, `antigravity`, `grok`, `muse`마다 여러 프로필을 등록할 수 있습니다. CLI에서도 `login ID [--device]`, `relogin ID [--device]`, `logout ID`를 지원합니다. 재로그인은 먼저 로그아웃하며, 중간에 취소해도 기존 로그인이 복구되지 않습니다.
- `chat`, `analysis`, `image`, `video`, `sound`, `search`별 순서는 화면 또는 `route`로 지정합니다. 명시적 순서는 지정된 계정만 사용합니다. 기본 순서는 우선순위 숫자가 작은 계정부터입니다. 동률이면 로그인을 우선하고 같은 과금 방식 안에서는 최초 등록 ID 순으로 정렬합니다. 두 방식을 지원하는 기능에서 로그인과 API 키를 섞어 폴백하려면 순서를 직접 지정하세요. 영상 분석과 사운드 생성에는 Codex 로그인 계정만 등록할 수 있습니다.
- `enable ID`, `disable ID`, `priority ID N`으로 관리합니다. 도구 인수 `account`는 한 계정에 고정합니다. 실행 중인 tmux 세션도 시작 계정에 고정됩니다. 프로필 폴더를 재사용해 다른 사람의 로그인으로 바꾸지 마세요.
- 직접 입력한 API 키는 각 허브 데이터 폴더의 `.private`에 사용자 권한으로 보호된 평문 파일로 저장합니다. 기존 `HUB_KEY_*` 환경 변수 이름으로도 등록할 수 있습니다. 키나 인증 파일의 존재만 확인된 상태는 원격 인증 성공을 의미하지 않습니다. 사용량은 허브의 실행 기록이며 실제 제공사 요금이나 잔여량은 아닙니다.
- 별도 프로필은 사용자의 로그인 구성을 분리합니다. 같은 OS 사용자가 실행하는 CLI에서 적대적인 코드를 격리하는 보안 경계는 아닙니다. 신뢰할 수 있는 로컬 사용자와 MCP 클라이언트 전용입니다.

## 모델과 CLI 관리

상단 **모델 · CLI** 탭 또는 계정 그룹 오른쪽의 **모델 · CLI**를 엽니다. 설정은 지금 연결한 허브의 모든 계정에 적용됩니다. Windows와 Ubuntu는 별도로 저장합니다.

- **업데이트 확인**은 선택한 CLI의 설치 버전과 최신 버전을 비교합니다. **전체 업데이트 확인**으로 다섯 서비스를 한 번에 조회할 수 있습니다. 지원하는 설치 방식에서 새 버전이 확인되면 **업데이트**를 누르고 확인합니다. 사용 중인 서비스는 작업이 끝난 뒤 다시 시도하세요. 설치 후 실제 버전을 다시 읽습니다.
- **기능별 기본값**에서 대화, 영상 분석, 이미지 생성·편집, 영상 생성, X 검색의 모델과 추론 강도(`effort`)를 독립적으로 선택하고 **기본값 저장**을 누릅니다. 새 요청에서 생략한 값에 적용하며, 기존 대화는 유지합니다. 설정을 지우려면 **기본 설정으로 복원** 후 저장합니다.
- Codex의 **이미지 · 로그인**은 이미지 도구를 호출할 모델을 정합니다. **이미지 · API 키**는 Images API에 보낼 GPT Image 버전을 고정하며 추론 강도는 없습니다. Antigravity의 이미지 설정은 내장 이미지 도구를 호출할 Gemini 모델을 정합니다. Nano Banana 버전은 고정되지 않습니다. 모델 설정은 계정 선택과 과금 방식, 폴백 순서를 바꾸지 않습니다. **영상 분석**은 `gpt-6.3-astra`와 지원되는 추론 강도만 선택할 수 있습니다.
- **모델 목록 갱신**은 설치된 CLI와 사용 가능한 키로 모델 정보를 조회합니다. 모델이 추가돼도 저장한 버전은 자동으로 바뀌지 않습니다. [서비스별 조회 방법과 업데이트 범위](docs/operations.md#모델과-cli-관리)를 참고하세요.

## MCP

stdio 서버의 실행 명령은 `node`이고 인수는 `bin/ai-account-hub.js`의 절대 경로와 `mcp`입니다. 예를 들어 Codex 프로필의 `config.toml`에는 아래와 같이 등록합니다. 경로는 실제 설치 위치로 바꾸세요.

```toml
[mcp_servers.account-hub]
command = "node"
args = ["C:/src/ai-account-hub/bin/ai-account-hub.js", "mcp"]
tool_timeout_sec = 1800
```

`node bin/ai-account-hub.js serve`는 관리 웹과 `http://127.0.0.1:4765/mcp`를 함께 제공합니다. HTTP MCP는 `token mcp`에서 얻은 별도 Bearer 키를 씁니다. 외부에 포트를 공개하지 않고 `ssh -N -L 127.0.0.1:4766:127.0.0.1:4766 hub-host`로 연결할 수 있습니다. `hub-host`는 자신의 SSH 별칭으로 바꾸세요. Ubuntu용 설치 스크립트는 기본 4766 포트를 사용합니다.

로컬 파일은 계정 저장소의 `exchange` 폴더나 운영자가 `AI_HUB_WORKSPACES`에 설정한 경로에서 읽습니다. Windows는 세미콜론, Linux는 콜론으로 여러 루트를 구분합니다. stdio는 현재 작업 디렉터리도 포함합니다. HTTP에서는 사용자 지정 tmux 시작 명령과 작업 폴더 신뢰 승인을 허용하지 않습니다. 프로젝트 명령은 [Hub가 실행되는 기기의 설정](docs/chat.md#where-commands-run)을 따릅니다. 관리형 서버는 하나의 상태 경로를 사용합니다. 신뢰된 stdio에서만 `AI_HUB_ALLOW_COMMANDS=1`로 사용자 지정 tmux 실행 명령을 허용할 수 있습니다.

`hub_accounts`는 현재 호출 ID와 기능별로 직접 지정한 순서를 보여 줍니다. [기존 17개 도구와 인수](docs/router.md)의 사용 예시도 참고하세요. 해당 문서에서 기존 실행 파일과 기본 권한을 설명하는 부분은 호환 모드 전용입니다. 관리형 서버는 공급자별 제한된 실행 모드를 사용합니다. `node bin/ai-account-hub.js call TOOL`에 표준 입력으로 JSON 객체 하나를 전달하면 실제 MCP와 같은 스키마로 단건 호출합니다.

### 스킬 설치

**대화 앱을 실행하는 기기**에서 프로젝트 루트를 열고 아래 명령을 실행하세요. PowerShell과 Bash에서 모두 쓸 수 있습니다. 예시의 `~/.agents/skills`는 해당 앱이 스킬을 찾는 상위 폴더로 바꾸세요.

```shell
node scripts/install-skills.js --target "$HOME/.agents/skills"
```

앱을 다시 열거나 스킬 목록을 새로 고치세요. 업데이트할 때도 같은 명령을 씁니다. 설치 도구는 Hub 스킬 여섯 개만 관리하며 기본 `imagegen` 등은 그대로 둡니다. MCP 리소스를 지원하는 앱은 허브에서 지침을 직접 읽을 수도 있습니다. [설치 방법과 리소스 경로](docs/skills.md)

## Hub 스킬 사용하기

**스킬 이름만 부르면 현재 대화에서 쓸 수 있는 자체 도구를 우선합니다.** 현재 모델과 도구의 공급자가 일치하고 요청한 기능을 모두 지원해야 합니다. 조건이 맞지 않으면 실행 전에 Hub MCP를 선택합니다. **“Hub MCP로”** 또는 **“허브의 호출 순서대로”**라고 지정하면 처음부터 허브에서 실행합니다. MCP 도구를 직접 호출해도 허브에서 실행합니다.

**작업을 요청하면 별도의 과금 확인 없이 진행합니다.** 스킬은 요청한 수량만큼 설정된 로그인·API 키와 허용된 폴백을 사용합니다. “로그인만 사용”, “외부 전송 금지”, 예산 같은 조건을 지정할 수 있습니다. 접수 여부가 불확실하면 원래 작업부터 조회합니다. 클라이언트 자체의 도구 권한 설정은 별도로 적용됩니다.

예를 들어 Antigravity의 Gemini에서 `$hub-imagegen`으로 그림을 요청하면 자체 Nano Banana를 우선합니다. “GPT로”를 붙이면 Hub의 OpenAI를, “Hub MCP로 Gemini를 써 줘”라고 하면 허브에 등록한 Antigravity 계정을 사용합니다. [스킬별 요청 예시와 설치 방법](docs/skills.md)

“Muse와 Grok 둘 다” 또는 “GPT와 나노바나나 각각 한 장씩”이라고 요청하면 결과마다 실행 경로를 따로 정합니다. 두 작업에 각각 사용량이나 비용이 발생할 수 있습니다. 한쪽이 실패해도 성공한 결과는 유지합니다.

## 오디오 파일 듣기

[`$hub-audio-understanding`](skills/hub-audio-understanding/SKILL.md)에 “대사 세 개를 대본 없이 들어 보고 어느 단어부터 망설이는 느낌인지 알려 줘”, “보스전 BGM이 고조되는 구간과 타격음이 묻힐 만한 부분을 찾아 줘”처럼 요청하세요. 영상 없이 녹음만으로 비교할 수 있습니다. 동작과 소리의 싱크는 영상 분석에 맡기세요.

“잃어버린 친구를 찾은 장면인데 안도하는 것처럼 들려?”처럼 제작 의도를 알려 주면 실제로 들리는 단서를 짚고, 다르게 들린다면 어떤 해석이 더 가까운지 설명합니다. “블라인드로 들어 봐”라고 하면 대본과 연기 지시를 숨깁니다. 나중에 그 첫인상을 제작 의도와 대조할 때는 녹음을 다시 보낼 필요가 없습니다.

기본 답변에는 말투가 달라지거나 타악기가 들어오는 등 중요한 변화가 원본 파일의 대략적인 시각과 함께 나옵니다. “구간별로 자세히”(`timeline: "detailed"`) 또는 “전체 인상만”(`"off"`)이라고 요청해도 됩니다. 일부만 들어도 원본 시각을 쓰며, 청취 모델이 같은 요청 안에서 구간을 추정합니다.

Hub MCP의 `audio_understand`는 파일 또는 구간을 한 번에 24개까지 받습니다. 기본은 Codex 로그인과 GPT-6.3 Astra이며, Gemini를 요청하면 Antigravity 로그인과 Neon을 사용합니다. 선택한 소리와 질문이 해당 공급자에게 전송됩니다. **호출 순서**와 **모델·CLI**에서 공급자별 **오디오 분석** 항목을 따로 설정할 수 있습니다. 압축 형식과 긴 미리 듣기에는 FFmpeg가 필요합니다. [입력 예시와 결과 확인](docs/media.md#오디오-분석)

## 효과음·환경음·배경음악

[hub-soundgen](skills/hub-soundgen/SKILL.md)에 “어두운 던전을 탐험할 때 쓸 40초짜리 연주곡을 만들어 줘”처럼 요청하세요. GPT에서 공식 Sound 도구를 쓸 수 있으면 현재 로그인을 우선합니다. DeepSeek 등 다른 모델에서는 클라이언트가 요청을 정리해 Hub MCP로 보냅니다. 실제 오디오는 OpenAI Sound가 생성합니다.

놀이공원에서 멀리 들리는 웅성거림이나 관중의 환호처럼 말이 구분되지 않는 배경 소리도 만들 수 있습니다. 음성 대사 생성은 제외됩니다.

Hub에서 사용할 Codex 로그인에 Sound 플러그인을 활성화하고 **호출 순서 → Codex → 사운드 생성**에서 계정 순서를 정합니다. 녹음 도중 연결이 끊기면 같은 허브에서 `sound_status`로 조회하세요. [효과음·환경음·음악 요청과 결과 받기](docs/media.md#사운드-생성)

[기존 녹음 이어 만들기](docs/media.md#기존-녹음-이어-만들기)에는 원래 허브가 실행되는 컴퓨터에서 공식 Sound로 파일을 전송할 수 있는 클라이언트가 필요합니다. 일반 MCP 연결만으로는 이 단계를 완료할 수 없습니다.

## 영상 생성

[hub-videogen](skills/hub-videogen/SKILL.md)은 Muse와 Grok의 자체 영상 생성 기능을 지원합니다. Hub 경로에서는 `video_generate`가 기본적으로 Muse를 먼저 사용하고, 계정을 쓸 수 없거나 미제출이 확인될 때만 Grok으로 넘어갑니다. 시간이 초과되거나 접수 여부가 불분명하면 원래 경로에서 조회합니다. Hub 작업에는 `video_status`를 씁니다. [시작·중간·끝 프레임 지정 예시](docs/media.md#영상-생성)

## 영상 분석과 이미지 생성

[Hub 영상 스킬](skills/hub-video-understanding/SKILL.md)은 요청한 장면과 소리를 실제로 읽을 수 있는 현재 공급자의 영상 도구를 우선합니다. **Hub MCP의 `video_understand`는 Codex 로그인 전용입니다.** 화면과 소리를 살필 때 Video Understanding 플러그인의 `video_view`를 사용하고, `metadata` 모드에서는 `get_metadata`로 길이·해상도·프레임률·오디오 트랙 유무만 확인합니다. **호출 순서 → Codex → 영상 분석**에서 로그인 계정 간 [폴백 순서](docs/operations.md#영상-분석-계정-선택)를 정할 수 있습니다.

Hub MCP로 개요, 특정 장면, 시간 구간 또는 두 영상 비교를 요청할 수 있습니다. 대사·음악·효과음이 중요하면 `audio:true`를 지정하세요. 소리의 시작·종료 시각은 추정치입니다. 작업마다 `idempotencyKey`를 지정하고 연결이 끊기면 `analysis_status`로 조회하세요. 이전 버전의 분석 기록도 같은 도구로 확인할 수 있습니다. [분석 예시와 결과 해석](docs/media.md#codex-video-understanding)

[Hub 이미지 스킬](skills/hub-imagegen/SKILL.md)은 기존 `imagegen`과 별도로 설치합니다. Hub MCP로 실행할 때는 `image_generate`에 참고 이미지를 `referenceImages`로 지정하고, `image_edit`에는 편집할 원본을 `images`의 첫 번째에 넣습니다.

- **Hub 기본값은 OpenAI입니다.** `provider`를 생략하면 `route codex image`의 계정 순서를 따릅니다. OpenAI Images API에서는 편집 마스크도 사용할 수 있습니다.
- **“Hub MCP로 나노바나나를 써 줘”**라고 하면 스킬이 `provider: "gemini"`를 보냅니다. 허브는 `route antigravity image` 순서에 따라 로그인한 `agy`로만 요청합니다. Google API 키나 OpenAI로 자동 전환하지 않습니다.
- **“Hub MCP에서 제미나이로 앞머리와 가슴 장식을 따로 분리해 줘”**라고 하면 같은 원본에서 파츠마다 `image_edit` 작업을 하나씩 실행해 투명 PNG를 요청합니다. 원본에 겹쳐 위치와 가려진 부분을 확인하세요. [MCP 호출 예시와 검수 방법](docs/media.md#gemini와-나노바나나)

## Muse Code

`llm_muse_video`는 기존 텍스트와 `referenceImages` 형식을 그대로 받습니다. [Meta의 Muse Video 2 Keyframes 가이드](https://dev.meta.ai/docs/skills/muse-video-2-guide.md)에 따라 시작·중간·마지막 프레임의 상태를 순서대로 지정할 수 있습니다. 시간과 구도는 **생성 지시**이며 정확한 프레임 고정은 보장되지 않습니다.

> Open directly on @Image1 … reaching the state in @Image2 around 5 seconds … ending on @Image3

```json
{
  "prompt": "Open directly on @Image1 with the door closed, reaching the state in @Image2 around 5 seconds as the door swings open, ending on @Image3.",
  "durationSeconds": 8,
  "referenceImages": [
    {"path": "/srv/frames/closed.png", "role": "First frame"},
    {"path": "/srv/frames/half-open.png", "role": "State at about 5 seconds"},
    {"path": "/srv/frames/open.png", "role": "Last frame"}
  ],
  "idempotencyKey": "door-shot-01"
}
```

이전 영상을 이어 만들려면 선택 입력 `"previous_video":{"path":"/srv/frames/previous.mp4"}` 또는 `"previous_video":{"id":"VIDEO_ID"}`를 사용합니다. Muse Code의 네이티브 `previous_video_path` 또는 `previous_video_id`에 대응합니다. 실제 이어 만들기는 사용 중인 CLI와 구독의 기능에 따라 달라집니다.

영상에 한해 전용 세션 ID로 실행하고 로컬 `muse export --session` 기록에서 도구 호출, 실행, 완료, 결과 ID를 대조합니다. 원본 내보내기 파일은 분석 직후 지웁니다. 공급자 CLI 자체 세션 기록이 남을 수 있습니다. 결과와 `llm_video_status`, 로컬 작업 기록의 `submission.prompt` 및 `submission.imageOrder`는 도구에 전달된 실제 인수입니다. 제공사 내부의 추가 변환은 관찰할 수 없습니다. 기록이 불완전하거나 모호하면 `verified:false`, `null`과 이유를 표시합니다. 에이전트의 설명을 제출 증거로 쓰지 않습니다. 일반 `llm_requests` 목록은 프롬프트를 제외합니다.

과금되는 요청에는 작업마다 고유한 `idempotencyKey`를 지정하고 재조회할 때 같은 키를 쓰세요. 타임아웃이나 출력 손실 시 상태가 `unknown`이면 같은 요청을 새 키로 다시 제출하지 말고 제공자 작업 내역을 먼저 확인하세요. 보관 기한이 지나 파일이 정리된 뒤에도 키는 재사용하지 않습니다.

Hub의 `video_generate`에는 `idempotencyKey`가 필수입니다. 호환 도구인 `llm_muse_video`와 `llm_grok_video`에서는 키를 생략해도 입력이 같으면 이전 요청을 재사용합니다. 처리 중인 작업, 완료된 결과와 접수 여부가 불분명한 작업 모두 해당합니다. 같은 입력으로 새 영상을 의도한 경우에만 새로운 `idempotencyKey`를 지정하세요. 기존 독립형 라우터를 사용하는 경우에는 직접 키를 지정해야 합니다.

[맨 위로](#ai-account-hub) · [한국어 처음으로](#한국어)
