import { current } from "./hub/context.js";
import { spawn, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { IS_WINDOWS, LlmRouterError, normalizeTimeout } from "./runtime.js";

// Variables that tie a process to the Claude Code session that launched the
// MCP server. Provider CLIs started from here must not inherit them.
export const HOST_SESSION_ENV = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
  "CLAUDE_CODE_TERMINAL_MCP_TOOLS",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_PID"
]);

const executableCache = new Map();
// Headless CLIs still running, so a shutting-down server can end them.
const liveChildren = new Map();

export function trackChild(child, groupKill) {
  liveChildren.set(child, groupKill);
  child.once("close", () => liveChildren.delete(child));
}

export async function runCommand(command, args = [], options = {}) {
  const timeoutMs = normalizeTimeout(options.timeoutMs, 15000);
  const env = childEnv(options.env);
  let launch;
  try {
    launch = resolveSpawn(command, args, env);
    if (options.noCmd && launch.via === "cmd")
      throw Error("Restricted chat requires a native executable or npm shim.");
  } catch (error) {
    // No process exists at this point. Preserve the diagnostic for the
    // caller without forwarding the argument list into the job journal.
    throw new LlmRouterError(error.message, { command, notSubmitted: true, code: "SPAWN_SETUP" });
  }
  const groupKill = Boolean(options.killTree) && !IS_WINDOWS;
  const startedAt = Date.now();

  if (options.signal?.aborted) {
    throw new LlmRouterError("request was cancelled", { command, args, cancelled: true, notSubmitted: true });
  }

  return await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(launch.command, launch.args, {
        cwd: options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: launch.verbatim,
        detached: groupKill
      });
    } catch (error) {
      reject(
        new LlmRouterError(`failed to run command: ${command}`, {
          command,
          args,
          cause: error.message,
          notSubmitted: true
        })
      );
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    if (options.killTree) {
      // Until it exits, not until we stop waiting: a killed process group may
      // ignore SIGTERM, and a shutdown must still find it.
      trackChild(child, groupKill);
    }

    const finish = (callback) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      callback();
    };

    const timer = setTimeout(() => {
      finish(() => {
        killProcessTree(child, groupKill);
        reject(
          new LlmRouterError(`command timed out after ${timeoutMs}ms`, {
            command,
            args,
            stdout,
            stderr,
            timedOut: true,
            elapsedMs: Date.now() - startedAt
          })
        );
      });
    }, timeoutMs);

    const onAbort = () => {
      finish(() => {
        killProcessTree(child, groupKill);
        reject(
          new LlmRouterError("request was cancelled", {
            command,
            args,
            stdout,
            stderr,
            cancelled: true,
            elapsedMs: Date.now() - startedAt
          })
        );
      });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    if (options.onStdoutLine) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", options.onStdoutLine);
    } else {
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
    }
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    // A child that exits without reading its input closes the pipe early.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      finish(() => {
        reject(
          new LlmRouterError(`failed to run command: ${command}`, {
            command,
            args,
            cause: error.message,
            notSubmitted: !child.pid,
            ...(error.code === "ENOENT" ? { hint: `${command} was not found on PATH` } : {})
          })
        );
      });
    });
    child.on("close", (code, signal) => {
      finish(() => {
        const result = {
          command,
          args,
          code,
          signal,
          stdout,
          stderr,
          elapsedMs: Date.now() - startedAt
        };
        if (code !== 0 && !options.allowFailure) {
          const reason = stderr.trim().split("\n")[0];
          reject(
            new LlmRouterError(
              `command failed: ${command} ${args.join(" ")}${reason ? `: ${reason}` : ""}`,
              { ...result }
            )
          );
          return;
        }
        resolve(result);
      });
    });

    if (options.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}

function envValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

export function childEnv(extra = {}) {
  const scrub = process.env.LLM_ROUTER_MCP_SCRUB_ENV !== "0";
  const env = {};
  for (const [key, value] of Object.entries(current()?.env ?? process.env)) {
    if (value === undefined || (scrub && HOST_SESSION_ENV.has(key.toUpperCase()))) {
      continue;
    }
    env[key] = value;
  }
  // Windows keeps the variable as "Path"; adding "PATH" next to it would leave
  // the child with two.
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") || "PATH";
  const home = os.homedir();
  env[pathKey] = [
    process.env.LLM_ROUTER_MCP_PATH_PREFIX || "",
    path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"),
    // Grok's installer puts it here and only adds it to shell profiles.
    path.join(home, ".grok", "bin"),
    // Fall back to standard Windows install paths in clients launched before
    // installation. Respect an explicit PATH selection for agy and Muse Code.
    ...(IS_WINDOWS && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links")]
      : []),
    env[pathKey] || "",
    ...(IS_WINDOWS && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, "Programs", "muse"), path.join(process.env.LOCALAPPDATA, "agy", "bin")]
      : [])
  ]
    .filter(Boolean)
    .join(path.delimiter);
  return { ...env, ...extra };
}

/**
 * Finds a command on PATH the way a shell would. On Windows this includes
 * PATHEXT, which Node's spawn does not apply, so npm's .cmd shims are found.
 */
