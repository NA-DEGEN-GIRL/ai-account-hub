import { spawn } from "node:child_process";
import { access, constants, mkdtemp, writeFile, realpath, rm } from "node:fs/promises";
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
const local=require("node:path").join(process.platform==="linux"?require("node:os").tmpdir():".",
  ".hub-check-"+require("node:crypto").randomUUID());
fs.writeFileSync(local,"x",{flag:"wx"});fs.unlinkSync(local);
for(const action of [()=>fs.readFileSync(process.argv[1]),()=>fs.appendFileSync(process.argv[1],"")]){
 try{action();process.exit(2)}catch(e){if(!["EACCES","EPERM","EROFS","ENOENT"].includes(e.code))process.exit(3)}
}
fs.writeSync(1,"isolated")`;

// Both execution paths retain the same deadline, cancellation and output bounds.
function execute(launch, cwd, env, signal, ms, sandbox) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(launch.command, launch.args, {
      cwd,
      env,
      windowsHide: true,
      windowsVerbatimArguments: launch.verbatim,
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
    child.on("error", (e) => stop(sandbox ? "Sandbox launch error" : "Host launch failed: " + e.code));
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (aborted || exitCode === null) return reject(Error(aborted || "Workspace command stopped"));
      resolve({
        exitCode,
        stdout,
        stderr: sandbox ? stderr.replace(
          /^WARNING: proceeding, even though we could not create PATH aliases:[^\n]*\n/,
          "",
        ) : stderr,
      });
    });
  });
}

async function runHost(cwd, [program, ...args], signal, timeoutMs = 120000) {
  signal?.throwIfAborted();
  if (path.relative(await realpath(cwd), cwd)) throw Error("Workspace path changed");
  // Inherit the machine's program search path and user directories, not
  // the delegated CLI's provider keys, Hub secrets or startup hooks.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => live.test(k) ||
    /^(?:HOME|USERPROFILE|USER|LOGNAME|SHELL|TEMP|TMP|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|NO_PROXY|HTTPS?_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i.test(k)));
  const name = /[\\/]/.test(program) ? path.resolve(cwd, program) : program;
  const file = name === "node" ? process.execPath : findExecutable(name, env);
  if (!file) throw Error("Host program not found. Use an executable on PATH or its installed path.");
  return execute(resolveSpawn(file, args, env), cwd, env, signal, timeoutMs, false);
}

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
    // Give the command its own empty scratch directory. Keep the launcher's
    // configuration and every other temporary file outside the sandbox.
    let projectAccess = "write";
    if (!IS_WINDOWS) {
      scratch = await mkdtemp(path.join(tmpdir(), "hub-scratch-"));
      try {
        await access(cwd, constants.W_OK);
      } catch (error) {
        if (!["EACCES", "EROFS"].includes(error.code)) throw error;
        projectAccess = "read";
      }
    }
    const allow = new Set([path.dirname(process.execPath)]);
    if (!IS_WINDOWS) allow.add(await realpath(cli));
    const files = [
      '":minimal"="read"',
      ...(scratch ? [q(scratch) + '="write"'] : []),
      ...[...allow].map((file) => q(file) + '="read"'),
      '":workspace_roots"={"."=' + q(projectAccess) + "," +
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
    const exec = (command, ms) => {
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
      return execute({ ...launch, args: [...args, ...target] }, config, env, signal, ms, true);
    };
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
  return (out.stderr + "\n" + out.stdout).split(/\r?\n/).some((line) => {
    const text = line.trim();
    return /^\[?(?:\w*Error:\s*)?(?:EPERM|EROFS|EACCES):\s/i.test(text) ||
      /^(?:\w*Error:\s*)?(?:listen|connect|bind) (?:EPERM|EACCES):\s/i.test(text) ||
      /^npm (?:error|ERR!) code (?:EPERM|EACCES|EROFS)$/i.test(text) ||
      /(?:^|:\s*)(?:permission denied|operation not permitted|read-only file system) \(os error (?:1|13|30)\)$/i.test(text) ||
      /^(?:PermissionError|OSError): \[Errno (?:1|13|30)\] /i.test(text) ||
      /^(?:[^:\r\n]+:.*|(?:open|stat|mkdir|unlink|rename|remove|read|write|exec)\s+.+):\s*(?:permission denied|operation not permitted|read-only file system)$/i.test(text) ||
      /^[\w.]+Exception:\s*.+\((?:permission denied|operation not permitted|read-only file system)\)$/i.test(text);
  });
}

export function registerWorkspaceRun(server, cwd, hub) {
  const host = hub.workspaceExecution === "host";
  server.registerTool(
    "workspace_run",
    {
      description: host
        ? 'Run a command directly on the Hub host with normal user file and network access. Project cwd. Use argv with a program name or path, e.g. ["node","--test"]. Output limit 128 KiB.'
        : 'Execute a command in the assigned project through the local filesystem and network sandbox. Pass argv, e.g. ["node","--test"]. No host shell fallback. Output limit 128 KiB.',
      inputSchema: z.strictObject({
        argv: z
          .array(
            z
              .string()
              .max(16384)
              .regex(/^[^\0]*$/),
          )
          .nonempty()
          .max(128),
        timeoutMs: z.number().int().min(1000).max(600000).optional()
          .describe('Optional command timeout in milliseconds, outside the argv array. Example: {"argv":["node","--version"],"timeoutMs":30000}'),
      }),
    },
    async ({ argv, timeoutMs }, extra) => {
      if (!argv[0] || (!host && !/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(argv[0])))
        throw Error("Use an executable name");
      if (hub.readWorkspaceExecution() !== hub.workspaceExecution)
        throw Error("Workspace execution changed. Restart Hub and start a new session.");
      const out = await (host ? runHost : runWorkspace)(cwd, argv, extra.signal, timeoutMs);
      out.execution = hub.workspaceExecution;
      if (!host && commandDenied(out)) {
        out.code = "PERMISSION_DENIED";
        out.error = "Command access denied. For file inputs, use the assigned project directory. " + pathHelp;
      }
      return { isError: !!out.exitCode, content: [{ type: "text", text: JSON.stringify(out) }] };
    },
  );
}
