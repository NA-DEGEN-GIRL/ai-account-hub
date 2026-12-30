# llm-router-mcp

> **Account Hub users** can use [`llm_chat`](chat.md) for persistent Codex, Claude, Gemini and local conversations, code review and file edits without shell commands. This guide covers the original router tools.

`llm-router-mcp` is a local stdio MCP server for asking the LLM CLIs you use
most from one MCP client:

- Codex
- Claude
- Grok, including Grok Imagine video generation
- Antigravity (`agy`)
- Meta Muse Code (`muse`), including Muse Video 2

It supports both persistent provider sessions and isolated one-shot calls, on
Linux, macOS, and Windows.

| Workflow | Use it when | Main tool |
| --- | --- | --- |
| Persistent `tmux` session | You want the provider to keep multi-turn context. | `llm_tmux_ask` |
| Headless one-shot | You want an isolated answer that should not enter long-lived context. | `llm_headless_ask` |
| Split send/wait | You want to start a long request and poll or inspect it later. | `llm_tmux_send` + `llm_tmux_wait` |

The ask tools accept Markdown text or a file path. In a persistent session
the model prints unique markers when it starts and finishes. By default,
the router reads the answer file first and uses the terminal pane as a
fallback. Headless calls collect the CLI's final output. Both modes return
the answer and the path to a saved Markdown copy.

