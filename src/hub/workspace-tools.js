import { createHash, randomUUID } from "node:crypto";
import { serialized } from "./locks.js";
import {
  appendFileSync,
  constants,
  lstatSync,
  realpathSync,
  readFileSync,
  openSync,
  closeSync,
  writeFileSync,
  fstatSync,
  ftruncateSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { checkProject, pathHelp, isProtectedName } from "./paths.js";
import { hubSkills, readSkillFile } from "./skills.js";
import { registerWorkspaceRun } from "./workspace-run.js";

export const mediaTools = [
  "hub_accounts",
  "image_generate",
  "image_edit",
  "image_status",
  "audio_understand",
  "video_understand",
  "analysis_status",
  "video_generate",
  "video_status",
  "sound_generate",
  "sound_extend",
  "sound_status",
];
export const workspaceTools = [
  ...mediaTools,
  "workspace_skill",
  "workspace_run",
  "workspace_read",
  "workspace_write",
];

const blocked = () =>
  Object.assign(Error("Path outside the permitted workspace or protected. " + pathHelp), {
    code: "WORKSPACE_DENIED",
  });

function projectFile(cwd, name, write) {
  const file = path.resolve(cwd, name);
  const rel = path.relative(cwd, file);
  if (
    !rel ||
    path.isAbsolute(rel) ||
    /^[\\/]{2}/.test(name) ||
    /[:\0]/.test(rel) ||
    rel.split(path.sep).some((part) => part === ".." || isProtectedName(part) || /[. ]$/.test(part))
  )
    throw blocked();
  const dir = path.dirname(file);
  try {
    if (path.relative(realpathSync.native(dir), dir)) throw blocked();
    let st;
    try {
      st = lstatSync(file);
    } catch (e) {
      if (write && e.code === "ENOENT") return { file, create: true };
      throw e;
    }
    if (!st.isFile() || st.nlink !== 1 || path.relative(realpathSync.native(file), file)) throw blocked();
    return { file, create: false };
  } catch (e) {
    if (e.code === "ENOENT") throw Error("File or parent directory does not exist. " + pathHelp);
    throw blocked();
  }
}

function checkedOpen(cwd, name, write, fn) {
  const { file, create } = projectFile(cwd, name, write);
  const flags = write
    ? create
      ? constants.O_CREAT | constants.O_WRONLY | constants.O_EXCL
      : constants.O_RDWR
    : constants.O_RDONLY;
  const fd = openSync(file, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
  try {
    const before = fstatSync(fd, { bigint: true });
    const check = projectFile(cwd, name, false);
    const now = lstatSync(check.file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.dev !== now.dev || before.ino !== now.ino)
      throw blocked();
    return fn(fd, before);
  } finally {
    closeSync(fd);
  }
}

const json = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
// Some CLIs replace large tool results with a pointer into their own private
// output folder. Stay under that threshold and continue through the same tool.
function textPage(text, offset = 0) {
  if (offset > text.length) throw Error("Offset beyond end of text");
  let next = Math.min(offset + 3000, text.length);
  if (next < text.length && /[\uD800-\uDBFF]/.test(text[next - 1])) next--;
  return json({ ...(next < text.length ? { nextOffset: next } : {}), text: text.slice(offset, next) });
}
const pageOffset = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe("Continue from nextOffset on the previous page until it is absent.");

export function workspaceRegistry(server, hub, { cwd: directory, audit }) {
  const cwd = checkProject(hub, directory);
  const lock =
    "project:" +
    createHash("sha256")
      .update(process.platform === "win32" ? cwd.toLowerCase() : cwd)
      .digest("hex");
  appendFileSync(audit, JSON.stringify({ ready: true }) + "\n", { mode: 0o600 });
  const registerTool = (name, spec, handler) => {
    if (!workspaceTools.includes(name)) return;
    return server.registerTool(name, spec, async (args, extra) => {
      const receipt = { id: randomUUID(), tool: name, status: "failed" };
      appendFileSync(audit, JSON.stringify({ ...receipt, status: "started" }) + "\n", { mode: 0o600 });
      try {
        const response = ["workspace_run", "workspace_read", "workspace_write"].includes(name)
          ? await serialized(hub, lock, extra.signal, () => handler(args, extra))
          : await handler(args, extra);
        let result;
        try {
          result = JSON.parse(response.content[0].text);
        } catch {}
        const denied =
          response.isError &&
          (result?.code === "PERMISSION_DENIED" ||
            /outside (?:the )?permitted|permission denied|not permitted|SANDBOX_UNAVAILABLE|project working folder/i.test(
              result?.error || "",
            ));
        receipt.status = denied ? "denied" : response.isError ? "failed" : result?.status || "completed";
        if (typeof result?.nonce === "string" && /^[\w-]{6,96}$/.test(result.nonce))
          receipt.nonce = result.nonce;
        if (name === "workspace_run" && Number.isInteger(result?.exitCode))
          receipt.exitCode = result.exitCode;
        return response;
      } catch (error) {
        const denied =
          ["EACCES", "EPERM", "ELOOP", "WORKSPACE_DENIED"].includes(error.code) ||
          error.message.startsWith("SANDBOX_UNAVAILABLE");
        receipt.status = denied ? "denied" : "failed";
        if (error.message.startsWith("SANDBOX_UNAVAILABLE")) receipt.code = "SANDBOX_UNAVAILABLE";
        return { ...json({ error: error.message }), isError: true };
      } finally {
        // Never put tool arguments, media, account lists or model prose in the audit.
        appendFileSync(audit, JSON.stringify(receipt) + "\n", { mode: 0o600 });
      }
    });
  };
  registerTool(
    "workspace_skill",
    {
      description:
        "Read a Hub skill or one of its Markdown references. Reading a skill does not grant access to llm_* tools. Use the default file first.",
      inputSchema: z.strictObject({
        name: z.enum(hubSkills.map((s) => s.name)),
        file: z.string().max(100).optional(),
        offset: pageOffset,
      }),
    },
    ({ name, file = "SKILL.md", offset }) => {
      if (!file.endsWith(".md")) throw Error("Only released skill Markdown is available");
      return textPage(readSkillFile(name, file).toString("utf8"), offset);
    },
  );
  const filePath = z.string().min(1).max(4096);
  registerTool(
    "workspace_read",
    {
      description:
        "Read a UTF-8 text file in the assigned project, up to 512 KiB. Paths are relative to the project.",
      inputSchema: z.strictObject({ path: filePath, offset: pageOffset }),
    },
    ({ path: name, offset }) => {
      return checkedOpen(cwd, name, false, (fd, st) => {
        if (st.size > 524288n) throw Error("File exceeds 512 KiB");
        return textPage(readFileSync(fd, "utf8"), offset);
      });
    },
  );
  registerTool(
    "workspace_write",
    {
      description: "Create or replace a UTF-8 file inside the assigned project. Parent directory must exist.",
      inputSchema: z.strictObject({ path: filePath, text: z.string().max(524288) }),
    },
    ({ path: name, text }) => {
      return checkedOpen(cwd, name, true, (fd) => {
        ftruncateSync(fd, 0);
        writeFileSync(fd, text);
        return json({ bytes: Buffer.byteLength(text) });
      });
    },
  );
  registerWorkspaceRun({ registerTool }, cwd);
  return registerTool;
}
