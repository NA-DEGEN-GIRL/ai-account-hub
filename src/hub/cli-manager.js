import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { findExecutable, killProcessTree, resolveSpawn } from "../process.js";
import { environment } from "./context.js";
import { privateDir } from "./store.js";

const windows = process.platform === "win32";
const commands = { codex: "codex", claude: "claude", antigravity: "agy", grok: "grok", muse: "muse" };
const limit = 64 * 1024;
const versionPattern = /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-(?:R\d{1,8}|alpha|beta|rc)(?:\.\d{1,8})?)?$/;
const version = (s) => (typeof s === "string" && versionPattern.test(s) ? s : null);

function newer(a, b) {
  const parts = (s) => {
    const [base, tag = ""] = s.split("-");
    const [label, build = "0"] = tag.split(".");
    return [
      ...base.split(".").map(Number),
      label.startsWith("R") ? 4 : ["alpha", "beta", "rc", ""].indexOf(label),
      Number(label.slice(1)) || 0,
      Number(build),
    ];
  };
  const left = parts(a),
    right = parts(b);
  return (left.map((n, i) => n - right[i]).find((n) => n !== 0) ?? 0) > 0;
}

function smallFile(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size > limit) throw Error("Invalid CLI metadata");
  return readFileSync(file, "utf8").trim();
}

// Native Claude Code and 'claude update' share the user setting. Older installs
// may have no settings file or no channel key, in which case the CLI uses latest.
function claudeChannel(file) {
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return "latest";
    const settings = JSON.parse(smallFile(file));
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
    const channel = settings.autoUpdatesChannel;
    if (channel === undefined) return "latest";
    return channel === "latest" || channel === "stable" ? channel : null;
  } catch {
    return null;
  }
}

// Maintenance never inherits account keys, host sessions or a request working directory.
// Keep pipes bounded even when a CLI hangs or emits progress for a long download.
function execute(command, args, { env, cwd, signal, timeoutMs, verbatim, updating }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", updating ? "ignore" : "pipe", "ignore"],
      env,
      cwd,
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
      detached: !windows,
    });
    let finished = false,
      stopping = false,
      size = 0;
    const chunks = [];
    function finish(ok) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (ok && !stopping) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(Error("CLI command failed"));
    }
    function stop() {
      if (finished || stopping) return;
      stopping = true;
      // Keep the maintenance lease until the process tree has had time to exit.
      clearTimeout(timer);
      timer = setTimeout(() => finish(false), 5000);
      killProcessTree(child, !windows);
    }
    let timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    child.stdout?.on("data", (chunk) => {
      if (finished || stopping) return;
      size += chunk.length;
      if (size > limit) stop();
      else chunks.push(chunk);
    });
    child.stdout?.on("error", stop);
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0));
  });
}

