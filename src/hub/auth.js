import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import path from "node:path";
import { z } from "zod";
import { hasSession } from "../core.js";
import { childEnv, findExecutable, killProcessTree, resolveSpawn, runCommand } from "../process.js";
import { PROVIDERS } from "../providers.js";
import { login, probeUnderLock, usable } from "./accounts.js";
import { withAccount } from "./context.js";
import { acquire, BusyError, pinned, serialized, unpin } from "./locks.js";
import { accountId, privateDir, registrationId, RegistrationChangedError } from "./store.js";

export const cliPath = fileURLToPath(new URL("../../bin/ai-account-hub.js", import.meta.url));
const request = z
  .object({
    id: accountId,
    action: z.enum(["login", "relogin", "logout"]),
    confirm: z.literal(true),
    expectedRegistration: registrationId.optional(),
  })
  .strict();
export class AuthError extends Error {}
const commands = {
  codex: ["logout"],
  claude: ["auth", "logout"],
  antigravity: ["--no-server", "logout"],
  grok: ["logout"],
  muse: ["logout"],
};
const loginDir = (hub, a) => privateDir(path.join(hub.state, "auth-checks", a.id));
const requiresTerminal = (a) => ["claude", "antigravity"].includes(a.provider);
const signedIn = (s) => usable(s) || ["quota-exhausted", "plugin-missing"].includes(s);

function manualCommand(hub, a, action) {
  const quote = (s) => "'" + s.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
  return ["node", quote(cliPath), "--home", quote(hub.home), action, hub.callId(a.id), "--device"].join(" ");
}

// The UI gets only the challenge fields intended for a human, never a CLI transcript.
export function challenge(provider, text) {
  const clean = stripVTControlCharacters(text).replaceAll("\r", "");
  const code = clean.match(/^\s*([A-Z0-9]{4}-[A-Z0-9]{4,5})[ \t]*\n/m)?.[1];
  for (const match of clean.matchAll(/https:\/\/[^\s<>"']{1,4096}(?=\s)/g)) {
    let u;
    try {
      u = new URL(match[0]);
    } catch {
      continue;
    }
    if (u.username || u.password || u.hash) continue;
    if (
      provider === "codex" &&
      u.origin === "https://auth.openai.com" &&
      u.pathname === "/codex/device" &&
      code
    )
      return { url: u.origin + u.pathname, code };
    if (
      provider === "muse" &&
      u.origin === "https://auth.meta.com" &&
      u.pathname === "/oauth/device/" &&
      code
    ) {
      const short = u.searchParams.get("code");
      if (short && short.replaceAll("-", "").toUpperCase() !== code.replace("-", "")) continue;
      return { url: u.origin + u.pathname + "?code=" + encodeURIComponent(short || code), code };
    }
    if (
      provider === "grok" &&
      u.origin === "https://cursor.com" &&
      u.pathname === "/api/auth/login" &&
      [...u.searchParams.keys()].every((k) => ["redirect_uri", "force_authkit"].includes(k)) &&
      u.searchParams.getAll("redirect_uri").length === 1
    ) {
      const redirect = u.searchParams.get("redirect_uri");
      if (!redirect.startsWith("/loginDeepControl?")) continue;
      const target = new URL(redirect, u.origin);
      if (target.searchParams.get("redirectTarget") !== "cli" || target.hash) continue;
      if (!target.searchParams.get("challenge") || !target.searchParams.get("uuid")) continue;
      return { url: u.href };
    }
  }
  return null;
}

// Run only the provider's fixed login verb in a fresh interactive Windows console.
// Start-Process gives the child its own stdin instead of the service's log handles.
// Cache Handle before WaitForExit so Windows PowerShell 5.1 retains ExitCode.
// Start-Process -Wait would also wait for browsers opened by the provider.
export function windowsLogin(executable, a) {
  const verb = a.provider === "claude" ? "auth login" : "--no-server login";
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$Host.UI.RawUI.WindowTitle = $env:AI_HUB_LOGIN_TITLE",
    "Write-Host $env:AI_HUB_LOGIN_TITLE",
    "& $env:AI_HUB_LOGIN_EXE " + verb,
    "if (!$? -or $null -eq $LASTEXITCODE) { exit 1 }",
    "exit $LASTEXITCODE",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return {
    command: path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; $p = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile -EncodedCommand " +
        encoded +
        "' -WindowStyle Normal -PassThru; $null = $p.Handle; $p.WaitForExit(); " +
        "if ($null -eq $p.ExitCode) { exit 1 }; exit $p.ExitCode",
    ],
    extra: {
      AI_HUB_LOGIN_EXE: executable,
      AI_HUB_LOGIN_TITLE: "AI Account Hub - " + a.provider + " / " + a.id,
    },
  };
}
async function webLogin(hub, a, signal, publish) {
  const env = childEnv();
  const cmd = PROVIDERS[a.provider].executable;
  const executable = findExecutable(cmd, env);
  if (!executable) throw new AuthError("공급자 CLI가 설치되어 있지 않습니다.");
  const terminal = requiresTerminal(a);
  const launch = terminal
    ? windowsLogin(executable, a)
    : resolveSpawn(cmd, a.provider === "muse" ? ["login"] : ["login", "--device-auth"], env);
  signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    const group = process.platform !== "win32";
    const child = spawn(launch.command, launch.args, {
      cwd: loginDir(hub, a),
      env: { ...env, ...launch.extra },
      detached: group,
      windowsHide: true,
      windowsVerbatimArguments: launch.verbatim,
      stdio: terminal ? "ignore" : ["ignore", "pipe", "pipe"],
    });
    const abort = () => killProcessTree(child, group);
    signal.addEventListener("abort", abort, { once: true });
    let displayed = false;
    // A changed provider prompt should offer the terminal fallback promptly.
    const firstPrompt = terminal
      ? null
      : setTimeout(() => {
          if (!displayed) abort();
        }, 45000);
    firstPrompt?.unref();
    if (terminal) publish({ message: "Windows에 열린 로그인 창에서 인증을 완료하세요." });
    let buffer = "";
    for (const stream of terminal ? [] : [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        if (displayed || signal.aborted) return;
        buffer = (buffer + chunk).slice(-16384);
        const info = challenge(a.provider, buffer);
        if (info) {
          displayed = true;
          publish({ ...info, message: "공급자 페이지에서 로그인을 완료하면 자동으로 확인합니다." });
        }
      });
    }
    const finish = (code) => {
      clearTimeout(firstPrompt);
      signal.removeEventListener("abort", abort);
      if (!signal.aborted && code === 0) resolve();
      else reject(new AuthError("로그인을 완료하지 못했습니다."));
    };
    child.once("error", () => {
      if (!child.pid) finish(null);
    });
    child.once("close", finish);
  });
}