export function findExecutable(command, env = childEnv()) {
  const pathValue = envValue(env, "PATH") || "";
  const extensions = IS_WINDOWS
    ? (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .filter(Boolean)
        .map((ext) => ext.toLowerCase())
    : [""];
  const cacheKey = `${command}\0${pathValue}\0${extensions.join(";")}`;
  const cached = executableCache.get(cacheKey);
  if (cached && isRunnableFile(cached)) {
    return cached;
  }

  const bases =
    path.isAbsolute(command) || /[\\/]/.test(command)
      ? [path.resolve(command)]
      : pathValue
          .split(path.delimiter)
          .filter(Boolean)
          .map((dir) => path.join(dir.replace(/^"(.*)"$/, "$1"), command));

  for (const base of bases) {
    const candidates = IS_WINDOWS
      ? [
          ...(extensions.includes(path.extname(base).toLowerCase()) ? [base] : []),
          ...extensions.map((ext) => `${base}${ext}`)
        ]
      : [base];
    for (const candidate of candidates) {
      if (isRunnableFile(candidate)) {
        executableCache.set(cacheKey, candidate);
        return candidate;
      }
    }
  }
  return null;
}

function isRunnableFile(filePath) {
  try {
    if (!fsSync.statSync(filePath).isFile()) {
      return false;
    }
    if (!IS_WINDOWS) {
      fsSync.accessSync(filePath, fsSync.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveSpawn(command, args, env) {
  if (!IS_WINDOWS) {
    return { command, args, verbatim: false, via: "direct" };
  }
  const resolvedPath = findExecutable(command, env);
  if (!resolvedPath) {
    return { command, args, verbatim: false, via: "direct" };
  }
  const ext = path.extname(resolvedPath).toLowerCase();
  if (ext !== ".cmd" && ext !== ".bat") {
    return { command: resolvedPath, args, verbatim: false, via: "direct" };
  }

  // Node refuses to spawn .cmd files without a shell. Run npm shims' scripts
  // with node directly, everything else through cmd.exe.
  const shim = readNpmCmdShim(resolvedPath);
  if (shim) {
    return { command: shim.node, args: [shim.script, ...args], verbatim: false, via: "npm-shim" };
  }
  if (args.some((arg) => /[\r\n]/.test(arg))) {
    throw new LlmRouterError(`cannot pass a multi-line argument through cmd.exe to ${resolvedPath}`, {
      command
    });
  }
  // A batch file parses %* again, and cmd has no escape for a quote inside
  // quotes, so what follows one would run as commands.
  if (args.some((arg) => arg.includes('"'))) {
    throw new LlmRouterError(`cannot pass an argument containing a double quote through cmd.exe to ${resolvedPath}`, {
      command
    });
  }
  const line = [escapeCmdCommand(resolvedPath), ...args.map(escapeCmdArgument)].join(" ");
  return {
    command: envValue(env, "COMSPEC") || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    verbatim: true,
    via: "cmd"
  };
}

function readNpmCmdShim(cmdPath) {
  let text;
  try {
    if (fsSync.statSync(cmdPath).size > 16384) {
      return null;
    }
    text = fsSync.readFileSync(cmdPath, "utf8");
  } catch {
    return null;
  }
  // npm's cmd-shim: "%_prog%" is node unless the script's shebang named
  // another interpreter, and older shims call node directly.
  const usesNode = /SET "_prog=node"/i.test(text) || !/_prog/i.test(text);
  // Variables the shim sets for the script (env -S in its shebang) would be
  // lost when running the script directly.
  const setsVariables = /^[ \t]*@?SET[ \t]+"?(?!dp0=|_prog=|PATHEXT=)[A-Za-z_]/im.test(text);
  if (setsVariables) {
    return null;
  }
  const match =
    /"%_prog%"\s+"%~?dp0%?\\([^"\r\n]+?\.[cm]?js)"\s+%\*/i.exec(text) ||
    /(?:^|[\s(])"?(?:%~?dp0%?\\)?node(?:\.exe)?"?\s+"%~?dp0%?\\([^"\r\n]+?\.[cm]?js)"\s+%\*/im.exec(text);
  if (!match || !usesNode) {
    return null;
  }
  const dir = path.dirname(cmdPath);
  const script = path.join(dir, match[1]);
  if (!isRunnableFile(script)) {
    return null;
  }
  const bundledNode = path.join(dir, "node.exe");
  return { node: isRunnableFile(bundledNode) ? bundledNode : process.execPath, script };
}

// cmd.exe quoting, as done by cross-spawn.
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdCommand(value) {
  return value.replace(CMD_META_CHARS, "^$1");
}

function escapeCmdArgument(value) {
  let arg = String(value);
  arg = arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  arg = arg.replace(/(?=(\\+?)?)\1$/, "$1$1");
  arg = `"${arg}"`;
  return arg.replace(CMD_META_CHARS, "^$1");
}

/** Ends every headless CLI still running; for use while the server exits. */
export function terminateChildren() {
  for (const [child, groupKill] of liveChildren) {
    if (!child.pid) {
      continue;
    }
    if (IS_WINDOWS) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      continue;
    }
    try {
      process.kill(groupKill ? -child.pid : child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  liveChildren.clear();
}

export function killProcessTree(child, groupKill) {
  if (!child.pid) {
    return;
  }
  if (IS_WINDOWS) {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    });
    killer.on("error", () => child.kill());
    return;
  }
  if (groupKill) {
    try {
      process.kill(-child.pid, "SIGTERM");
      setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }, 3000).unref();
      return;
    } catch {
      // Fall through to the single process.
    }
  }
  child.kill("SIGTERM");
}

// A tmux server may still have PATH from before the CLI was installed.
export function resolveTmuxArgv([command, ...args]) {
  const executable = findExecutable(command);
  if (!executable) return [command, ...args];
  const shim = IS_WINDOWS && /\.cmd$/i.test(executable) && readNpmCmdShim(executable);
  return shim ? [shim.node, shim.script, ...args] : [path.resolve(executable), ...args];
}