async function release(provider, fetchImpl, signal, channel) {
  // Google publishes one manifest per platform through the official agy bootstrapper.
  const os = windows ? "windows" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const url = {
    codex: "https://registry.npmjs.org/@openai%2Fcodex/latest",
    claude: "https://downloads.claude.ai/claude-code-releases/" + channel,
    antigravity:
      "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/" +
      os +
      "_" +
      arch +
      ".json",
    muse: "https://api.meta.ai/muse-code/channels/muse-stable",
  }[provider];
  const timeout = AbortSignal.timeout(10000);
  const response = await fetchImpl(url, {
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    redirect: "error",
    credentials: "omit",
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (provider === "claude") return version(text);
  const info = JSON.parse(text);
  if (provider === "muse" && info.channel !== "muse-stable") return null;
  if (provider === "codex" && info.name !== "@openai/codex") return null;
  return version(info.version);
}

function scopedEnv(hub, provider, file) {
  const env = environment(hub, { mode: "system", provider });
  // Only system tools and the active installation are needed by native launchers.
  const dirs = windows
    ? [path.join(process.env.SystemRoot, "System32"), process.env.SystemRoot]
    : ["/usr/local/bin", "/usr/bin", "/bin"];
  for (const key of Object.keys(env)) {
    if (/^(?:PATH|https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_.*)$/i.test(key)) delete env[key];
  }
  env.PATH = [...dirs, path.dirname(process.execPath), path.dirname(file)].join(path.delimiter);
  env.NO_COLOR = "1";
  env.CI = "1";
  return env;
}

class NpmWriteDenied extends Error {}

function npmRecipe(file, launch, cwd, find) {
  // Bind both the package and the destination to the shim used for inference.
  // Never use the user's default npm prefix (it may be a different copy).
  // A PATH entry can be a symlink to the actual global bin directory. Resolve
  // the directory independently of the executable so npm link and wrappers
  // pointing at another prefix cannot select an arbitrary install destination.
  const bin = windows ? path.dirname(file) : realpathSync(path.dirname(file));
  const prefix = windows ? bin : path.dirname(bin);
  const modules = windows ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules");
  const pkg = path.join(modules, "@openai", "codex");
  const script = windows ? launch.args[0] : realpathSync(file);
  if (
    (windows && launch.via !== "npm-shim") ||
    (!windows && (path.basename(file) !== "codex" || path.basename(bin) !== "bin")) ||
    path.relative(path.join(pkg, "bin", "codex.js"), script) !== "" ||
    !lstatSync(pkg).isDirectory() ||
    JSON.parse(smallFile(path.join(pkg, "package.json"))).name !== "@openai/codex"
  )
    return null;
  if (!windows) {
    // npm must replace the bin link and create/rename entries in both directories.
    // Ask the OS, so ACLs and group permissions of the running service are honored.
    try {
      for (const dir of [bin, modules, path.dirname(pkg)]) accessSync(dir, constants.W_OK | constants.X_OK);
    } catch {
      throw new NpmWriteDenied();
    }
  }
  const npm = windows
    ? path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
    : realpathSync(find("npm"));
  if (!npm.endsWith(path.sep + path.join("npm", "bin", "npm-cli.js")) || !statSync(npm).isFile()) return null;
  const userConfig = path.join(cwd, "empty-user.npmrc"),
    globalConfig = path.join(cwd, "empty-global.npmrc");
  if ([userConfig, globalConfig].some((file) => lstatSync(file, { throwIfNoEntry: false }))) return null;
  return {
    method: "npm 전역 설치",
    command: process.execPath,
    args: [
      npm,
      "install",
      "--global",
      "--prefix",
      prefix,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--registry=https://registry.npmjs.org",
      "--userconfig",
      userConfig,
      "--globalconfig",
      globalConfig,
      "@openai/codex@latest",
    ],
  };
}

function recipe(provider, file, launch, cwd, find) {
  if (provider === "muse") {
    const dir = path.dirname(file);
    const launcher = windows ? path.join(dir, ".muse-launcher.ps1") : file;
    const channel = JSON.parse(smallFile(path.join(dir, ".muse-release-info.json"))).channel;
    const channelFile = path.join(dir, ".muse-channel");
    if (lstatSync(channelFile, { throwIfNoEntry: false }) && smallFile(channelFile) !== channel) return null;
    if (channel !== "muse-stable" || !smallFile(launcher).includes("MUSE_SYNC_UPDATE")) return null;
    return {
      method: "Muse 공식 런처",
      command: launch.command,
      args: launch.args,
      verbatim: launch.verbatim,
      extra: { MUSE_SYNC_UPDATE: "1", MUSE_LOGIN: "0", MUSE_CHANNEL: "muse-stable" },
    };
  }
  if (provider === "codex") {
    const standalone = path.join(homedir(), ".codex", "packages", "standalone") + path.sep;
    if (!realpathSync(file).startsWith(standalone)) return npmRecipe(file, launch, cwd, find);
  }
  if (launch.via !== "direct" || (windows && !file.toLowerCase().endsWith(".exe"))) return null;
  return { method: commands[provider] + " update", command: file, args: ["update"] };
}

function sameTarget(one, two) {
  return (
    !!one && !!two && one.command === two.command && JSON.stringify(one.args) === JSON.stringify(two.args)
  );
}

export function createCliManager(
  hub,
  {
    find = findExecutable,
    run = execute,
    fetch: fetchImpl = globalThis.fetch,
    claudeSettings = path.join(homedir(), ".claude", "settings.json"),
  } = {},
) {
  const signal = hub.stopping?.signal;
  const checkedTargets = new Map();
  const invoke = (target, options, timeoutMs) =>
    run(target.command, target.args, {
      ...options,
      timeoutMs,
      verbatim: target.verbatim ?? false,
      signal: options.updating || options.verifying ? undefined : signal,
      env: { ...options.env, ...target.extra },
    });

  async function inspect(provider, latest, verifying = false) {
    if (typeof provider !== "string" || !Object.hasOwn(commands, provider))
      throw Error("Unknown CLI provider");
    const info = {
      provider,
      installed: null,
      latest: null,
      canUpdate: false,
      updateAvailable: null,
      method: "확인 불가",
      checkedAt: Date.now(),
    };
    const channel = provider === "claude" ? claudeChannel(claudeSettings) : undefined;
    let plan, options;
    try {
      const selected = find(commands[provider]);
      if (!selected) info.message = "이 호스트에서 CLI를 찾을 수 없습니다.";
      else {
        if (!path.isAbsolute(selected) || /^[\\/]{2}/.test(selected)) throw Error("Unsupported CLI path");
        // The Unix Muse launcher stores its active release beside the real
        // script. Pin that path both for metadata reads and a confirmed launch.
        const file = !windows && provider === "muse" ? realpathSync(selected) : selected;
        if ([selected, file].some((p) => /[\\/]node_modules[\\/]\.bin[\\/]/i.test(p)))
          throw Error("Unsupported CLI path");
        options = {
          cwd: privateDir(path.join(hub.state, "cli-maintenance")),
          env: scopedEnv(hub, provider, file),
          verifying,
        };
        const launch = resolveSpawn(file, ["--version"], options.env);
        if (provider === "muse") {
          // Even --version on the Muse launcher can install a new release.
          const dir = path.dirname(file);
          info.installed = version(smallFile(path.join(dir, ".muse-version")));
          if (
            !info.installed ||
            !statSync(path.join(dir, "muse-bin-" + info.installed + (windows ? ".exe" : ""))).isFile()
          )
            throw Error("Missing active Muse release");
        } else {
          if (launch.via === "cmd") throw Error("Unknown CLI wrapper");
          const output = stripVTControlCharacters(
            await invoke(
              { ...launch, extra: { DISABLE_AUTOUPDATER: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true" } },
              options,
              12000,
            ),
          ).trim();
          const match =
            /^(?:codex-cli |grok |agy |claude )?(\S+)(?:\s+\([^\r\n]*\)(?: \[unified\])?)?$/i.exec(output);
          info.installed = version(match?.[1]);
          if (!info.installed) throw Error("Unknown CLI version");
        }
        info.method = "수동 업데이트";
        try {
          plan = recipe(provider, file, launch, options.cwd, find);
        } catch (error) {
          if (error instanceof NpmWriteDenied)
            info.message =
              "현재 사용자에게 npm 전역 설치 폴더의 쓰기 권한이 없습니다. 설치한 계정으로 직접 업데이트해 주세요.";
        }
        if (provider === "claude" && !channel) {
          info.message = "Claude Code의 업데이트 채널을 확인할 수 없습니다. 설정에서 채널을 확인해 주세요.";
          plan = null;
        }
        if (plan) {
          info.method = channel ? plan.method + " · " + channel : plan.method;
          info.canUpdate = true;
        } else info.message ??= "이 CLI는 설치에 사용한 도구로 업데이트해 주세요.";
      }
    } catch {
      info.installed = null;
      info.message = "설치된 CLI 버전을 읽지 못했습니다.";
    }
    if (latest) {
      try {
        if (provider === "grok") {
          if (plan) {
            const raw = await invoke({ ...plan, args: ["update", "--check", "--json"] }, options, 15000);
            const data = JSON.parse(raw);
            if (data.currentVersion === info.installed && data.installedVersion === info.installed)
              info.latest = version(data.latestVersion);
          }
        } else if (channel !== null) info.latest = await release(provider, fetchImpl, signal, channel);
      } catch {
        /* Do not forward network or process errors. */
      }
      if (!info.latest) info.message ??= "최신 버전을 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.";
    }
    if (info.installed && info.latest) info.updateAvailable = newer(info.latest, info.installed);
    info.checkedAt = Date.now();
    return { info, plan, options };
  }

  async function update(provider, expectedVersion) {
    const before = await inspect(provider, true);
    const info = before.info;
    if (!version(expectedVersion) || info.installed !== expectedVersion)
      return { ...info, outcome: "failed", message: "설치 버전을 다시 확인한 뒤 업데이트해 주세요." };
    if (!before.plan) return { ...info, outcome: "manual" };
    const checked = checkedTargets.get(provider);
    if (checked && !sameTarget(checked, before.plan))
      return {
        ...info,
        outcome: "failed",
        message: "확인한 CLI 설치 경로가 변경되었습니다. 버전을 다시 확인해 주세요.",
      };
    if (!info.latest) return { ...info, outcome: "failed" };
    if (!info.updateAvailable) return { ...info, outcome: "unchanged", message: "이미 최신 버전입니다." };
    // Re-check after network access, immediately before the only mutating call.
    const current = await inspect(provider, false);
    if (signal?.aborted)
      return { ...info, outcome: "failed", message: "서비스 종료 요청으로 업데이트를 시작하지 않았습니다." };
    if (
      current.info.installed !== expectedVersion ||
      current.info.method !== info.method ||
      !sameTarget(current.plan, before.plan)
    )
      return {
        ...current.info,
        outcome: "failed",
        message: "CLI 설치 정보가 변경되었습니다. 다시 확인해 주세요.",
      };
    let ok = true;
    try {
      // Once an installer can be replacing files, ordinary server shutdown must
      // drain it and its verification under the same lease. Only the independent
      // 30-minute watchdog may stop a hung installer.
      await invoke(current.plan, { ...current.options, updating: true }, 30 * 60 * 1000);
    } catch {
      ok = false;
    }
    const { info: after, plan: verifiedPlan } = await inspect(provider, false, true);
    if (
      !windows &&
      (provider === "muse" || current.plan.args.includes("--prefix")) &&
      !sameTarget(verifiedPlan, current.plan)
    )
      return {
        ...after,
        outcome: "failed",
        message: "업데이트를 확인하는 동안 CLI 설치 경로가 변경되었습니다. 버전을 다시 확인해 주세요.",
      };
    after.latest = provider === "claude" && after.method !== info.method ? null : info.latest;
    after.updateAvailable = after.installed && after.latest ? newer(after.latest, after.installed) : null;
    if (ok && after.installed && newer(after.installed, expectedVersion))
      return { ...after, outcome: "updated", message: "설치 버전이 변경되었습니다." };
    return {
      ...after,
      outcome: ok && after.installed === expectedVersion ? "manual" : "failed",
      ...(before.plan.args[0] === "update" ? { manualCommand: commands[provider] + " update" } : {}),
      message:
        "업데이트를 확인하지 못했습니다. 사용 중인 CLI를 닫고 다시 시도하거나 터미널에서 확인해 주세요.",
    };
  }
  return {
    async check(provider, { latest = false } = {}) {
      const { info, plan } = await inspect(provider, latest);
      // The public response intentionally omits local paths. Keep the target
      // bound to the displayed version even when a link changes to another copy.
      if (!windows && (provider === "muse" || provider === "codex")) checkedTargets.set(provider, plan);
      return info;
    },
    update,
  };
}
