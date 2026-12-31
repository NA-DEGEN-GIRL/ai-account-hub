import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const secured = new Set();
// /grant:r replaces rules only for the named principals. An existing home
// can also have explicit grants to other users. Replace just the dedicated
// root's DACL, never reset to the parent ACL or recurse through profiles.
function secureWindowsHome(dir) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $homeDir = $env:AI_HUB_ACL_DIR
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $access = [Security.AccessControl.AccessControlSections]::Access
    $acl = [IO.Directory]::GetAccessControl($homeDir, $access)
    $ownerRule = '(A;OICI;FA;;;' + $user + ')'
    $systemRule = '(A;OICI;FA;;;SY)'
    $existing = $acl.GetSecurityDescriptorSddlForm($access) -replace '^D:PAI', 'D:P'
    if ($existing -ne ('D:P' + $ownerRule + $systemRule) -and $existing -ne ('D:P' + $systemRule + $ownerRule)) {
      $acl.SetSecurityDescriptorSddlForm(('D:P' + $ownerRule + $systemRule), $access)
      [IO.Directory]::SetAccessControl($homeDir, $acl)
    }
  `;
  execFileSync(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, stdio: "pipe", env: { ...process.env, AI_HUB_ACL_DIR: dir },
    });
}
// The state root is dedicated to this application. Never change permissions on
// a pre-existing unrelated directory (in particular HOME or a workspace).
export function ensureHome(home) {
  const dest = path.resolve(home);
  if (!existsSync(dest)) mkdirSync(dest, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dest);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("Unsafe hub home");
  const dir = realpathSync(dest);
  if (dir === realpathSync(homedir()) || dir === path.parse(dir).root)
    throw Error("Use a dedicated hub directory");
  if (!secured.has(dir)) {
    const entries = readdirSync(dir);
    if (
      entries.length &&
      !entries.includes("hub.sqlite") &&
      entries.some((e) => !["profiles", "state", "exchange", "service.env"].includes(e))
    )
      throw Error("AI_HUB_HOME must be a dedicated empty directory or an existing Account Hub home");
    if (process.platform === "win32") {
      if (dir.startsWith("\\\\")) throw Error("Use a local NTFS directory for account storage");
      secureWindowsHome(dir);
    }
    secured.add(dir);
  }
  const envFile = path.join(dir, "service.env");
  if (existsSync(envFile)) {
    const s = lstatSync(envFile);
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      (process.platform !== "win32" && (s.uid !== process.getuid() || s.mode & 0o077))
    )
      throw Error("Use an owner-only service.env file (chmod 600)");
  }
  for (const entry of ["hub.sqlite", "hub.sqlite-shm", "hub.sqlite-wal"]) {
    const file = path.join(dir, entry);
    if (existsSync(file) && !lstatSync(file).isFile()) throw Error("Invalid hub database path");
  }
  return dir;
}
