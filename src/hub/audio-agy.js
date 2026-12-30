import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runCommand } from "../process.js";
import { effortArgs } from "../providers.js";
import { current } from "./context.js";
import { nativeHubPath } from "./paths.js";
import { NotSubmitted } from "./accounts.js";
import { digest, MediaError } from "./jobs.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const session = JSON.stringify({
  modelProvider: "",
  permissions: {
    deny: ["command(*)", "mcp(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"],
  },
});
const check = (ok) => {
  if (!ok) throw new MediaError("Cannot verify Gemini's audio tool calls. No automatic retry.");
};
function assigned(parts, file) {
  check(typeof file === "string" && path.isAbsolute(file));
  const part = parts.find((p) => !path.relative(p.file, file));
  check(part);
  return part;
}

async function installGuard(cwd, parts) {
  const folder = path.join(cwd, ".agents");
  await fs.mkdir(folder, { mode: 0o700 });
  await fs.copyFile(new URL("./audio-guard.cjs", import.meta.url), path.join(folder, "guard.cjs"));
  const write = (name, value) =>
    fs.writeFile(path.join(folder, name), JSON.stringify(value), { flag: "wx", mode: 0o600 });
  await write(
    "allowed.json",
    parts.map((p) => p.file),
  );
  await write("hooks.json", {
    "hub-listening": {
      PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "node ./guard.cjs", timeout: 10 }] }],
    },
  });
  return path.join(folder, "reads.log");
}

const agyHome = (env) =>
  nativeHubPath(
    current()?.hub,
    env.ANTIGRAVITY_APP_DATA_DIR ||
      path.join(
        (process.platform === "win32" && env.USERPROFILE) || env.HOME || env.USERPROFILE,
        ".gemini",
        "antigravity-cli",
      ),
  );

// Never remove an earlier user conversation. A fresh, job-specific first
// prompt and the exact new session ID must both match before narrow cleanup.
async function cleanConversation(env, id, cwd, started) {
  if (!uuid.test(id) || !uuid.test(path.basename(cwd))) return false;
  const dir = path.join(agyHome(env), "brain", id);
  const log = path.join(dir, ".system_generated", "logs", "transcript.jsonl");
  const st = await fs.lstat(log);
  if (
    st.mtimeMs < started - 2000 ||
    !st.isFile() ||
    st.nlink !== 1 ||
    st.size > 4 * 1024 * 1024 ||
    path.relative(await fs.realpath(log), log)
  )
    return false;
  const first = JSON.parse((await fs.readFile(log, "utf8")).split("\n", 1)[0]);
  if (first.type !== "USER_INPUT" || !first.content?.includes(path.basename(cwd))) return false;
  const brain = path.resolve(agyHome(env), "brain");
  if (path.dirname(path.resolve(dir)) !== brain || path.relative(await fs.realpath(dir), dir)) return false;
  const r = await runCommand("agy", ["conversations", "clean", "--yes", id], {
    cwd,
    timeoutMs: 15000,
    noCmd: true,
    allowFailure: true,
    killTree: true,
  });
  if (r.code !== 0) return false;
  // Some agy releases delete the session index but leave transcripts and
  // audio under brain. Only remove this run's verified private directory.
  const info = await fs.lstat(dir).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (!info) return true;
  if (
    !info.isDirectory() ||
    (info.birthtimeMs && info.birthtimeMs < started - 2000) ||
    path.relative(await fs.realpath(dir), dir)
  )
    return false;
  const remaining = await fs.readdir(dir);
  if (
    remaining.some(
      (name) => ![".system_generated", ".tempmediaStorage", ".user_uploaded", "scratch"].includes(name),
    )
  )
    return false;
  const after = await fs.lstat(log);
  if (!after.isFile() || after.ino !== st.ino || after.dev !== st.dev || after.nlink !== 1) return false;
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  return true;
}

