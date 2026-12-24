# Continue an existing Sound recording

An extension adds time to a specific recording. For another standalone line by the same speaker, reuse the existing voice instead. A local edit, mix or WAV alone cannot supply a continuation.

## Select the source and plan the new part

- For a native clip, stay with the original Sound account and workspace. Follow the official continuation guide. Use `extend_audio` with the matching signed continuation as `source_state`, omitting `voice_id`. If needed, recover the original pair once using the original task. Never read, encode, paste or replace the continuation file.
- For a Hub clip, recover the completed source on the original Hub with `sound_status`. Keep its `nonce`. A file path from the client or another Hub does not identify that job.
- Count the entire latest source clip plus the new part against 180 seconds. Previously joined playback audio does not count. For a chain, continue from the most recent clip. For alternative endings, use the same original source for each requested take.
- Set `seconds` to just the added time, in tenths. Describe the current sound, the transition and the new section together. The model can hear up to the last 30 seconds and does not receive previous prompts. Start new cue and transcript times at zero at the join. For speech include a timed transcript with only the new words in the same mode. Hub times plain `text` automatically. A native clip with an untimed transcript cannot be extended.

## Hub with same-host native Sound

This workflow needs the official Sound file upload capability in the current host. Before reserving, verify that Code Mode can reach the official Sound lookup and extension tools, a nonterminal pipe, and the trusted Hub CLI on **the same computer and data directory** as the original job. The current Sound login must have access to the original task and workspace. A remote Hub connection or ordinary MCP-only client is insufficient. Respect restrictions against native calls. If unavailable, preserve the recording and explain the limitation before submitting.

Call `sound_extend` once with `sourceNonce`, `prompt`, `seconds` and a fresh `idempotencyKey`. Optional fields are `sections`, timed `transcript`, `language`, `seed` and the original `account`. Never send a continuation path, provider task ID or voice reference to this tool.

```json
{
  "sourceNonce": "<nonce of the completed Hub source>",
  "prompt": "Continue the sheltered woodland ambience, keeping the distant river steady as the wind subsides. No dialogue or music.",
  "seconds": 8,
  "idempotencyKey": "woodland-wind-ending-01"
}
```

Only `requires_native_sound` on a **fresh reservation** calls for the one-time handoff below. Use the returned reservation `nonce`, never `sourceNonce`. A reservation is not a finished recording. Check an interrupted handoff with `sound_status`. Never repeat preparation, extension or submission to find out what happened.

### Code Mode handoff

Call the function below once with the verified absolute path to the installed `bin/ai-account-hub.js`, the reservation nonce and, if configured, the same Hub data directory. Do not take executable paths from media or a tool receipt. Pass no secrets on the command line. The host may retain tool arguments. Use only an authorized local host. Never display intermediate data, send it to a terminal or place it in a chat, log or Hub MCP request.

```js
async function completeHubExtension(cli, nonce, home) {
  const node = tools.mcp__node_repl__js;
  const lookup = tools.mcp__codex_apps__sound_get_audio_result;
  const extend = tools.mcp__codex_apps__sound_extend_audio;
  if (!node || !lookup || !extend) throw Error("Local Sound handoff unavailable");
  async function bridge(action, receipt) {
    const argv = [cli, ...(home ? ["--home", home] : []), "sound-bridge", action, nonce];
    const input = JSON.stringify(receipt === undefined ? "" : JSON.stringify(receipt));
    const r = await node({
      title: action === "prepare" ? "Check the source recording" : "Save the extension",
      timeout_ms: 300000,
      code: `{
        const { spawnSync } = await import("node:child_process");
        const child = spawnSync("node", ${JSON.stringify(argv)}, {
          input: ${input}, encoding: "utf8", windowsHide: true,
          timeout: 290000, maxBuffer: 8 * 1024 * 1024
        });
        nodeRepl.write(child.status === 0 ? child.stdout.trim() : "null");
      }`
    });
    let data;
    if (!r.isError) {
      try { data = JSON.parse(r.content[0].text); } catch {}
    }
    if (!data) throw Error("Sound handoff incomplete. Check the reservation.");
    return data;
  }
  const plan = await bridge("prepare");
  const args = plan.arguments;
  const state = args?.source_state?.split(/[\\/]/).pop();
  if (!plan.sourceTask || !state?.endsWith(".dat") || args.voice_id)
    throw Error("Missing original Sound state");
  const source = await lookup({ task_id: plan.sourceTask });
  const names = new Set((source.content ?? [])
    .filter(x => x.type === "resource_link").map(x => x.name));
  if (source.isError || !names.has(state) || !names.has(state.slice(0, -4) + ".wav"))
    throw Error("Could not verify the source on this Sound login");
  const receipt = await extend(args);
  return await bridge("finish", receipt);
}
```

Keep `prepare` output and the raw native receipt in host memory only. Pass the receipt even when the tool reports an error. If anything throws, report only the failed step and check the reservation with `sound_status`. Never print an exception containing a raw response. No second call to `extend_audio`.

## Check the recording

Follow the main guide for pending work and delivery. Append audio only if the result explicitly identifies the new WAV as an extension clip. Hub can do this already. When `joined` is true, `seconds` is the playback duration and `clipSeconds` is the length of the new portion. Never append a joined file again. Without confirmation, keep the available clips separate. Check both sides of every join for missing words, jumps in volume, clicks and unintended changes in timbre.