async function signOut(hub, a, signal) {
  const cmd = PROVIDERS[a.provider].executable;
  if (!findExecutable(cmd)) throw new AuthError("공급자 CLI가 설치되어 있지 않습니다.");
  const result = await runCommand(cmd, commands[a.provider], {
    cwd: loginDir(hub, a),
    timeoutMs: 45000,
    signal,
    killTree: true,
    allowFailure: true,
  });
  if (result.code !== 0)
    throw new AuthError("공급자 CLI에서 로그아웃하지 못했습니다. 상태를 다시 확인하세요.");
}

// The auth lease blocks new submissions for this account. Match dispatch's
// session lease as well, so another process cannot rebind a name during lookup.
export async function checkPins(hub, a, signal, sessionExists = hasSession) {
  const pins = hub.db.prepare("SELECT provider,session FROM pin WHERE accountId=?");
  for (const { provider, session } of pins.all(a.id)) {
    signal.throwIfAborted();
    const release = acquire(hub, "session:" + provider + ":" + session);
    if (!release) throw new AuthError(`tmux 세션 ${session}에서 작업 중입니다. 잠시 후 다시 시도하세요.`);
    try {
      if (pinned(hub, provider, session) !== a.id) continue;
      let live;
      try {
        live = await withAccount(
          hub,
          a,
          () => sessionExists({ provider, sessionName: session, strict: true }),
          { localOnly: true },
        );
      } catch {
        // A failed probe cannot prove that a session is gone.
      }
      signal.throwIfAborted();
      if (live === true)
        throw new AuthError(
          `tmux 세션 ${session}이 실행 중입니다. 작업을 마친 뒤 llm_tmux_kill(provider="${provider}", sessionName="${session}")로 종료하세요.`,
        );
      if (live !== false)
        throw new AuthError(
          `tmux 세션 ${session}의 상태를 확인할 수 없습니다. tmux 설치와 권한을 확인하세요.`,
        );
      // One conditional DELETE also protects pins reassigned to another account.
      unpin(hub, provider, session, a.id);
    } finally {
      release();
    }
  }
  if (pins.get(a.id)) throw new AuthError("tmux 세션 연결이 변경되었습니다. 다시 시도하세요.");
}

