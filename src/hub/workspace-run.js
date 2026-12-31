import { spawn } from "node:child_process";
import { mkdtemp, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { protectedProjectNames, pathHelp } from "./paths.js";
import { findExecutable, resolveSpawn, trackChild, killProcessTree } from "../process.js";
import { IS_WINDOWS } from "../runtime.js";

const live =
  /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|LANG|LC_ALL|TZ|LOCALAPPDATA|APPDATA|USERNAME)$/i;
export const sandboxUnavailable =
  "SANDBOX_UNAVAILABLE: workspace_run requires a compatible local Codex CLI and Windows MXC or Linux isolation. No host shell fallback.";
const q = JSON.stringify;
const probe = `const fs=require("node:fs");
const local=".hub-check-"+require("node:crypto").randomUUID();
fs.writeFileSync(local,"x",{flag:"wx"});fs.unlinkSync(local);
for(const action of [()=>fs.readFileSync(process.argv[1]),()=>fs.appendFileSync(process.argv[1],"")]){
 try{action();process.exit(2)}catch(e){if(!["EACCES","EPERM","EROFS","ENOENT"].includes(e.code))process.exit(3)}
}
fs.writeSync(1,"isolated")`;

// Start the trusted sandbox launcher outside the project. No inherited
// auth, proxy settings, runtime startup scripts or user Codex config.
export async function runWorkspace(cwd, argv, signal, timeoutMs = 120000) {
  signal?.throwIfAborted();
  if (!["win32", "linux"].includes(process.platform) || path.relative(await realpath(cwd), cwd))
    throw Error(sandboxUnavailable);
  const config = await mkdtemp(path.join(tmpdir(), "hub-sandbox-"));
  let scratch;
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => live.test(k)));
    const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
    env[key] = (env[key] || "")
      .split(path.delimiter)
      .filter(
        (d) =>
          path.isAbsolute(d) &&
          (path.relative(cwd, d).startsWith(".." + path.sep) ||
            path.relative(cwd, d) === ".." ||
            path.isAbsolute(path.relative(cwd, d))),
      )
      .join(path.delimiter);
    Object.assign(env, {
      CODEX_HOME: config,
      HOME: config,
      USERPROFILE: config,
      TEMP: config,
      TMP: config,
      TMPDIR: config,
    });
    const cli = findExecutable("codex", env);
    if (!cli) throw Error(sandboxUnavailable);
    const launch = resolveSpawn(cli, [], env);
    if (launch.via === "cmd") throw Error(sandboxUnavailable);
    // Minimal system libraries, the installed runtime and the project only.
    const allow = new Set([path.dirname(process.execPath)]);
    if (!IS_WINDOWS) allow.add(await realpath(cli));
    const files = [
      '":minimal"="read"',
      ...[...allow].map((file) => q(file) + '="read"'),
      '":workspace_roots"={"."="write",' +
        protectedProjectNames
          .flatMap((name) => [name, "**/" + name])
          .map((name) => q(name) + '="deny"')
          .join(",") +
        "}",
    ];
    const args = [
      ...launch.args,
      ...(IS_WINDOWS ? ["-c", "windows.sandbox=mxc"] : []),
      "sandbox",
      "-C",
      cwd,
      "--include-managed-config",
      "-c",
      "permissions.hub.filesystem={" + files.join(",") + "}",
      "-c",
      "permissions.hub.network.enabled=false",
      "-P",
      "hub",
      "--",
    ];
    // Linux hides the launcher's temp directory. Only the sandboxed
    // command gets this private, writable scratch space in the project.
    if (!IS_WINDOWS) scratch = await mkdtemp(path.join(cwd, ".hub-tmp-"));
    const exec = (command, ms) =>
      new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        // A real pipe is necessary for Node stdout on Linux under seccomp.
        const target = IS_WINDOWS
          ? command
          : [
              "/bin/bash",
              "-o",
              "pipefail",
              "-c",
              'export TMPDIR="$1" TEMP="$1" TMP="$1"; shift; "$@" 2>&1 | /bin/cat',
              "--",
              scratch,
              ...command,
            ];
        const child = spawn(launch.command, [...args, ...target], {
          cwd: config,
          env,
          windowsHide: true,
          detached: !IS_WINDOWS,
          stdio: ["ignore", "pipe", "pipe"],
        });
        trackChild(child, !IS_WINDOWS);
        let stdout = "",
          stderr = "",
          aborted;
        const stop = (reason) => {
          if (aborted) return;
          aborted = reason;
          killProcessTree(child, !IS_WINDOWS);
        };
        const cancel = () => stop("Workspace command cancelled");
        const timer = setTimeout(() => stop("Workspace command timed out"), ms).unref();
        signal?.addEventListener("abort", cancel, { once: true });
        for (const pipe of [child.stdout, child.stderr]) {
          pipe.setEncoding("utf8");
          pipe.on("data", (chunk) => {
            if (aborted) return;
            if (pipe === child.stdout) stdout += chunk;
            else stderr += chunk;
            if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 128 * 1024)
              stop("Workspace command exceeded 128 KiB");
          });
        }
        child.on("error", () => stop("Sandbox launch error"));
        child.on("close", (exitCode) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          if (aborted || exitCode === null) return reject(Error(aborted || "Sandbox stopped"));
          resolve({
            exitCode,
            stdout,
            stderr: stderr.replace(
              /^WARNING: proceeding, even though we could not create PATH aliases:[^\n]*\n/,
              "",
            ),
          });
        });
      });
    const outside = path.join(config, "boundary.txt");
    await writeFile(outside, "probe", { mode: 0o600 });
    const result = await exec([process.execPath, "-e", probe, outside], 30000);
    if (result.exitCode || result.stdout.trim() !== "isolated") throw Error(sandboxUnavailable);
    const [program, ...rest] = argv;
    const file = program === "node" ? process.execPath : findExecutable(program, env);
    if (!file || !path.isAbsolute(file)) throw Error("Command not found on the sandbox host");
    const target = resolveSpawn(file, rest, env);
    if (target.via === "cmd") throw Error("Use an executable instead of a batch file");
    return await exec([target.command, ...target.args], timeoutMs);
  } finally {
    for (const dir of [scratch, config])
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

// A failed test can quote errno names in its title. A bare mention is
// not evidence of a sandbox denial. Match OS diagnostics one line at a time.
export function commandDenied(out) {
  if (!out.exitCode) return false;
  return (out.stderr + "\n" + out.stdout).split(/\r?\n/).some((line) =>
    /^(?:(?:\w*Error:\s*)?(?:EPERM|EROFS|EACCES):\s|(?:PermissionError|OSError): \[Errno (?:1|13|30)\] |[^:\r\n]+:.*:\s*(?:permission denied|operation not permitted|read-only file system)\s*$)/i.test(
      line.trim(),
    ),
  );
}

export function registerWorkspaceRun(server, cwd) {
  server.registerTool(
    "workspace_run",
    {
      description:
        'Execute a command in the assigned project through the local filesystem and network sandbox. Pass argv, e.g. ["node","--test"]. No host shell fallback. Output limit 128 KiB.',
      inputSchema: z.strictObject({
        argv: z
          .array(
            z
              .string()
              .max(16384)
              .refine((s) => !s.includes("\0")),
          )
          .nonempty()
          .max(128),
        timeoutMs: z.number().int().min(1000).max(600000).optional(),
      }),
    },
    async ({ argv, timeoutMs }, extra) => {
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(argv[0])) throw Error("Use an executable name");
      const out = await runWorkspace(cwd, argv, extra.signal, timeoutMs);
      if (commandDenied(out)) {
        out.code = "PERMISSION_DENIED";
        out.error = "Command access denied. For file inputs, use the assigned project directory. " + pathHelp;
      }
      return { isError: !!out.exitCode, content: [{ type: "text", text: JSON.stringify(out) }] };
    },
  );
}
