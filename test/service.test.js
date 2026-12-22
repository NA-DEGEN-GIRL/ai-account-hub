import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
test("the service installation script parses with the system shell", () => {
  if (process.platform === "win32") {
    const cmd = [
      "$errors=$null",
      "$tokens=$null",
      "[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath 'scripts/windows.ps1').Path,[ref]$tokens,[ref]$errors) | Out-Null",
      "if($errors.Count -gt 0){throw $errors[0]}",
    ].join("; ");
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
      cwd: root,
      windowsHide: true,
      timeout: 30000,
    });
  } else {
    execFileSync("bash", ["-n", "scripts/install-ubuntu.sh"], { cwd: root, timeout: 10000 });
  }
});

if (process.platform === "linux" && process.env.AI_HUB_TEST_SYSTEMD === "1") {
  test("a managed tmux server outlives its systemd service and retains the correct home", async () => {
    const { default: fs } = await import("node:fs/promises");
    const { default: path } = await import("node:path");
    const { default: os } = await import("node:os");
    const { default: assert } = await import("node:assert/strict");
    const { Hub } = await import("../src/hub/store.js");
    const { withAccount } = await import("../src/hub/context.js");
    const { runTmux } = await import("../src/core.js");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-scope-"));
    const h = new Hub(dir);
    const a = h.add({ provider: "muse", id: "scope-test" });
    try {
      execFileSync(
        "systemd-run",
        [
          "--user",
          "--wait",
          "--quiet",
          "--collect",
          "--pipe",
          "--property=KillMode=mixed",
          "--setenv=AI_HUB_SYSTEMD_SCOPE=1",
          "--",
          process.execPath,
          path.join(root, "test/fixtures/scoped-tmux.js"),
          dir,
        ],
        { cwd: root, timeout: 30000 },
      );
      await withAccount(h, a, async () => {
        await runTmux(["has-session", "-t", "=check"]);
        const result = await runTmux(["show-environment", "-g", "HOME"]);
        assert.equal(result.stdout.trim(), "HOME=" + path.join(h.profiles, a.id));
        const pid = (await runTmux(["display-message", "-p", "#{pid}"])).stdout.trim();
        assert.match(await fs.readFile("/proc/" + pid + "/cgroup", "utf8"), /\.scope\s*$/);
      });
    } finally {
      await withAccount(h, a, () => runTmux(["kill-server"], { allowFailure: true })).catch(() => {});
      h.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}

if (process.platform === "win32") {
  test("the Windows launcher resolves a relative DataDir against PowerShell and preserves caller state", async (t) => {
    const { default: fs } = await import("node:fs/promises");
    const { default: path } = await import("node:path");
    const { default: os } = await import("node:os");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-launcher-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const command = [
      "$ErrorActionPreference='Stop'",
      "$launcher=(Resolve-Path -LiteralPath './scripts/windows.ps1').Path",
      "Set-Location -LiteralPath $env:TEST_HUB_DIR",
      "$env:AI_HUB_HOME='caller-value'",
      "$null=& $launcher Token -DataDir './private data'",
      "if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath './private data/admin.secret')) { throw 'Unexpected data folder' }",
      "if ($env:AI_HUB_HOME -ne 'caller-value') { throw 'Launcher changed parent environment' }",
    ].join("; ");
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
      cwd: root,
      env: { ...process.env, TEST_HUB_DIR: dir },
      windowsHide: true,
      timeout: 60000,
      stdio: "pipe",
    });
  });
}