// Block credential changes while another hub process is using the same account.
export async function changeLogin(
  hub,
  a,
  action,
  {
    signal = hub.stopping.signal,
    expectedRegistration,
    interactive = false,
    device = false,
    publish = () => {},
    start = webLogin,
    end = signOut,
    check = probeUnderLock,
    sessionExists = hasSession,
  } = {},
) {
  if (a.mode === "local") throw new AuthError("로컬 모델은 로그인 없이 사용합니다.");
  if (a.mode === "key") throw new AuthError("API 키 계정은 계정 관리에서 설정하세요.");
  if (!["login", "logout", "relogin"].includes(action)) throw new AuthError("지원하지 않는 작업입니다.");
  const release = acquire(hub, "auth:" + a.id, { excludes: "use:" + a.id + ":*" });
  if (!release) throw new AuthError("이 계정으로 진행 중인 작업이 있습니다. 완료 후 다시 시도하세요.");
  try {
    hub.assertRegistration(a.id, expectedRegistration);
    await checkPins(hub, a, signal, sessionExists);
    return await serialized(
      hub,
      "probe:" + a.id,
      signal,
      async () => {
        signal.throwIfAborted();
        let status;
        hub.markLoginChange(a.id);
        try {
          await withAccount(hub, a, async () => {
            if (action !== "login") {
              publish({ message: "로그아웃하는 중입니다." });
              await end(hub, a, signal);
              hub.clearLoginState(a.id);
            }
            if (action !== "logout") {
              signal.throwIfAborted();
              publish({ message: "로그인을 준비하는 중입니다." });
              if (interactive) await login(hub, a, device, signal);
              else await start(hub, a, signal, publish);
              // A cancelled login may have left the same credentials in place.
              if (action === "login") hub.clearLoginState(a.id);
            }
          });
        } finally {
          // Even a cancelled re-login can have invalidated the previous credentials.
          try {
            if (!hub.draining) status = await check(hub, a, "chat", hub.stopping.signal);
          } finally {
            hub.markLoginChange(a.id);
          }
        }
        signal.throwIfAborted();
        if (action === "logout" ? status !== "login-required" : !signedIn(status))
          throw new AuthError("인증 상태를 확인할 수 없습니다. 상태 확인을 다시 실행하세요.");
        return status;
      },
      20000,
    );
  } catch (e) {
    if (e instanceof RegistrationChangedError) throw new AuthError(e.message);
    if (e instanceof AuthError) throw e;
    if (e instanceof BusyError)
      throw new AuthError("인증 상태 확인이 진행 중입니다. 잠시 후 다시 시도하세요.");
    throw new AuthError("공급자 인증 작업을 완료하지 못했습니다.");
  } finally {
    release();
  }
}

export function authManager(hub, perform = changeLogin) {
  const jobs = new Map();
  const status = (id) => jobs.get(id)?.result ?? { state: "idle" };
  function begin(data) {
    const { id, action, expectedRegistration } = request.parse(data);
    hub.assertRegistration(id, expectedRegistration);
    const a = hub.get(id);
    if (a.mode === "local") throw new AuthError("로컬 모델은 로그인 없이 사용합니다.");
    if (a.mode === "key") throw new AuthError("API 키 계정은 계정 관리에서 설정하세요.");
    if (hub.draining) throw new AuthError("서버가 종료 중입니다.");
    if (status(id).state === "pending") throw new AuthError("이미 인증 작업이 진행 중입니다.");
    if (action !== "logout" && requiresTerminal(a) && process.platform !== "win32")
      return {
        state: "idle",
        action,
        message: "서버의 SSH 터미널에서 이 명령을 실행하세요.",
        command: manualCommand(hub, a, action),
      };
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      hub.stopping.signal,
      AbortSignal.timeout(15 * 60 * 1000),
    ]);
    const job = { controller, result: { state: "pending", action, message: "요청을 처리하는 중입니다." } };
    jobs.set(id, job);
    const publish = (details) => {
      if (!signal.aborted) job.result = { state: "pending", action, ...details };
    };
    const work = (async () => {
      try {
        await perform(hub, a, action, { signal, publish, expectedRegistration });
        job.result = {
          state: "done",
          action,
          message: action === "logout" ? "로그아웃했습니다." : "로그인했습니다.",
        };
      } catch (e) {
        const message = signal.aborted
          ? controller.signal.aborted
            ? "인증 작업을 취소했습니다. 현재 로그인 상태를 확인하세요."
            : "인증 시간이 만료되었습니다."
          : e instanceof AuthError
            ? e.message
            : "인증 작업을 완료하지 못했습니다.";
        job.result = { state: "error", action, message };
        if (
          action !== "logout" &&
          !signal.aborted &&
          e instanceof AuthError &&
          e.message === "로그인을 완료하지 못했습니다."
        ) {
          job.result.command = manualCommand(hub, a, "login");
          job.result.loginRevision =
            hub.db.prepare("SELECT revision FROM login_revision WHERE accountId=?").get(id)?.revision ?? 0;
        }
      }
      // Keep at most one sanitized outcome per registered account. Background
      // tabs can sleep for longer than the provider login itself.
      delete job.controller;
    })();
    hub.activeRequests.add(work);
    work.finally(() => hub.activeRequests.delete(work));
    return job.result;
  }
  function cancel(id) {
    const job = jobs.get(id);
    if (job?.result.state === "pending") {
      job.result = { state: "pending", action: job.result.action, message: "인증 작업을 취소하고 있습니다." };
      job.controller?.abort();
    }
    return status(id);
  }
  function checked(id, loginState) {
    if (signedIn(loginState) && status(id).command) jobs.delete(id);
  }
  return { status, begin, cancel, checked, forget: (id) => jobs.delete(id) };
}
