import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const secured = new Set();
let sid;
function secureWindowsHome(dir) {
  const system = path.join(process.env.SystemRoot, "System32");
  const run = (command, args) => execFileSync(path.join(system, command), args, {
    windowsHide: true, encoding: "utf8", stdio: "pipe",
  });
  sid ??= run("whoami.exe", ["/user", "/fo", "csv", "/nh"]).match(/S-1-[0-9-]+/)?.[0];
  if (!sid) throw Error("Unable to determine Windows user SID");

  // The common path works with just the native utilities, including when
  // PowerShell is restricted. Check the actual DACL, not localized stdout.
  const work = mkdtempSync(path.join(tmpdir(), "hub-acl-"));
  const file = path.join(work, "rules");
  try {
    const restricted = () => {
      run("icacls.exe", [dir, "/save", file, "/q"]);
      const dacl = readFileSync(file, "utf16le").split(/\r?\n/)[1]?.replace(/^D:PAI/, "D:P");
      const user = "(A;OICI;FA;;;" + sid + ")";
      const systemRule = "(A;OICI;FA;;;SY)";
      return dacl === "D:P" + user + systemRule || dacl === "D:P" + systemRule + user;
    };
    if (restricted()) return;
    run("icacls.exe", [dir, "/inheritance:r", "/grant:r", "*" + sid + ":(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"]);
    if (restricted()) return;
    // /grant:r cannot remove explicit rules for unrelated principals.
    // Replace only the root DACL, without walking existing profiles.
    replaceWindowsAcl(dir);
  } finally {
    if (existsSync(file)) unlinkSync(file);
    rmdirSync(work);
  }
}

function replaceWindowsAcl(dir) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $homeDir = $env:AI_HUB_ACL_DIR
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $access = [Security.AccessControl.AccessControlSections]::Access
    $acl = [IO.Directory]::GetAccessControl($homeDir, $access)
    $ownerRule = '(A;OICI;FA;;;' + $user + ')'
    $systemRule = '(A;OICI;FA;;;SY)'
    $acl.SetSecurityDescriptorSddlForm(('D:P' + $ownerRule + $systemRule), $access)
    [IO.Directory]::SetAccessControl($homeDir, $acl)
    # Windows can serialize the same SID as an SDDL alias. Verify the
    # actual rules by numeric identity, rights and inheritance instead.
    $saved = [IO.Directory]::GetAccessControl($homeDir, $access)
    $rules = @($saved.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $expected = @($user, 'S-1-5-18')
    if (!$saved.AreAccessRulesProtected -or $rules.Count -ne 2) { throw 'Invalid private ACL' }
    foreach ($rule in $rules) {
      $id = $rule.IdentityReference.Value
      if ($id -notin $expected -or $rule.IsInherited -or
          $rule.AccessControlType -ne 'Allow' -or
          $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
          [int]$rule.InheritanceFlags -ne 3 -or [int]$rule.PropagationFlags -ne 0) {
        throw 'Unexpected private ACL rule'
      }
      $expected = @($expected | Where-Object { $_ -ne $id })
    }
    if ($expected.Count) { throw 'Missing private ACL rule' }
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