// The CLI can report success after a text-only read. Require a completed
// read_file for the staged path AND matching binary media in this session.
// Do not infer coverage from the CLI's default window length or model prose.
export async function agyEvidence(env, id, started, parts, done, received) {
  check(uuid.test(id));
  const app = agyHome(env);
  const brain = path.join(app, "brain");
  const folder = path.join(brain, id);
  const logs = path.join(folder, ".system_generated", "logs");
  const media = path.join(folder, ".tempmediaStorage");
  for (const dir of [brain, folder, path.dirname(logs), logs, media])
    check((await fs.lstat(dir)).isDirectory());
  const log = path.join(logs, "transcript.jsonl");
  const st = await fs.lstat(log);
  check(st.isFile() && st.nlink === 1 && st.size <= 4 * 1024 * 1024 && st.mtimeMs >= started - 2000);
  const rows = (await fs.readFile(log, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const pending = [];
  for (const row of rows) {
    for (const call of row.tool_calls ?? []) {
      check(row.status === "DONE" && call.name === "read_file" && Object.keys(call.args).length === 1);
      pending.push(assigned(parts, JSON.parse(call.args.Path)));
    }
    if (row.type !== "GENERIC" || !pending.length) continue;
    if (row.status !== "DONE" || row.media?.length !== 1 || row.media[0].mime_type !== "audio/wav") continue;
    const uri = row.media[0].uri;
    const file = uri.startsWith("file:///") ? fileURLToPath(uri) : uri;
    check(
      path.isAbsolute(file) &&
        !path.relative(media, path.dirname(file)) &&
        /^media_[a-z0-9-]+\.wav$/i.test(path.basename(file)),
    );
    const info = await fs.lstat(file);
    check(info.isFile() && info.nlink === 1 && info.size <= 9000000);
    const hash = digest(await fs.readFile(file));
    // Parallel reads can finish out of order. Consume one distinct receipt
    // per call even when several clips contain byte-identical silence.
    const index = pending.findIndex((p) => p.hash === hash && done.has(p.part));
    if (index >= 0) received.add(pending.splice(index, 1)[0].part);
  }
}

export async function agyListen(
  { model, effort, options },
  cwd,
  parts,
  prompt,
  signal,
  received,
  run = runCommand,
  warnings = [],
) {
  const reads = await installGuard(cwd, parts);
  const args = [
    "--no-server",
    "--settings",
    session,
    "--disable-slash-commands",
    "--print-timeout",
    "0s",
    "--model",
    model,
    ...effortArgs("antigravity", effort),
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ];
  const started = Date.now(),
    done = new Set(),
    stop = new AbortController();
  let id,
    answer,
    inspected = false;
  const inspect = async () => {
    const allowed = new Set((await fs.readFile(reads, "utf8")).trim().split(/\r?\n/));
    for (const part of parts) if (!allowed.has(path.basename(part.file))) done.delete(part.part);
    await agyEvidence(current().env, id, started, parts, done, received);
    inspected = true;
  };
  try {
    const result = await run("agy", args, {
      cwd,
      timeoutMs: options.timeoutMs,
      signal: AbortSignal.any([signal, stop.signal]),
      noCmd: true,
      killTree: true,
      allowFailure: true,
      input: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
      onStdoutLine(line) {
        if (!line.trim() || stop.signal.aborted) return;
        try {
          let e;
          try {
            e = JSON.parse(line);
          } catch {
            return;
          }
          if (e.event === "init") {
            check(!id && uuid.test(e.conversation_id) && e.init?.model === model);
            id = e.conversation_id;
          } else if (e.event === "step_update") {
            const s = e.step_update;
            check(id && s.conversation_id === id && !answer && !s.subagent_info);
            if (s.tool_name || s.tool_info) {
              check(s.tool_name === "read_file");
              if (!s.tool_info?.parameters && s.state === "ACTIVE") return;
              check(s.tool_info?.name === "read_file");
              const params = s.tool_info.parameters;
              check(Object.keys(params).length === 1);
              const part = assigned(parts, params.Path);
              if (s.state === "DONE" && !s.tool_info.error) done.add(part.part);
            }
          } else if (e.event === "result") {
            check(id && !answer && e.result.conversation_id === id && e.result.status === "SUCCESS");
            answer = e.result.response;
          }
        } catch {
          stop.abort();
        }
      },
    });
    check(result.code === 0 && !stop.signal.aborted && typeof answer === "string" && answer.length <= 512000);
    await inspect();
    return answer;
  } catch (e) {
    if (!id && e?.details?.notSubmitted && !signal.aborted) throw new NotSubmitted("agy could not start");
    if (e instanceof MediaError) throw e;
    throw new MediaError("Gemini audio read interrupted or unverifiable. Check analysis_status.");
  } finally {
    if (id && done.size && !inspected) await inspect().catch(() => {});
    if (id && !(await cleanConversation(current().env, id, cwd, started).catch(() => false)))
      warnings.push("Antigravity may retain this session and listening copies in its local history.");
  }
}
