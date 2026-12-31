import { homedir } from "node:os";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

export const protectedProjectNames = [
  ".env",
  ".env.*",
  ".private",
  ".ssh",
  ".gnupg",
  ".grok",
  ".muse",
  ".config",
  ".aws",
  ".git",
  ".agents",
  ".claude",
  ".codex",
  ".gemini",
  ".mcp.json",
  "auth.json",
  "*.secret",
];
export function isProtectedName(name) {
  const lower = name.toLowerCase();
  return protectedProjectNames.includes(lower) || lower.startsWith(".env.") || lower.endsWith(".secret");
}
export const pathHelp =
  "Copy the selected file into the project working folder or the Hub exchange folder and use its absolute path.";

const canonical = process.platform === "win32" ? realpathSync.native : realpathSync;

function within(root, file) {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}
// Expand only the known spelling of the Hub home. In particular, never
// resolve a junction or alias below it as a new trusted directory.
export function nativeHubPath(hub, file) {
  if (!hub?.canonicalHome || !path.isAbsolute(file) || !within(hub.home, file)) return file;
  return path.join(hub.canonicalHome, path.relative(hub.home, file));
}
// allowedPath preserves the configured spelling of Hub storage. Windows
// TEMP may contain an 8.3 alias. Expand only the trusted home prefix before
// comparing a project with native file paths, never a redirected child.
export function checkProject(hub, dir) {
  const home = hub.canonicalHome ?? hub.home;
  const exchange = path.join(home, path.relative(hub.home, hub.exchange));
  const project =
    dir && within(hub.exchange, dir) ? path.join(exchange, path.relative(hub.exchange, dir)) : dir;
  if (
    !dir ||
    !path.isAbsolute(dir) ||
    !path.relative(exchange, project) ||
    within(project, homedir()) ||
    within(project, home) ||
    (within(home, project) && !within(exchange, project)) ||
    !path.relative(path.parse(project).root, project) ||
    project.split(path.sep).some(isProtectedName) ||
    path.relative(canonical(project), project)
  )
    throw Error(
      "Agent workspace requires an absolute cwd for a specific permitted project directory. " + pathHelp,
    );
  return project;
}

export function allowedPath(hub, filename, http = false, dir = false) {
  if (
    typeof filename !== "string" ||
    !filename.trim() ||
    /^[\\/]{2}|^[a-z]+:\/\//i.test(filename) ||
    (process.platform === "win32" && /:/.test(filename.replace(/^[a-z]:/i, "")))
  )
    throw Error("Use a local file path on this host. " + pathHelp);
  const target = path.resolve(filename);
  const allowedRoots = (process.env.AI_HUB_WORKSPACES || "").split(path.delimiter).filter(Boolean);
  if (!http) allowedRoots.push(process.cwd());
  const internal = dir
    ? []
    : ["inputs", "media", "images", "analysis", "responses"].map((k) => path.join(hub.state, k));
  const denied = () =>
    Error(
      "Path outside permitted workspaces or unavailable. " +
        pathHelp +
        " Hosts can also configure AI_HUB_WORKSPACES.",
    );
  // Hosts may return a canonical path for a configured junction or symlink.
  // Resolve trusted roots only, before looking at any caller-supplied path.
  const roots = allowedRoots.flatMap((root) => {
    try {
      return [canonical(root)];
    } catch {
      return [];
    }
  });
  const home = hub.canonicalHome ?? hub.home;
  const stored = [hub.exchange, ...internal];
  // Derive the trusted subdirectories lexically. Resolving a redirected
  // output directory as a new trusted root would also admit its destination.
  const published = stored.map((p) => path.join(home, path.relative(hub.home, p)));
  const permitted = [...stored, ...published, ...allowedRoots, ...roots];
  if (!permitted.some((root) => within(path.resolve(root), target))) throw denied();
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !(dir ? st.isDirectory() : st.isFile()))
      throw Error("Expected regular local " + (dir ? "directory" : "file"));
    const resolved = canonical(target);
    const outputRoot = published.find((p) => within(p, resolved));
    if (outputRoot) {
      if (path.relative(outputRoot, resolved).split(path.sep).some(isProtectedName)) throw denied();
      return path.join(hub.home, path.relative(home, resolved));
    }
    if (
      within(home, resolved) ||
      (dir && within(resolved, home)) ||
      resolved.split(path.sep).some(isProtectedName) ||
      !roots.some((root) => within(root, resolved))
    )
      throw Error(
        "Path outside permitted workspaces. Use the exchange directory or configure AI_HUB_WORKSPACES.",
      );
    return resolved;
  } catch {
    throw denied();
  }
}
export function scopedInput(hub, args, http) {
  const a = { ...args };
  if (a.stateDir && path.relative(path.resolve(a.stateDir), hub.state) !== "")
    throw Error("Managed MCP uses one fixed state directory");
  a.stateDir = hub.state;
  if (a.command !== undefined && (http || process.env.AI_HUB_ALLOW_COMMANDS !== "1"))
    throw Error("Custom command is disabled");
  if (a.trustCwd && http) throw Error("Trust prompts cannot be approved over HTTP");
  if (a.cwd) a.cwd = allowedPath(hub, a.cwd, http, true);
  if (a.audioFiles?.some((item) => !path.isAbsolute(typeof item === "string" ? item : item.path)))
    throw Error("Provide absolute audio paths on the MCP host. " + pathHelp);
  return mapInputFiles(a, (file) => allowedPath(hub, file, http));
}

// Keep agent preflight and managed dispatch in sync for every file input.
export function mapInputFiles(args, resolve) {
  const a = { ...args };
  for (const k of [
    "inputPath",
    "firstFramePath",
    "lastFramePath",
    "videoPath",
    "comparePath",
    "maskPath",
    "mask",
  ]) {
    if (a[k] !== undefined) a[k] = resolve(a[k]);
  }
  if (a.previous_video?.path)
    a.previous_video = {
      ...a.previous_video,
      path: resolve(a.previous_video.path),
    };
  for (const k of ["referenceImages", "keyframes", "images", "audioFiles"]) {
    if (a[k])
      a[k] = a[k].map((x) =>
        typeof x === "string" ? resolve(x) : { ...x, path: resolve(x.path) },
      );
  }
  return a;
}