Ordinary ask calls use full permissions by default, including shell, file
edits and network access without interactive approval. To restrict a single
provider, set e.g. `LLM_ROUTER_MCP_ANTIGRAVITY_PERMISSIONS=scoped`.
See [Permissions](#permissions) for what each CLI allows.

## Requirements

- Node.js 22.13 or newer
- `tmux`. On Windows use the native port
  [tmux-windows](https://github.com/arndawg/tmux-windows)
  (`winget install arndawg.tmux-windows`); no WSL or MSYS2 tmux is needed.
- The desired CLIs installed and logged in on the same machine that launches the
  MCP server:
  - `codex`
  - `claude`
  - `grok` with the built-in `GenerateVideo` tool for [Grok Imagine video generation](#grok-imagine-video-generation)
  - `agy` with [streaming stdin](https://antigravity.google/docs/cli/headless/)
    (tested with 1.5.30), or use the file option below
  - [Muse Code](https://dev.meta.ai/docs/muse-code) (`muse`, tested with 1.5.0)

Run each CLI once in a terminal before using it through the MCP, so first-run
setup (theme, login) is done. Folder-trust prompts for the router's own scratch
workdirs are answered automatically; see [Startup screens](#startup-screens).

## Quick Start

```bash
git clone https://github.com/NA-DEGEN-GIRL/llm-router-mcp.git "$HOME/llm-router-mcp"
cd "$HOME/llm-router-mcp"
npm install
npm test
```

`npm test` uses fake provider commands and its own `tmux` server (label
`lrm-test-*`), so it never touches your sessions. It verifies the MCP server
starts, exposes the expected tools, builds provider command lines, and writes
Markdown request and response files. It does not require the real LLM CLIs to
be logged in. Set `LLM_ROUTER_REQUIRE_TMUX=1` to fail the suite if tmux is unavailable.

`npm run test:real` asks the real, logged-in CLIs through the MCP server:
a headless question, a two-turn tmux conversation that must remember a
codeword, and a 60-line answer. It uses its own `tmux` server (label
`lrm-e2e`) and kills its sessions afterwards. Pass provider names to test only
some of them: `npm run test:real -- codex grok muse`. The shell checks expect
full permissions. This suite does not request a billable video.

## Codex MCP Config

Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.llm-router]
command = "node"
args = ["/absolute/path/to/llm-router-mcp/bin/llm-router-mcp.js"]
# Codex stops waiting for a tool after 60 seconds by default. Keep this above
# the router's 25-minute cap on one wait (see "Waiting for answers").
tool_timeout_sec = 1800

[mcp_servers.llm-router.env]
LLM_ROUTER_MCP_STATE_DIR = "/absolute/path/to/.local/state/llm-router-mcp"
```

After updating the router, open a new Codex chat and run `llm_list_providers`
to check the new connection. Existing chats can keep their original stdio
process and tool list. In a client using the
[Codex App Server](https://learn.chatgpt.com/docs/app-server#api-overview),
`config/mcpServer/reload` on the active connection queues a refresh for
loaded threads. Check again on the next turn. The `/mcp` command shows
connection status. If a desktop configuration change prompts for a restart,
follow the prompt.

Use real absolute paths in `args` and `LLM_ROUTER_MCP_STATE_DIR`. Some MCP
clients do not expand `~` or `$HOME` when they launch a command. On Windows,
write paths with forward slashes or doubled backslashes, for example
`"C:/Users/me/llm-router-mcp/bin/llm-router-mcp.js"`.

## Other MCP Clients

The server is a normal stdio MCP server, so it can also be used from Claude,
Grok, Antigravity, or any MCP client that can launch a local command.

JSON-style clients can use:

```json
{
  "mcpServers": {
    "llm-router": {
      "command": "node",
      "args": ["/absolute/path/to/llm-router-mcp/bin/llm-router-mcp.js"],
      "env": {
        "LLM_ROUTER_MCP_STATE_DIR": "/absolute/path/to/.local/state/llm-router-mcp"
      }
    }
  }
}
```

The machine running this MCP must have the target CLI installed and logged in.
For example, asking Grok through this MCP requires `grok` to be available on the
same `PATH` used by the MCP process. `llm_list_providers` with `check: true`
shows which CLIs the server can find.

Long ask, wait and video generation calls send MCP progress notifications
every few seconds when the client asks for them, and stop when the client
cancels the request.

## Tools

| Tool | Purpose |
| --- | --- |
| `llm_list_providers` | Show the running `routerVersion`, providers, aliases, effort levels, default sessions, models and input modes. `check: true` also looks up `tmux` and each CLI. |
| `llm_requests` | List recent request metadata and output paths. Filter by `provider`, `mode`, `sessionName`, `nonce` or `status`. The default `limit` is 20, up to 100. |
| `llm_write_input` | Write a Markdown prompt into the state directory and return `inputPath`. |
| `llm_headless_ask` | Run one provider once without persistent context. Accepts `markdown` or `inputPath`. |
| `llm_tmux_ask` | Send a Markdown input to a persistent provider session and wait for the final answer. |
| `llm_tmux_start` | Create or reuse a provider `tmux` session and wait until it shows its input prompt. Reuse preserves context. |
| `llm_tmux_send` | Send a Markdown input to a persistent session and return nonce markers. |
| `llm_tmux_wait_start` | Wait until the provider prints the nonce start marker. |
| `llm_tmux_wait` | Wait for the nonce done marker and write the response Markdown file. |
| `llm_tmux_status` | Check whether a session is running, whether its CLI exited, and whether a nonce started or completed. |
| `llm_tmux_capture` | Capture recent `tmux` pane text for debugging stuck sessions. |
| `llm_tmux_release` | Clear a stuck turn by its exact `nonce` after confirming the CLI is idle. This leaves the session intact. |
| `llm_tmux_kill` | Kill a provider session. Its context is lost; the next call starts a fresh CLI. |
| `llm_video_status` | Look up or recover a local clip by `nonce` or `idempotencyKey` without requesting a generation. |
| `llm_grok_video` | Request one Grok Imagine clip from text, reference images, or timed frames. See [Grok Imagine video generation](#grok-imagine-video-generation). |
| `llm_muse_video` | Request one Muse Video 2 clip from text and up to 20 reference images. See [Muse Code video generation](#muse-code-video-generation). |
| `llm_x_search` | Search X (Twitter) through Grok and get structured posts with their photos and videos. See [X search](#x-search). |

The router returns JSON text with `ok`, `status` and `retryable`. Terminal
CLI errors set the MCP `isError` flag, including an agy error event with
exit code zero. A blocked start or interrupted tmux wait still returns
inspectable state. Check `ready`, `completed`, `answerMissing` and
`fallbackPath` before acting on the answer. `partial` signals incomplete
coverage or media. The router never retries an inference automatically.

Ask and send calls take exactly one of `markdown` and `inputPath`. Once the
router reserves a nonce in a provider's state directory, a second request
with that nonce fails with `NONCE_IN_USE`. Use `llm_requests` to find the
original. The history contains operational metadata and local paths. Check
live work through `llm_tmux_status` or `llm_video_status`. Successful answers
include `answer` and `responsePath`. Headless runs also save a raw log.
Persistent sessions use their launch-time request directory for the index
and the saved answers, even when another client supplies a different directory.

Session options for `llm_tmux_start`, `llm_tmux_send`, and `llm_tmux_ask`:

| Option | Meaning |
| --- | --- |
| `command` | Command for a new session. A string runs through tmux's `default-shell`; a list runs directly as program and arguments. |
| `model` | Model for a new session. Reuse keeps the launch settings and reports a mismatch. |
| `effort` | Requested reasoning level. See `llm_list_providers` for allowed levels. Include it in the command itself when using a custom launcher. |
| `onModelMismatch` | `warn` (default) reports a difference. `error` stops before sending when an explicit model or effort differs or cannot be verified from the session record. |
| `cwd` | Working directory for a new session. Defaults to the provider's scratch workdir. |
| `trustCwd` | Answer the CLI's folder-trust prompt with yes. Defaults to true only for a session the router started in its own scratch workdir. |
| `inputMode` | `paste` pastes the whole prompt; `file` pastes one line asking the model to read the prompt file. See below. |
| `outputMode` | `file` (default) has the model write the answer to a Markdown file; `pane` reads it from the tmux pane. See below. |
| `columns`, `rows` | Size of a new session's window (default 160x50). |

## Usage Examples

One-shot request with no persistent context:

```text
llm_headless_ask(
  provider="grok",
  markdown="# Review\n\nGive a second opinion on this API."
)
```

Persistent provider context:

```text
llm_write_input(
  provider="claude",
  filename="design-review.md",
  markdown="# Design Review\n\nReview this plan..."
)

llm_tmux_ask(
  provider="claude",
  inputPath="/path/from/llm_write_input/design-review.md"
)
```

Long-running request with separate send and wait:

```text
llm_tmux_send(provider="codex", inputPath="/path/to/prompt.md")
llm_tmux_wait(provider="codex", nonce="nonce-returned-by-send")
```

Specific model:

```text
llm_tmux_ask(provider="codex", model="gpt-5.5", inputPath="/path/to/prompt.md")
llm_headless_ask(provider="claude", model="opus", markdown="# Task\n\n...")
llm_headless_ask(provider="agy", model="gemini-4-hydrogen-low", markdown="# Task\n\n...")
llm_headless_ask(provider="muse", markdown="Recommend a warm drink for a rainy day.")
```

### Follow-up questions and recovery

```text
llm_tmux_ask(provider="claude", markdown="Which tradeoff matters most?", model="opus", effort="high", onModelMismatch="error")
llm_requests(provider="claude", mode="tmux", limit=5)
llm_headless_ask(provider="agy", model="gemini-4-neon-xhigh", inputMode="auto", inputPath="/path/to/notes.md")
```

`requestedModel` is the caller's selection. `runningModel` and `effort` report
what the router passed at launch. A CLI default or a model switch made in
the interactive UI may be unknown. `confirmedModel` stays null without
provider confirmation. A model ID that already includes an agy effort
suffix must agree with any explicit effort. Model support can vary within
the CLI's advertised levels. On a video call these options select the
agent operating the native video tool.

### Retry a video request safely

```text
llm_muse_video(prompt="A paper boat crosses a puddle.", idempotencyKey="puddle-take-1")
llm_video_status(idempotencyKey="puddle-take-1")
llm_requests(mode="video", limit=5)
```

Both video tools reserve the optional key before launching the CLI. Reuse
it with the same provider, normalized settings, ordered image bytes, roles
and frame times to check an existing job. A conflicting request returns
`IDEMPOTENCY_CONFLICT`. A new key or no key requests a new take. Protection
covers processes sharing the same `stateDir` while the journal is retained.
Independent Windows and Ubuntu state directories do not share reservations.
When the router can prove the CLI never started, it records
`failed_not_submitted` with `retryable: true` and frees the key. The failed
attempt is still available by nonce. A caller can explicitly retry after
fixing the launch problem. All ambiguous outcomes keep their reservations.

After a timeout, the router checks the isolated Muse output folder or a
matching Grok completion event and verifies the MP4. A recovered result
has `recovered: true`. Status checks revalidate the local file, including
its saved checksum. If the state is `running` or `unknown`, keep the key
and check the provider before starting a new take. This tool reads local
job records and files only. It cannot query a remote provider queue.

For `llm_video_status`, `ok: true` means the lookup succeeded. Use the clip
only when `success: true` and `status: "completed"` accompany a `videoPath`.
A known job without a verified file can return `ok: true`, `success: false`
and `status: "unknown"`. A missing record returns `VIDEO_NOT_FOUND` with
the MCP `isError` flag. You can look up a video by nonce or key even after
the original reference images have been moved.

## Images for video generation

Both video tools accept a text `prompt` alone. To guide the scene with images,
add `referenceImages` in the order you want to use them. Each item has a
local `path` and a `role` describing what the model should preserve. For
example, use one image for a character and another for the setting.

| Tool | Reference images | First reference tag | Pixels per side |
| --- | --- | --- | --- |
| `llm_grok_video` | 1–14 | `<IMAGE_0>`, or `<IMAGE_1>` with `firstFramePath` | 1–16,384 |
| `llm_muse_video` | 1–20 | `@Image1` | 16–16,384 |

Use PNG, JPEG, GIF or WebP files up to 50,000,000 bytes each. Supply absolute
paths on the machine running the MCP server. For example, if the server runs
on Linux over SSH, use a Linux path there. Relative paths resolve from the
server process's working directory. The router rejects URLs and symlinks.
It copies the images into a private job directory under `media/<nonce>/`.
Only select images you intend to share with the provider. The copies and
the clip follow the same [retention policy](#runtime-state).

## Grok Imagine video generation

Sign in to [Grok Build](https://docs.grok.com/build/overview) on the MCP host.
Run `grok --version` there to check the installed build. The unified CLI
2.0.21 exposes the built-in `GenerateVideo` tool. The router uses the CLI's
login. The router needs a local MP4. Remote-only results, including
[external video storage for zero data retention](https://docs.grok.com/build/settings/zdr-video-storage),
are unsupported. Video requests can use paid allowance or incur charges.

For a six-second clip at the default 480p, call the tool with just a prompt.

```text
llm_grok_video(
  prompt="A paper lantern rises above a quiet harbor at dusk. Follow it upward in one continuous shot."
)
```

Use `firstFramePath` and `lastFramePath` to set the opening and closing
images. Use `keyframes` for 1–4 images at specific times within the clip.
Each `timestampSeconds` must be greater than zero and less than
`durationSeconds`. List the timestamps in strictly increasing order.

```text
llm_grok_video(
  prompt="Start on <IMAGE_0>. The lantern from <IMAGE_1> rises past the pier and drifts out over the harbor.",
  firstFramePath="/home/me/art/pier.png",
  referenceImages=[
    {"path": "/home/me/art/lantern.jpg", "role": "Lantern shape and painted pattern"}
  ],
  keyframes=[
    {"path": "/home/me/art/above-pier.png", "timestampSeconds": 3}
  ],
  lastFramePath="/home/me/art/harbor.png",
  idempotencyKey="harbor-lantern-take-1",
  durationSeconds=8,
  aspectRatio="16:9",
  resolution="720p"
)
```

[Grok's image tags](https://docs.grok.com/developers/model-capabilities/video/reference-to-video)
start at `<IMAGE_0>`. In the example, the opening image takes that tag,
so the first reference is `<IMAGE_1>`. The last frame and timed keyframes
do not take tags. Omit any image inputs you do not need.

| Option | Accepted values |
| --- | --- |
| `durationSeconds` | 1–15 whole seconds, default 6. |
| `aspectRatio` | Optional. Choose `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2` or `2:3`. |
| `resolution` | `480p` (default), `720p` or `1080p`. Use `1080p` only for text alone or with `firstFramePath` as the sole image input. |
| `timeoutMs` | How long to wait in milliseconds. Allow several minutes for rendering. |
| `stateDir` | Optional directory for the job's files on the MCP host. |

Check the returned `videoPath` for the local MP4. The router accepts a
verified asset from a completed video tool call even if Grok later exits
with a turn-limit error. It never resubmits the job automatically.
If a call is interrupted, use `llm_video_status` with the original key
or nonce. For an unresolved job, check the Grok `sessionId` before starting a
new paid request. Grok may keep its own asset outside the router's state
directory.

## Muse Code video generation

Use [Muse Code 1.5.0 or later](https://dev.meta.ai/docs/muse-code/video-generation)
with access to Muse Video 2. Each clip uses subscription allowance or incurs
API charges. Video generation is unavailable for teams with zero data retention.

```text
llm_muse_video(
  prompt="A yellow origami boat drifts across a puddle at dusk. Low tracking shot, soft rain.",
  durationSeconds=4,
  aspectRatio="16:9"
)
```

Request 4–30 seconds (default 4). Supported shapes are `16:9` (default),
`9:16`, `4:3`, `3:4`, `1:1` and `21:9`. The optional `model` selects the
Muse Code agent. It delegates the render to Muse Video 2. Generation can
take several minutes. The default limit is 25 minutes.

Use the keyframe examples and submission receipts in [the Account Hub guide](../README.md#muse-code).

For image-to-video, pass `referenceImages` in the order you want Muse to
use them. Each item needs a local `path` on the MCP host and a `role`
describing what to preserve. For one image, use a one-item array. Omit the
field for text-only requests.

```text
llm_muse_video(
  prompt="Open directly on @Image1. The fox follows a firefly into the garden from @Image2.",
  referenceImages=[
    {"path": "/home/me/art/fox.png", "role": "Opening frame and fox character"},
    {"path": "/home/me/art/garden.jpg", "role": "Garden layout and moonlight"}
  ],
  durationSeconds=6,
  aspectRatio="16:9"
)
```

The [Muse Video 2 tags](https://dev.meta.ai/docs/muse-video) are case-sensitive
and start at `@Image1`. The router accepts 1–20 PNG, JPEG, GIF or WebP files
and checks [Meta's image limits](https://dev.meta.ai/docs/api-reference/videos/schemas)
before starting Muse. Each file can contain up to 50,000,000 bytes and each
side must be 16–16,384 pixels. Use absolute file paths. Relative paths resolve
from the server process's working directory. URLs and symlinks are rejected.

The router copies the selected images into the private job directory, attaches
them to Muse Code and asks it to pass the files to Muse Video 2 in order.
Only use images you intend to share with Muse. The copies follow the same
retention policy as the clip. File checks inspect headers and dimensions.
Muse can still reject corrupt files or a set of images that is too large
in aggregate. Exact frame matching depends on the model.

The router runs `muse exec` once in a fresh `media/<nonce>/` workspace,
with shell and web tools disabled and the sandbox enabled, even under
`full`. It requests one shot and checks the MP4 container in
`generated_videos/` before returning `videoPath`, `bytes`, `answer` and log
paths. Copy the clip elsewhere before the state retention period expires.
The tool checks file structure only. Duration and scene details are requests
to the model.

If a render is interrupted, use `llm_video_status` with the original key
or nonce to check for a late file. If the outcome is still unknown, look
for a job ID in `answer` or the log at `rawResponsePath`. Ask Muse Code
to retrieve that job by ID before requesting a new generation. The router
does not retry video requests automatically.

## X search

Use [`$hub-x-search`](../skills/hub-x-search/SKILL.md) to find public posts, compare reactions or look up a single X status link. In a Grok session the skill can use native X tools. Say “via Hub MCP” to use the Hub's Grok account order. Direct `llm_x_search` calls always run on the Hub host.

The tool runs Grok with local file, shell, MCP and ordinary web search tools disabled. The account and model need access to hosted X search. A working chat login alone does not guarantee that capability. Read `searchEvidence.toolCalls` to see which searches ran. The unified CLI supplies X citations and Hub checks the returned post IDs against them. Older CLI responses can provide only tool receipts. A receipt confirms that a search ran. It cannot verify the text or counts of each post.

Each post has `id`, `url`, `author`, `createdAt`, `text` and `media`. Counts, preview URLs, duration and alt text depend on what Grok returns. Check the original links before quoting a post. Engagement is a snapshot, and a sample of posts cannot establish general sentiment. Markdown results go to `responses/grok/<nonce>.x-search.md`.

```text
llm_x_search(query="claude code", limit=10)
llm_x_search(query="from:NASA filter:images", from="NASA", limit=2, media="download")
llm_x_search(query="artemis", from="NASA", mode="top", since="2026-10-01", until="2026-11-01", media="describe")
```

Use the separate `from`, `since` and `until` fields to enforce author and UTC dates locally. The first day is included, the last is excluded. X operators in `query`, `lang` and `top` ranking are handled by Grok. Pass a single status URL as the entire query to keep only that post. Hub deduplicates by ID and sorts `latest` by publication time before applying `limit` (default 10, up to 50). For modern X IDs it reads the timestamp from the ID.

An empty `completed` search and a failed call have different meanings. A failure without a completed native search supplies no evidence of absence. For `partial` results check `searchNotes`, `skipped` and `mediaNotes`. A missing or filtered post does not prove deletion. Hub omits the generated summary if it may describe excluded posts.

| `media` | What you get | Stored on disk |
| --- | --- | --- |
| `urls` (default) | Media URLs and details only. | Nothing. |
| `describe` | Requests visual descriptions when hosted X search can inspect the media. Check for omissions. Alt text is separate. | No local media files. |
| `download` | Photos saved as files (`path`); with `includeVideo: true` also videos and GIFs, plus up to five still frames per video (`frames`) when `ffmpeg` is installed. | `media/<nonce>/`, at most 10 files and 50 MB per search, and only from X's media hosts. |

The timeout covers the search, media fetches and frame extraction. Progress
notifications identify each stage. `elapsedMs` covers the whole call and
`searchElapsedMs` and `mediaElapsedMs` show the two phases. If the download
budget expires, the result includes the posts and verified files collected
so far, with `status: "partial"`, `timedOut: true` and `mediaNotes`. Downloads
reject redirects and invalid image headers or MP4 containers. Frames are
listed only when ffmpeg creates a nonempty file.

Still frames let CLIs that accept images inspect downloaded videos. Install
`ffmpeg` to get them (`winget install Gyan.FFmpeg` on Windows).

## Provider Behavior

| Provider | Aliases | Persistent command | Headless command | Default model |
| --- | --- | --- | --- | --- |
| `codex` | `gpt`, `openai` | `codex --no-alt-screen -c check_for_update_on_startup=false --dangerously-bypass-approvals-and-sandbox` | `codex exec --dangerously-bypass-approvals-and-sandbox --ephemeral --output-last-message ... -` | Codex config default. |
| `claude` | none | `claude --model sonnet --dangerously-skip-permissions --add-dir <requests>` | `claude -p --dangerously-skip-permissions --no-session-persistence --model sonnet` | `sonnet` alias. |
| `grok` | `xai` | `grok --no-alt-screen --minimal --permission-mode bypassPermissions` | `grok --prompt-file ... --permission-mode bypassPermissions` | CLI default/latest. |
| `antigravity` | `agy`, `gemini`, `google` | `agy --add-dir <requests> --dangerously-skip-permissions` | `agy --dangerously-skip-permissions --disable-slash-commands --input-format stream-json --output-format stream-json` | CLI default/latest. |
| `muse` | `meta`, `muse-code`, `musecode` | `muse --disable-request-user-input --disable-approval --disable-sandbox` | `muse exec --prompt-file <path> --no-session-log` with the same permission flags | CLI default/latest. |

(Commands as run with the default `full` permissions; Codex also gets
`--no-daemon` on Windows.)

`model` is passed to each CLI's model flag (`-m` or `--model`); set
`LLM_ROUTER_MCP_<PROVIDER>_MODEL` to change a default. Run `agy models`,
`grok models` or `muse exec --list-models` to list model names.

The persistent commands are passed to `tmux` as an argument list, so no shell
quoting is involved. `--add-dir <requests>` gives Claude and Antigravity
access to the folder that holds the prompt and answer files. Codex runs with
`--no-alt-screen` and Grok with `--no-alt-screen --minimal` so earlier output
stays in tmux scrollback for the pane fallback; Grok's default renderer redraws
its own viewport and would lose the start of long answers.

### Gemini through Antigravity

`gemini`, `google` and `agy` all start the official Antigravity CLI. The
router leaves sign-in and backend requests to that CLI. Use it as a tool or
subagent for your own tasks. [Google's Antigravity terms, section 6](https://antigravity.google/terms/)
permit this use of the unmodified runtime, including headless operation.
They prohibit using Antigravity credentials outside its runtime, bypassing
the runtime, using it as a raw inference proxy for an external agent loop
or backend, and sharing or reselling individual entitlements. Check the path
with `llm_list_providers(check=true)`. Custom commands and PATH overrides
can change the executable.

Headless agy calls default to `inputMode="auto"`. Up to 150 KiB of
UTF-8 prompt text, including the router's wrapper, goes as a single
`stream-json` event on stdin. The raw log excludes intermediate events.
Above that conservative router threshold, auto uses a file pointer and
grants agy read access to the request directory via `--add-dir`. A forced
`stream-json` call above the threshold fails before launching. Choose
`file` for an older CLI or split the prompt when file access is unsuitable.
The per-call option overrides `LLM_ROUTER_MCP_ANTIGRAVITY_HEADLESS_INPUT`.

Check `promptBytes`, `inputMode` and `inputEndConfirmed`. The last field
is null for small prompts. Large prompts include a unique token after the
input. A missing token produces a warning and a partial result. A returned
token confirms that the end was visible, with no guarantee that the model
read every section. The router never resubmits a turn to switch formats.

### Permissions

`LLM_ROUTER_MCP_PERMISSIONS` sets the default for tmux sessions and
headless calls. A provider-specific value such as
`LLM_ROUTER_MCP_MUSE_PERMISSIONS=scoped` takes precedence. The levels
select CLI flags. Local settings and provider policies still apply.

| Level | Meaning | Flags |
| --- | --- | --- |
| `full` (default) | Allows tools without asking, including shell commands and edits outside the workspace. | Codex `--dangerously-bypass-approvals-and-sandbox`, Claude and Antigravity `--dangerously-skip-permissions`, Grok `--permission-mode bypassPermissions`, Muse `--disable-approval --disable-sandbox` |
| `scoped` | Restrictions depend on the CLI. Workspace edits and some tools can still run. | Codex keeps its sandbox, Claude and Grok use `dontAsk` with extra write/edit permissions in tmux, Antigravity uses `--mode accept-edits`, Muse keeps its sandbox and uses `--disable-approval --disable-shell` |

A session keeps its original level. Kill it to change the level. Use a
scratch workspace for untrusted inputs. Scoped mode does not isolate the
CLI from all other files or prevent network access.

### Output modes

`file` (the default) adds to the prompt: write the complete answer as Markdown
to `requests/<provider>/<nonce>.answer.md`, then print the done marker, with
only a short note in the chat. When the done marker appears the router reads
that file, so the answer has no terminal wrapping or TUI decoration and no
length limit. If the model could not write the file, it prints the answer in
the chat instead and the router reads it from the pane (`answerSource` in the
result says which). A written answer file also completes the request when the
model forgets the done marker, once both file and pane are stable. A file
receipt on its own gets up to 3.5 seconds for a late write. If the file is
still missing, the result has `completed: true`, `answerMissing: true`,
`answer: null`, `expectedAnswerPath` and a pane fallback. A full reply in
the pane is still accepted.

`pane` asks for the answer in the chat and reads it from the tmux pane between
the markers. This is the default for scoped Muse Code, whose file writer
cannot write outside the workspace. The router still saves a Markdown
response. Override with the `outputMode` option or
`LLM_ROUTER_MCP_<PROVIDER>_OUTPUT_MODE` / `LLM_ROUTER_MCP_OUTPUT_MODE`.

### Input modes

`paste` pastes the generated prompt with bracketed paste and presses Enter.
`file` writes the prompt to `requests/<provider>/<nonce>.prompt.md` and pastes
one line: "Read the Markdown request file at ... and follow its instructions
exactly." The model then reads the file with its own file tool.

Defaults: `paste` everywhere for Claude and on Linux/macOS for all providers;
`file` for Codex, Grok, Muse Code, and Antigravity on Windows. Override with the
`inputMode` option or `LLM_ROUTER_MCP_<PROVIDER>_INPUT_MODE` /
`LLM_ROUTER_MCP_INPUT_MODE`.

After pasting, the router waits for the screen to settle before pressing Enter,
and presses Enter again (at most twice) if nothing moved afterwards, which
happens when a TUI took the first Enter as part of the paste.

### Waiting for answers

A wait does not run for one fixed time. It works in windows of `timeoutMs`
(default 10 minutes): at the end of a window, if the CLI's screen changed
recently (TUIs animate a spinner or a timer while they work), the wait goes on
for another window, up to `maxWaitMs` (default 25 minutes) in total. It ends
early when:

- the CLI exits or its session disappears (checked every 5 seconds),
- the screen has not changed for `stallMs` (default 5 minutes): the result has
  `stalled: true` and the attach command,
- the CLI shows a menu or a `(y/n)` question (`blocked: "prompt"`).

The result reports `extensions` and `elapsedMs`. A request that is still
running when the wait ends keeps running in its session; call
`llm_tmux_wait` again with the same nonce to keep waiting. Headless calls
have no screen to watch, so they get the 25 minutes as one limit. Starting a
new session gets 60 seconds to show the CLI's input prompt.

### Startup screens

A new session is ready when the CLI shows its input prompt. Before that the
router handles known startup screens:

| Screen | Action |
| --- | --- |
| Folder trust (all providers) | Answered with yes for a session the router started in its own scratch workdir (for Codex only when that workdir is its own git repository), or when `trustCwd: true`. Otherwise the call fails and tells you to attach and answer it. |
| Codex update prompt | Skipped. |
| Claude "Try the new fullscreen renderer?" | Answered "Not now" (fullscreen would leave no scrollback to read). |
| Claude "Bypass Permissions mode" warning | Accepted, since the router starts it that way on purpose (`full` permissions). |
| First-run setup or login (any provider) | `llm_tmux_send`/`llm_tmux_ask` fail; if that call started the session, they also close it. Run the CLI once in a terminal and finish setup. |
| Any other menu | The call fails with `blocker: "dialog"` and the attach command. |

The router never types a request into a screen it does not recognise: a new
session of a built-in CLI is ready only when its input prompt is on screen. If
a CLI update changes its prompt so a session never becomes ready, set
`LLM_ROUTER_MCP_<PROVIDER>_READY_PATTERN` to a regular expression that matches
the new prompt. Sessions started with a custom `command` have no known prompt;
they are ready once their screen has been quiet for a second, unless that
variable is set. When a CLI shows a numbered menu with a selected option, or a
trailing `(y/n)`, while it works (a tool permission, for example),
`llm_tmux_send` refuses to type into it and `llm_tmux_wait` returns early with
`blocked: "prompt"` and the attach command. Other kinds of question are not
recognised and hold a wait until its timeout.

What the router decided when it created a session is stored on the tmux
session itself (`@llm_router_*` options): whether its folder may be trusted,
its working directory and model, and whether it has been ready. Later calls,
also from other MCP server processes, follow that record rather than their own
options, so a folder you declined is not trusted by a later call that leaves
out `cwd`, and the conversation in a session the router has seen ready is not
mistaken for a startup screen. A session without that record (started by hand
or by an older version) is treated as running the built-in CLI.

The router coordinates startup dialog input across MCP processes. It
reserves a turn in the tmux session itself before pasting.
A competing sender gets `SESSION_BUSY` with `details.activeNonce`, including
when it connects from another MCP process. Cancelling a wait leaves the
live turn reserved. Resume with `llm_tmux_wait` using the same nonce.
Repeated waits return a saved response even if the session has closed.
After `answer_missing`, another wait can collect a file that arrived late.
If the CLI is idle but the completion marker and file are both missing,
inspect the pane before using `llm_tmux_release`. Releasing a reservation
leaves the CLI running and marks the request `released`.

When a provider exits, tmux preserves the pane with `remain-on-exit`.
Before replacing the dead session, the router captures its last output
for an active request. A wait for that request returns `session_ended`
and the saved fallback path without polling the replacement session.
Some tmux versions report a dead pane without an exit code. In that case
`exitStatus` is null and `sessionEnded` is still true.

## Windows

The router runs natively on Windows with tmux-windows and the Windows builds of
the CLIs. Differences from Linux:

- Commands are looked up through `PATH` and `PATHEXT`. npm `.cmd` shims (such as
  `codex.cmd`) are run with `node` directly; other `.cmd` files through
  `cmd.exe`. Child processes start without console windows.
- ConPTY delivers pasted text to most TUIs as keystrokes, so newlines in a paste
  can submit early. That is why `file` input is the default there.
- Codex runs with `--no-daemon`: tmux-windows keeps pane processes in a Job
  Object that does not allow the breakaway Codex's background server needs.
- `capture-pane -J` is not used, because ConPTY marks full-width rows as wrapped
  and `-J` would glue the screen into one line. Long lines stay wrapped at the
  pane width (`LLM_ROUTER_MCP_TMUX_JOIN_LINES=1` turns `-J` back on).
- tmux-windows keeps a server log per socket label in
  `%LOCALAPPDATA%\tmux\`; the test suites use fixed labels so they do not add
  a new file on every run.

## Runtime State

By default, state is stored under:

```text
~/.local/state/llm-router-mcp
```

It contains:

- `inputs/` Markdown inputs
- `requests/` generated internal prompts and request metadata
- `video-jobs/` video reservations, completion receipts and checksums
- `responses/` Markdown model outputs and raw logs
- `media/` files from `llm_x_search` and the images and clips for each `llm_grok_video` or `llm_muse_video` request
- `workdirs/` scratch workdirs for each provider

Files in `inputs/`, `requests/`, `responses/`, `video-jobs/` and `media/` older than
`LLM_ROUTER_MCP_RETENTION_DAYS` (default 14; `0` keeps everything) are deleted
when the server starts and every hour after. The router preserves each
running video's workspace, journal and key until the render ends. Save
final clips elsewhere if you need them beyond the retention period.
Reservation keys survive file cleanup to prevent a second charge. If the
original record has expired, its key remains reserved. Supply a new key only
when you intend to submit and pay for another clip.

Runtime state may contain private project details and model responses. On
Linux and macOS its directories are created with mode `0700` and its files
with `0600`. Keep it outside the repo and prune it periodically if it grows
large.

Answers read from the pane (`outputMode: "pane"`, or the fallback) come from
tmux scrollback, which holds tmux's `history-limit` lines (2000 by default).
For longer answers in that mode, raise `history-limit` in your tmux
configuration; otherwise the result has `startMissing: true`, no `answer`, and
a fallback file with the whole captured history.

## Environment Variables

| Variable | Meaning |
| --- | --- |
| `LLM_ROUTER_MCP_STATE_DIR` | State directory. |
| `LLM_ROUTER_MCP_<PROVIDER>_EFFORT` | Optional CLI reasoning effort. Leave unset to use the CLI default. |
| `LLM_ROUTER_MCP_<PROVIDER>_MODEL` | Default model (`CODEX`, `CLAUDE`, `GROK`, `ANTIGRAVITY`, `MUSE`). |
| `LLM_ROUTER_MCP_<PROVIDER>_CMD` | Shell command for new tmux sessions instead of the built-in one. |
| `LLM_ROUTER_MCP_<PROVIDER>_CWD` | Working directory instead of the scratch workdir. |
| `LLM_ROUTER_MCP_<PROVIDER>_SESSION` | Default tmux session name. |
| `LLM_ROUTER_MCP_<PROVIDER>_PERMISSIONS`, `LLM_ROUTER_MCP_PERMISSIONS` | `full` (default) or `scoped`. See [Permissions](#permissions). |
| `LLM_ROUTER_MCP_ANTIGRAVITY_HEADLESS_INPUT` | `auto` (default), `stream-json` or `file`. |
| `LLM_ROUTER_MCP_STALL_MS` | Default `stallMs`: how long an unchanged screen may last before a wait gives up (300000). |
| `LLM_ROUTER_MCP_RETENTION_DAYS` | Days to keep state files before they are deleted (14; `0` keeps them). |
| `LLM_ROUTER_MCP_<PROVIDER>_INPUT_MODE`, `LLM_ROUTER_MCP_INPUT_MODE` | `paste` or `file`. |
| `LLM_ROUTER_MCP_<PROVIDER>_OUTPUT_MODE`, `LLM_ROUTER_MCP_OUTPUT_MODE` | `file` or `pane`. |
| `LLM_ROUTER_MCP_<PROVIDER>_READY_PATTERN` | Regular expression for the CLI's input prompt. |
| `LLM_ROUTER_MCP_TMUX_LABEL`, `LLM_ROUTER_MCP_TMUX_SOCKET` | Use a separate tmux server (`tmux -L` / `-S`). |
| `LLM_ROUTER_MCP_TMUX_JOIN_LINES` | `1` or `0` to force `capture-pane -J` on or off. |
| `LLM_ROUTER_MCP_PATH_PREFIX` | Directories searched before `PATH`. The router also checks `~/.local/bin`, `~/.npm-global/bin`, `~/.grok/bin`, and on Windows WinGet's `Links` and the standard Muse and agy install folders. |
| `LLM_ROUTER_MCP_SCRUB_ENV` | `0` keeps variables that tie a process to the launching Claude Code session (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, ...). Otherwise they are removed from headless CLIs and blanked (`new-session -e NAME=`) in new tmux sessions when the tmux server has them. |

## Troubleshooting

**The MCP server does not appear in my client.** Restart the MCP client after
editing config, confirm `node` is available to that client, and check the
client's MCP server logs.

**A provider CLI is not found.** The MCP inherits the `PATH` from the process
that launched it, which can differ from your interactive shell. Run
`llm_list_providers` with `check: true`, then use `LLM_ROUTER_MCP_PATH_PREFIX`
or adjust the launching environment.

**A provider says authentication is required.** Log in with that provider's CLI
outside the MCP first, then retry. This is especially common for fresh
Antigravity CLI installs and for Claude's first interactive start.

**Codex gives up after a minute.** Raise `tool_timeout_sec` for the server in
`~/.codex/config.toml` (1800 is above the router's 25-minute cap on one wait),
or use `llm_tmux_send` and then `llm_tmux_wait`.

**A persistent session is stuck.** Use `llm_tmux_capture`, or attach directly:

```bash
tmux attach -t claude-mcp
```

Then kill it with `llm_tmux_kill` or:

```bash
tmux kill-session -t claude-mcp
```

**A request timed out or stalled.** Check the returned fallback or raw response
path, or attach to the session. A request that is still running can be waited
for again with `llm_tmux_wait` and its nonce.

## Security Notes

- This MCP runs local CLIs with the same OS account privileges as the MCP
  client, and by default with every approval and sandbox turned off
  (`LLM_ROUTER_MCP_PERMISSIONS=full`). A request, or text a model reads while
  working on it, can make it run any command or change any file that account
  can reach. Set `LLM_ROUTER_MCP_PERMISSIONS=scoped` when that is too much.
- Folder-trust prompts are answered automatically only for the router's own
  scratch workdirs. For any other `cwd`, answer them yourself or pass
  `trustCwd: true` deliberately.
- Do not commit runtime state. Inputs, generated prompts, raw responses, and
  response Markdown files may contain private project details.
- The default state directory is outside the repo:
  `~/.local/state/llm-router-mcp`.
- `.gitignore` excludes common local state paths in case the state directory is
  pointed at the project.
- This MCP automates local CLIs. It does not bypass login, provider policy, or
  model-side refusal behavior.
- Headless Antigravity and Muse Code calls keep the prompt text out of the
  process list. The router still writes prompts and responses to disk. Check
  the provider's own data retention settings before sharing sensitive data.
- Model names are limited to letters, numbers, and `. _ : @ / + - [ ]`,
  because they end up on command lines.
- On Linux and macOS the router also tightens state directories that an older
  version created with the default mode.
- Persistent `tmux` sessions preserve conversation context. Use
  `llm_headless_ask` for sensitive one-off questions that should not enter a
  long-lived provider session.

Before staging or publishing changes, scan tracked files for accidental secrets:

```bash
grep -RInEi '(api[_-]?key|token|secret|password|authorization|bearer|oauth|credential|cookie|private[_-]?key)' \
  . --exclude-dir=node_modules --exclude-dir=.git --exclude=package-lock.json
```

For history scanning, use a dedicated tool such as
[`trufflehog`](https://github.com/trufflesecurity/trufflehog) or
[`git-secrets`](https://github.com/awslabs/git-secrets).

## Useful Commands

```bash
tmux ls
tmux attach -t codex-mcp
tmux attach -t claude-mcp
tmux attach -t grok-mcp
tmux attach -t antigravity-mcp
tmux attach -t muse-mcp
```

Kill a session:

```bash
tmux kill-session -t grok-mcp
```

With `LLM_ROUTER_MCP_TMUX_LABEL` set, add `-L <label>` to these commands; the
`attachCommand` field in tool results already includes it.
