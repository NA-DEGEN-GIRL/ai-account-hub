import fs from "node:fs/promises";
import path from "node:path";
import { runCommand } from "../process.js";
import { effortArgs } from "../providers.js";
import { current } from "./context.js";
import { privateDir } from "./store.js";
import { MediaError } from "./jobs.js";
import { NotSubmitted } from "./accounts.js";

export function codexModel() {
  return process.env.AI_HUB_CODEX_MODEL || "gpt-6.3-astra";
}
export async function codexNative({
  kind,
  model = codexModel(),
  effort,
  nonce,
  instructions,
  images = [],
  audioServer,
  timeoutMs,
  signal,
  observe,
  run = runCommand,
}) {
  const { hub, account } = current();
  if (account.provider !== "codex" || account.mode === "key")
    throw new NotSubmitted("Requires a Codex login");
  const root = privateDir(path.join(hub.state, "native"));
  const cwd = path.join(root, nonce);
  await fs.mkdir(cwd, { mode: 0o700 });
  const output = path.join(cwd, "answer.txt");
  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "-c",
    "features.multi_agent=false",
    ...(account.mode === "profile" ? ["-c", 'cli_auth_credentials_store="file"'] : []),
    "-c",
    "web_search=disabled",
    "--disable",
    "shell_tool",
    "-s",
    "read-only",
    "-m",
    model,
    ...effortArgs("codex", effort),
    "--output-last-message",
    output,
    ...(kind === "analysis"
      ? ["--disable", "image_generation"]
      : kind === "audio"
        ? [
            "--ignore-user-config", "--disable", "image_generation",
            "-c", "features.unified_exec=false",
            "-c", "mcp_servers.hub_listener.command=" + JSON.stringify(process.execPath.replaceAll("\\", "/")),
            "-c", "mcp_servers.hub_listener.args=" + JSON.stringify(audioServer.map((p) => p.replaceAll("\\", "/"))),
            "-c", "mcp_servers.hub_listener.required=true",
          ]
        : ["--ignore-user-config", "--enable", "image_generation"]),
    ...images.flatMap((file) => ["--image", file]),
    // End the variadic --image list before the stdin prompt marker.
    ...(images.length ? ["--"] : []),
    "-",
  ];
  let protocolError = false;
  try {
    const result = await run("codex", args, {
      cwd,
      input: instructions,
      signal,
      timeoutMs,
      killTree: true,
      allowFailure: true,
      onStdoutLine(line) {
        // Never retain the CLI transcript, encoded frame data or provider IDs.
        try {
          const event = JSON.parse(line);
          if (event.type === "turn.failed") protocolError = true;
          if (event.type === "thread.started") observe(event, event.type);
          if (event.type === "item.completed" || event.type === "item.started")
            observe(event.item, event.type);
        } catch {
          /* Non-JSON notices cannot prove an operation. */
        }
      },
    });
    if (result.code !== 0 || protocolError) {
      const flag = /unexpected argument '(--[a-z-]+)'/.exec(result.stderr || "");
      throw new MediaError(
        flag
          ? "Unsupported Codex CLI option " + flag[1]
          : "Codex native tool run failed. Check the account, model and CLI capabilities.",
      );
    }
    if (kind !== "analysis" && kind !== "audio") return;
    const st = await fs.lstat(output);
    if (!st.isFile() || st.size > 512000 || st.nlink !== 1)
      throw new MediaError("Missing or invalid Codex answer");
    const answer = (await fs.readFile(output, "utf8")).trim();
    if (kind === "audio") return answer;
    if (!answer || answer === "VIDEO_TOOL_UNAVAILABLE")
      throw new MediaError("Codex could not inspect the video");
    return answer;
  } catch (e) {
    if (e?.details?.notSubmitted)
      throw Object.assign(new NotSubmitted("Codex could not start"), { safeCode: "CODEX_START_FAILED" });
    if (e?.details?.timedOut || e?.details?.cancelled)
      throw new MediaError("Codex stopped before completion. No automatic retry.");
    throw e;
  } finally {
    await fs.unlink(output).catch(() => {});
    await fs.rmdir(cwd).catch(() => {});
  }
}
