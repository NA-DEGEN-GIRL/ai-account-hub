import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

function within(root, file) {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}
export function allowedPath(hub, filename, http = false, dir = false) {
  if (
    typeof filename !== "string" ||
    !filename.trim() ||
    /^[\\/]{2}|^[a-z]+:\/\//i.test(filename) ||
    (process.platform === "win32" && /:/.test(filename.replace(/^[a-z]:/i, "")))
  )
    throw Error("Use a local file path on this host");
  const target = path.resolve(filename);
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !(dir ? st.isDirectory() : st.isFile()))
    throw Error("Expected regular local " + (dir ? "directory" : "file"));
  const resolved = realpathSync(target);
  const exchange = hub.exchange;
  const statePaths = dir
    ? []
    : ["inputs", "media", "images", "analysis", "responses"].map((k) => path.join(hub.state, k));
  if (within(exchange, resolved) || statePaths.some((p) => within(p, resolved))) return resolved;
  const roots = (process.env.AI_HUB_WORKSPACES || "").split(path.delimiter).filter(Boolean);
  if (!http) roots.push(process.cwd());
  if (
    within(hub.home, resolved) ||
    (dir && within(resolved, hub.home)) ||
    resolved
      .split(path.sep)
      .some((s) =>
        /^(?:\.ssh|\.aws|\.gnupg|\.grok|\.gemini|\.claude|\.codex|\.config|\.env(?:\..*)?|auth\.json|.*\.secret)$/i.test(
          s,
        ),
      ) ||
    !roots.some((r) => {
      try {
        return within(realpathSync(r), resolved);
      } catch {
        return false;
      }
    })
  )
    throw Error(
      "Path outside permitted workspaces. Use the exchange directory or configure AI_HUB_WORKSPACES.",
    );
  return resolved;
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
  for (const k of ["inputPath", "firstFramePath", "lastFramePath", "videoPath", "comparePath", "maskPath"]) {
    if (a[k] !== undefined) a[k] = allowedPath(hub, a[k], http);
  }
  if (a.previous_video?.path) a.previous_video = { path: allowedPath(hub, a.previous_video.path, http) };
  for (const k of ["referenceImages", "keyframes", "images"]) {
    if (a[k])
      a[k] = a[k].map((x) =>
        typeof x === "string" ? allowedPath(hub, x, http) : { ...x, path: allowedPath(hub, x.path, http) },
      );
  }
  return a;
}
