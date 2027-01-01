# Restricted conversations and code review

Use `llm_chat` on Account Hub MCP for questions, reviews and narrow edits without shell commands. Start a separate conversation for each reviewer. Windows and Ubuntu support the same request format.

| Provider | How Hub keeps commands out of the conversation |
| --- | --- |
| `codex` (also `gpt`, `openai`) | Starts an ephemeral app-server thread. Before sending your first message, Hub checks that Codex confirmed `isolatedDynamicTools` with an empty tool list, a read-only sandbox and no approvals. Older hosts that omit confirmation receive no prompt. For a key account, Hub verifies ephemeral credential storage before passing the key to the private stream, then verifies the login method. |
| `claude` | Starts Claude Code in safe mode with built-in tools disabled and a strict MCP configuration. Hub checks the empty tool list. |
| `antigravity` (also `gemini`, `agy`, `google`) | Uses process-specific denial rules for commands, unsandboxed execution, MCP, file operations and web actions. A listed tool may still return a denial. |
| `grok` (also `xai`) | Starts a private CLI with a deny-all tool hook. Hub checks that the tool and MCP server lists are empty and accepts a single completed text turn. It escapes `@` references so the CLI cannot silently attach a file. |
| `muse` (also `meta`, `muse-code`, `musecode`) | Starts Muse Code with the empty preset, shell and write controls disabled, no project trust or Hub MCP connection. Hub checks the model event stream and rejects tool activity. Use a clean Muse profile without personal MCP servers or hooks. |
| `local` | By default, sends chat messages to the registered loopback model without tools. Rejects unexpected tool calls and requires a complete response with `finish_reason: "stop"`. Only an explicit [local workspace](#local-workspace-tools) enables Hub tools. Hub cannot control tools implemented inside a separate model server. |

Install Git on the Hub host for Grok and Muse Code. Each turn runs in a fresh private folder. The restriction relies on the CLI’s tool controls. Hub stops the process and withholds the answer if it sees unexpected tool activity or cannot verify the event stream. Never resend a restricted request through an agent. The standalone router keeps its existing interface.

Grok and Muse use a Hub conversation handle. On each follow-up, Hub sends the previous text, including earlier attachments, along with the new question to the same account. Longer discussions use more input tokens. The full encoded conversation must fit within 8 MiB. Hub keeps this history in memory, uses a temporary prompt file per turn and saves answers under its usual retention policy. Closing a chat clears its in-memory history. The provider may retain its own copy.

## A two-turn review

Send these arguments to `llm_chat` on the host that has the files. Replace the sample path with a path in your workspace. JSON accepts forward slashes on Windows, for example `D:/project/src/main.js`.

```json
{
  "provider": "claude",
  "mode": "review",
  "files": ["/workspace/src/main.js", "/workspace/test/main.test.js"],
  "markdown": "Review the shutdown path. Identify cases missing from the tests."
}
```

Use the private `sessionId` in the result for the next question. This example closes the conversation after the reply.

```json
{
  "provider": "claude",
  "sessionId": "REPLACE_WITH_RETURNED_HANDLE",
  "markdown": "Which of those cases is most likely to lose data?",
  "keepAlive": false
}
```

To get a separate review, call the same tool with a different provider and omit the previous session ID. Use the defaults in Manager or specify `account`, `model` and `effort` on the first turn. Never give the handle to another user. Connections to different processes, including separate stdio processes, cannot share a conversation. The single-invocation CLI closes the conversation before returning.

## Modes

| Mode | Access |
| --- | --- |
| `chat` | One prompt per turn, either `markdown` or a local `inputPath`. |
| `review` | Also accepts up to 64 explicit UTF-8 text paths in `files`. The model receives a read-only snapshot of each file. It cannot browse the repository through Hub. |
| `edit` | Requires one existing UTF-8 file in `editPath` each turn. Optional `files` remain read-only. Hub applies unique, non-overlapping exact replacements to the selected file. The result includes `applied` and `changes`. |

Hub infers the first mode from `editPath`, then `files`, then plain chat. Choose `review` explicitly to add files to a later turn. Keep using the same mode for that conversation. To begin editing after a review, start a new edit with the relevant findings and target. For example, to rename a heading in a Windows document, call `llm_chat` with these arguments.

```json
{
  "provider": "agy",
  "editPath": "D:/project/guide.md",
  "markdown": "Rename only the Setup heading to Installation.",
  "keepAlive": false
}
```

A request with `editPath` authorizes the write. Hub saves the model response first and checks the original file again before replacement. If a match is ambiguous or the file changed, inspect the error's `details.responsePath` and `details.applied`. When available, `details.sessionId` lets you correct the proposed edit with the same reviewer. Avoid concurrent external writes during replacement. The final filesystem check and rename are separate operations.

Paths are local to the **Hub host**. Use the exchange folder, an allowed `AI_HUB_WORKSPACES` root or the stdio process's working directory. File paths on a Windows client do not resolve on an Ubuntu server. Provide inline text for remote review when the server has no copy. Keep credentials out of the supplied text and files. Hub rejects binary files, common credential filenames, hard links and final symlinks. The prompt budget per turn, including the file contents and instructions, is 150 KiB for agy and 2 MiB for the other providers. Split larger reviews into turns. Hub never automatically grants CLI file access to fit more text.

## Selecting a local model

For `llm_chat` and `llm_headless_ask`, pass `provider: "local"` and set `model` to an exact Model ID or a public `modelAlias` from `hub_accounts`. A shortcut resolves to one Model ID across servers. The private display name is never used for routing. Use `account` only to pin a connection. A manual order limits automatic selection to its members, including when a model name is supplied.

Use `hub_accounts` with `{"checkLocal":true}` to check enabled local connections without sending a prompt. Read `availability` for this check. The ordinary `status` field describes an earlier probe.

| Availability | Meaning |
| --- | --- |
| `loaded` | The server confirmed this exact ID is ready. |
| `listed` | The catalog lists the ID without a load state. The server may load it on demand. |
| `model-unloaded` | The ID exists but is not ready. Load the model before requesting it. |
| `model-missing` | The ID is absent from the catalog. Check the registration or start the correct server. |

When no model or connection is specified, Hub requires a single confirmed loaded ID. `LOCAL_MODEL_AMBIGUOUS` asks for a name if several IDs are possible. `LOCAL_MODEL_UNLOADED` means a server reported the requested model unloaded and no eligible connection could serve it. `LOCAL_MODEL_UNVERIFIED` means the catalog did not provide load information. Even a sole listed ID needs an explicit model or account in that case. These checks happen before submission. After selecting a model, Hub checks connections in order for that ID and never retries a submitted request. A later turn keeps the initial model and connection.

Register the server's shared model ID to let the server choose a ready replica. A device-specific ID stays pinned even if another device has the same weights. Hub never strips a suffix, requests a load or changes the server's configuration. If you explicitly choose a catalog-only server, its own on-demand loading policy applies.

If the final check loses confirmation or discovers a competing model on that server, `LOCAL_MODEL_CHANGED` stops the request before submission. Refresh the list or choose a model explicitly. Partial, conflicting or non-boolean load flags make a catalog invalid. Legacy servers can omit the field entirely.

Servers can opt into two HTTP extensions. On `GET /v1/models` with `X-Local-LLM-Include-Runtime: 1`, report a boolean `loaded` on each model, including each pinned replica. On `POST /v1/chat/completions` with `X-Local-LLM-Require-Loaded: 1`, reserve a compatible ready instance atomically and return HTTP 409 if no instance is available. This prevents automatic model replacement between the catalog check and submission. A server that ignores these headers controls its own loading behavior.

## Local vision and conversation history

```json
{
  "provider": "local",
  "images": ["/workspace/render.png"],
  "markdown": "Which character is missing a shadow?"
}
```

The server and model must support images. Use up to 16 ordered PNG, JPEG or WebP paths on the Hub host, 32 MiB combined. The result reports `imageCount`. Hub sends the image bytes only for the turn that attaches them. Later turns receive the earlier questions and answers as text. Attach a file again for a second inspection.

Local chat sends the accumulated text to the same endpoint on each turn. Start a new conversation if the next input would take that history above 8 MiB. The server’s context window can be smaller. Hub does not truncate the discussion or add an output token limit. Changes to the local endpoint, model or default effort invalidate the old session.

## Local workspace tools

For a local model with Chat Completions function calling, use `llm_headless_ask` or `llm_chat` with the same project grant used for CLI agents. The model sees the folder location and chooses which files, skills and tools to use. Hub does not scan or attach the contents of the folder to the initial prompt.

```json
{
  "provider": "local",
  "permissions": "workspace",
  "cwd": "/workspace/game",
  "markdown": "Find the recording and compare the impact times to the cues in the script. Save your findings in review.md."
}
```

Ordinary local chat has no tools. In workspace mode a requested media operation may send its inputs, including an original recording and its audio, to a configured service and consume quota. To exclude media and media status tools, set `hubMedia: false`. The agent retains file tools, [project commands](#where-commands-run), skill reading and account lookup. An explicit `true` is equivalent to omitting the field.

Use chat mode without `files` or `editPath`. On follow-ups send the same `permissions`, `cwd` and any media opt-out with the private `sessionId`. Start a new chat to change access. A close needs only the provider, handle and `action: "close"`. Local models do not use tmux.

When **migrating from 0.26.0**, remove `videoPath`, `frameCount`, `startSeconds` and `endSeconds` from chat and headless requests. Describe any file or interval in your task. Hub no longer extracts frames for local chat. The separate `video_understand` tool still accepts paths and time ranges. For direct image input to a vision model, `images` is unchanged.

Hub checks a proposed batch before running its tools sequentially. For invalid JSON or a field that fails input validation, the model gets a correction for each bad call and a skipped notice for its siblings. No tool in that batch runs. A denied tool or an invalid protocol envelope still stops the turn. The server checks permissions and actual file access separately at execution time.

Some local servers return tool markers such as `[TOOL_CALLS]` or `<tool_call>` in answer text. In workspace mode Hub omits the attempted call and asks for a structured replacement up to twice. Hub never executes an argument copied from prose. Repeated slips or a response mixing text calls with structured calls pause with `LOCAL_TOOL_TEXT`. Check `unparsedToolCalls`, `skippedTools` and the execution receipts. Put examples in fenced code blocks. Ordinary chat has no such correction step.

Local `workspace_read` and `workspace_skill` size their replies automatically. Omit `maxChars` to read as much as fits, or specify a smaller page in UTF-16 units (minimum 2). Hub estimates remaining space from the selected model's reported context length and most recent token usage, sharing it across reads in the same batch. If the server omits token usage, Hub initially sets aside half the advertised window for earlier messages and instructions and counts new messages as they arrive. If the context length is unknown, the remaining turn budget bounds the reply. The model server makes the final token count and can reject an oversized request. CLI agents retain small pages because some CLIs replace large results with private file links.

For a full read, keep the original arguments and pass `nextOffset` as `offset` until there is no next page. With local project files, include the returned file metadata fingerprint (`revision`) to catch edits between pages. Restart at zero without a revision if the file changes. If a local agent stops early or skips a section, the turn result includes `warning` and `incompleteReads`. Each entry identifies the tool, the first successful read call for that selection, and the first missing offset. Coverage includes only pages sent in a model request that completed during this turn. If delivery fails, try a smaller excerpt or a line range on the next turn. It cannot verify how carefully the model reviewed it.

For a targeted check, use `workspace_read` with `{"path":"build.log","find":"shader error"}` to locate a case-sensitive literal. Pass `nextMatchOffset` as `offset` for another match. Use a separate call such as `{"path":"build.log","startLine":118,"endLine":125}` to read the surrounding lines. Line numbers start at 1 and include both endpoints. A search needs no further pages, and a line selection only tracks coverage within that range.

### Continuing an interrupted project

`llm_chat` defaults to 25 minutes per turn. A caller can set `timeoutMs` for that turn. A benchmark that asks for a final answer after 90 minutes controls its own schedule. Hub has no automatic wrap-up timer. Send a follow-up after the current response with the same session handle to preserve context.

- There is no separate model-round limit. Hub pauses before a batch would exceed 256 tool calls, when intermediate messages reach 8 MiB, or after four consecutive invalid batches. An answer that leaves skipped tools unresolved also reports `paused` and retains the model's text. Model and request deadlines still apply.
- If the server rejects a follow-up or truncates its very first reply, the previously accepted history stays intact. Use `details.sessionId` to send a shorter request. When the existing history alone is too long, start a new chat.
- A pause has `ok: false` and `retryable: false`. Inspect `toolCalls`, `skippedTools` and job status. Send the next instruction with the returned `sessionId`, matching permissions and directory, and a fresh request nonce. On a timeout look for `details.sessionId` and `details.toolCalls`. Keep the handle private. A one-shot call, `keepAlive: false`, explicit cancellation or an expired session has no continuation.
- Hub keeps conversation text and compact receipts between turns. It never automatically resubmits a batch. It discards raw tool results, arguments, reasoning and attached images. The agent may need to read a file again. Check `llm_requests` if the client lost the response. It exposes job receipts without the private session handle. A started media job with a nonce can be checked via the corresponding status tool. Closing a chat does not undo completed actions.

## Project agents

For the managed CLIs `codex`, `claude`, `antigravity`, `grok` and `muse`, call `llm_headless_ask` once or use a named tmux session. All five default to `scoped`, which follows the CLI’s own permissions. File access can extend beyond the current folder in that mode. Choose `workspace` to use Hub’s project file tools and the [command execution setting on this machine](#where-commands-run). CLI providers keep `llm_chat` restricted. The local model uses the same project boundary through the entry points above.

1. Set `permissions` to `workspace` and `cwd` to an existing, absolute project directory on the Hub host. Choose a permitted folder under `AI_HUB_WORKSPACES`, the stdio working directory or a project subfolder in the Hub exchange. Never select a drive, user home or the shared exchange root.
2. For tmux, repeat the provider, session name, permission and folder on each start, ask or send. The pane runs a managed turn handler that resumes the provider conversation. A different project or permission requires a fresh session. A wait uses the existing nonce.
3. Check `toolSummary` for per-tool counts and `toolCalls` for individual statuses, job nonces and command exit codes. Use `llm_requests` or repeat `llm_tmux_wait` to recover the record. If `sessionLost` is true, start a fresh session after checking the receipts.

A workspace turn with a final answer and a confirmed write or media operation can be `partial` when another tool fails or a native tool is denied. A denied `workspace_read` or `workspace_list` can also leave a partial result after a confirmed write, media operation or command with exit code zero. A denied project action such as a write or command stays `blocked`. Both outcomes return `ok: false` and `retryable: false`. Check `deniedTools`, `permissionDenials` and the individual failures. A successful call cannot prove that a different file was read or a browser test ran. A `started` entry without a final receipt is unconfirmed. Check the matching status tool before resuming and avoid repeating completed jobs. A write receipt can include a random `targetId` to distinguish a retry from a write to another file in that turn. Media status must match the job ID and type.

Grok and Muse Code use their own CLI session IDs for follow-ups. Hub launches each turn from a private directory with a fresh tool connection. If a session cannot be verified, start a new session after checking the previous receipts. Selecting `workspace` enables sandboxed commands, so it cannot satisfy a `llm_chat` request that forbids commands.

Install Git on the Hub host for Grok and Muse Code. Hub initializes an empty Git repository inside the private launch folder to stop parent project discovery. It leaves the assigned project and login trust lists untouched. Grok limits tool execution to the Hub allowlist. Muse uses an empty tool preset. A Muse login with personal MCP servers, hooks or unsupported settings returns `MUSE_PROFILE_UNSUPPORTED` before the prompt is sent. Choose a separate clean Hub login profile for that case.

To read a project skill by name, pass a path such as `.agents/skills/props/SKILL.md` to `workspace_read`. The same rule covers nested projects and the `.claude`, `.codex`, `.gemini`, `.grok` and `.muse` skill folders. Inside a named skill, `workspace_list` shows the guide and its `references` tree. Only Markdown references can be read there. The file tools keep settings, credentials, hooks and scripts private and refuse writes in these folders. This exception grants no media input access. [Host commands](#where-commands-run) still have the operating system user's permissions.

Each agent connects to a private MCP with the following tools.

| Purpose | Tools |
| --- | --- |
| Read a released Hub skill or reference | `workspace_skill` |
| Work in the assigned directory | `workspace_list`, `workspace_read`, `workspace_write`, `workspace_run` |
| Check available routes | `hub_accounts` |
| Sound | `sound_generate`, `sound_extend`, `sound_status` |
| Images | `image_generate`, `image_edit`, `image_status` |
| Video and audio analysis | `video_understand`, `audio_understand`, `analysis_status` |
| Video generation | `video_generate`, `video_status` |

Use `workspace_list` without arguments for the project root, then pass a project-relative directory to inspect a subfolder. Follow `nextOffset` for lists, skills and text. `workspace_read` streams UTF-8 files without a file-size cutoff. `workspace_write` checks its 512 KiB limit before opening or replacing a file. The parent directory must exist. Links, shared hard links, credentials and repository settings are excluded. For media, use a path from the listing or an absolute path to a project file or published Hub media output. Stage other source files inside this project, including when it is a subfolder of the exchange.

Native CLI tools such as `read_file` can be denied even when the workspace tools work. Use the corresponding workspace tool directly. The host's installed applications may be unavailable inside the sandbox. Report which checks actually ran.

### Where commands run

`workspace_run` starts an argument array such as `["node", "--test"]` in the assigned project directory **on the Hub host**. A Windows client using an Ubuntu Hub runs programs on Ubuntu. Use that machine's paths and installed tools. Keep a temporary server and its browser client in the same test script, use an ephemeral loopback port and close both on exit. Command output is limited to 128 KiB. The timeout defaults to two minutes and can be raised to ten.

| Owner setting | What a project agent can do |
| --- | --- |
| `sandbox` (installation default) | Hub runs commands through the local Codex CLI sandbox without a model call. The host needs Linux isolation or Windows MXC. The workspace allows essential system files, the runtime, project access and on Linux a separate temporary directory. Hub removes this directory after each command. Networking is restricted and even a loopback listener or a host application can be unavailable. Hub checks the boundary before execution. Failure stops the command. |
| `host` (trusted machines only) | Hub runs the specified program as the Hub OS user, with the normal filesystem and network access of that user. A project can use browsers, WebGL, Blender or API tests without a special MCP tool. Use an executable on the service PATH or supply its installed path. Headless services may lack a display. Install the project's dependencies on that host. |

**Trust every client, agent, script and dependency before enabling host execution.** The project directory is the working directory. It does not confine host commands. They can change files outside it, access stored credentials and contact services. Hub filters inherited provider secrets and keeps the file tools' path checks, but neither prevents a command reading a file as the same OS user. Disabling Hub media tools does not disable networking.

Run `node bin/ai-account-hub.js workspace-execution host` once on the machine that should allow this. Use `workspace-execution sandbox` to restore isolation or omit the value to check the stored setting. Restart the Hub service or stdio process and open a new project session after a change. This setting stays in that Hub's database, outside account and settings transfers. It cannot be selected in MCP request arguments. Running commands do not stop when the owner changes the setting.

`llm_list_providers` reports the active `workspaceExecution`. Each command receipt includes `execution` and a random identifier for the argument list within that turn. A successful rerun of the same command can resolve its earlier failure. Success from an unrelated command leaves the failed check visible. Ordinary restricted chat, `scoped` calls and internal media workers keep their existing permissions.

### Interpreting results

If an agent finishes its reply and some distinct commands succeed while others exit with errors, Hub reports `partial` with `ok: false` and `retryable: false`. Check `toolCalls` for exit codes and `toolSummary` for attempt counts. Only the last result of an identical command counts toward that decision. An exit code of zero confirms the command ran successfully. Verify any expected files separately. Permission violations, interruptions and unconfirmed commands keep their stricter handling.

The audit records tool names and outcomes without tool arguments. It cannot infer permission errors swallowed by a program or omitted by the CLI. In `scoped` headless mode Hub also recognizes Grok’s explicit approval diagnostic and Muse’s structured permission outcomes. A missing file or a model’s claim alone does not establish a denial. Legacy interactive `scoped` sessions may only show a terminal prompt. Never assume a file was written just because an agent replied. Direct project agents may call Hub media tools. Only Hub’s internal generation and analysis workers must avoid calling Hub again.

## Execution and recovery

- Each restricted CLI starts in an empty directory. `policy` identifies the control applied by that adapter. `deniedToolCalls` counts observed denials. These controls depend on the installed CLI. [Claude CLI flags](https://code.claude.com/docs/en/cli-reference) and [Antigravity permissions](https://antigravity.google/docs/permissions/?tab=cli) describe each mechanism.
- Every turn has a `nonce`. Repeating a nonce is rejected. Inspect the existing request with `llm_requests` and `mode: "chat"`. The index shows the mode in `permissions` and the saved `responsePath`. It excludes conversation handles. Responses and proposed edits may contain source text.
- A process can hold 16 conversations, up to six per account. Idle conversations expire in 15 minutes. To close one immediately, pass `action: "close"`, `provider` and `sessionId`. The default turn timeout is 25 minutes. Set `timeoutMs` to adjust it.
- `CHAT_RESULT_WITHHELD` means the request was submitted but the account or session changed before Hub could return the answer. No edit was applied. Do not submit the turn again automatically.
- Wait for the previous turn on `CHAT_BUSY`. A session cannot switch accounts, models, reasoning effort or mode. On expiration, cancellation, a changed login or process restart, start a new conversation explicitly. Check a pending edit before resubmitting. Hub never routes that turn to a more permissive agent.
- For an interactive agent, use `llm_tmux_ask`. A prompt alone cannot enforce a shell restriction there. `trust_required` means a folder decision is needed before submission. Check the folder in the attached terminal. HTTP cannot approve trust. `awaiting_approval` with an active nonce means to inspect the terminal and resume with `llm_tmux_wait` for that nonce. Do not resend the request. If `inputDirty` is set, inspect the draft before releasing the turn. Hub does not send keys to clear it automatically.
- A managed terminal session with missing ownership information, an incompatible permission level or a disallowed custom command returns `SESSION_POLICY_MISMATCH`. Choose a new session name. Existing work stays in the original terminal.
- On Windows, Hub normally sends Codex, Grok and Muse the request as a single JSON-escaped line. The terminal cannot treat its embedded line breaks as separate submissions. Claude, Grok and Muse default to capturing the answer from the pane on both platforms. Windows Codex does the same, without requesting an extra writable directory. For large reviews prefer `llm_chat` over terminal capture.
