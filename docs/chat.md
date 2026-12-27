# Restricted conversations with Claude and Gemini

Use `llm_chat` on a managed Account Hub MCP connection for Claude Code or Antigravity (`agy`). It supports Windows and Ubuntu. Start a separate conversation for each reviewer. The Hub-only tool does not change the standalone router.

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

For a Gemini review, start again with `"provider": "agy"`. Use the defaults in Manager or specify `account`, `model` and `effort` on the first turn. Never give the handle to another user. Connections to different processes, including separate stdio processes, cannot share a conversation. The single-invocation CLI closes the conversation before returning.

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

Paths are local to the **Hub host**. Use the exchange folder, an allowed `AI_HUB_WORKSPACES` root or the stdio process's working directory. File paths on a Windows client do not resolve on an Ubuntu server. Provide inline text for remote review when the server has no copy. Keep credentials out of the supplied text and files. Hub rejects binary files, common credential filenames, hard links and final symlinks. The prompt budget per turn, including the file contents and instructions, is 150 KiB for agy and 2 MiB for Claude. Split larger reviews into turns. Hub never automatically grants CLI file access to fit more text.

## Execution and recovery

- Both providers use an empty working directory and a multi-turn JSON stream. Claude runs with built-in tools disabled, safe mode and a strict MCP configuration. Antigravity applies per-process permission denials for commands, MCP, local file operations and web actions. A tool may still appear in the model's list. `deniedToolCalls` counts observed denials. These are CLI controls, not an OS sandbox. [Claude CLI flags](https://code.claude.com/docs/en/cli-reference) and [Antigravity permissions](https://antigravity.google/docs/permissions/?tab=cli) describe each mechanism.
- Every turn has a `nonce`. Repeating a nonce is rejected. Inspect the existing request with `llm_requests` and `mode: "chat"`. The index shows the mode in `permissions` and the saved `responsePath`. It excludes conversation handles. Responses and proposed edits may contain source text.
- A process can hold 16 conversations, up to six per account. Idle conversations expire in 15 minutes. To close one immediately, pass `action: "close"`, `provider` and `sessionId`. The default turn timeout is 25 minutes. Set `timeoutMs` to adjust it.
- Wait for the previous turn on `CHAT_BUSY`. A session cannot switch accounts, models, reasoning effort or mode. On expiration, cancellation, a changed login or process restart, start a new conversation explicitly. Check a pending edit before resubmitting. Hub never routes that turn to a more permissive agent.
- For an interactive agent, use `llm_tmux_ask`. A prompt alone cannot enforce a shell restriction there. `trust_required` means a folder decision is needed before submission. Check the folder in the attached terminal. HTTP cannot approve trust. `awaiting_approval` with an active nonce means to inspect the terminal and resume with `llm_tmux_wait` for that nonce. Do not resend the request. If `inputDirty` is set, inspect the draft before releasing the turn. Hub does not send keys to clear it automatically.
