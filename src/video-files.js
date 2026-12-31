import { createHash, randomUUID } from "node:crypto";
import { current } from "./hub/context.js";
import os from "node:os";
import { constants, createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { imageSize } from "image-size";

import { LlmRouterError, validateNonce } from "./runtime.js";

const IMAGE_TYPES = new Set(["png", "jpg", "gif", "webp"]);
const READ_FILE = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);

export async function createVideoWorkspace(stateDir, nonce) {
  validateNonce(nonce);
  const media = path.resolve(stateDir, "media");
  await fs.mkdir(media, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(media)).isDirectory()) {
    throw new LlmRouterError("media must be a directory, not a symlink");
  }
  // Exclusive creation keeps earlier generations out of the result.
  const cwd = path.join(media, nonce);
  await fs.mkdir(cwd, { mode: 0o700 });
  return cwd;
}

async function readReference(source, signal, { minSide, maxSide, maxBytes }) {
  // Send only the selected file. Never pass a caller's path to the model or shell.
  if (/^(?:[a-z]+:\/\/|[\\/]{2})/i.test(source) || !(await fs.lstat(source)).isFile()) {
    throw new Error("expected a regular local file");
  }
  const file = await fs.open(source, READ_FILE);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) {
      throw new Error(`expected an image of 1 to ${maxBytes} bytes`);
    }
    const data = await file.readFile({ signal });
    if (data.length !== stat.size) throw new Error("image changed while reading");
    let info;
    try {
      info = imageSize(data);
    } catch {
      throw new Error("invalid image header");
    }
    if (!IMAGE_TYPES.has(info.type)) throw new Error("expected PNG, JPEG, GIF or WebP");
    if (![info.width, info.height].every((side) => Number.isInteger(side) && side >= minSide && side <= maxSide)) {
      throw new Error(`each side must be ${minSide} to ${maxSide} pixels`);
    }
    return { type: info.type, data };
  } finally {
    await file.close();
  }
}

export async function stageReferences(references, cwd, signal, options = {}) {
  // Defaults follow https://dev.meta.ai/docs/api-reference/videos/schemas
  const { minSide = 16, maxSide = 16384, maxBytes = 50_000_000 } = options;
  const filenames = [];
  const hashes = [];
  let index = 0;
  try {
    // Keep at most one input buffer live, even with twenty large images.
    for (const ref of references) {
      const { type, data } = await readReference(ref.path, signal, { minSide, maxSide, maxBytes });
      const filename = `reference-${index + 1}.${type}`;
      if(options.hashOnly){
        hashes.push(createHash("sha256").update(data).digest("hex"));
        index++;
        continue;
      }
      const output = await fs.open(path.join(cwd, filename), "wx", 0o600);
      filenames.push(filename);
      try {
        await output.writeFile(data, { signal });
      } finally {
        await output.close();
      }
      hashes.push(createHash("sha256").update(data).digest("hex"));
      index++;
    }
    return { filenames, hashes };
  } catch (error) {
    // Only remove files that this call created, including a partial write.
    for (const filename of filenames) {
      await fs.unlink(path.join(cwd, filename)).catch(() => {});
    }
    if(!options.hashOnly)await fs.rmdir(cwd).catch(() => {});
    const field = references[index]?.field ?? `referenceImages[${index}]`;
    throw new LlmRouterError(`${field}: ${error.message}`);
  }
}

export async function validateMp4(videoPath) {
  try {
    if (!(await fs.lstat(path.dirname(videoPath))).isDirectory()) return null;
    if (!(await fs.lstat(videoPath)).isFile()) return null;
    const file = await fs.open(videoPath, READ_FILE);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) return null;
      return (await hasMp4Boxes(file, stat.size)) ? stat.size : null;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return null;
    throw error;
  }
}

// Check the container without reading media payloads or decoding the video.
// Limit seeks even if a bogus file contains millions of tiny boxes.
async function hasMp4Boxes(file, length) {
  const header = Buffer.alloc(16);
  let offset = 0;
  let hasMovie = false;
  let hasData = false;
  for (let count = 0; offset < length && count < 1024; count++) {
    const { bytesRead } = await file.read(header, 0, header.length, offset);
    if (bytesRead < 8) return false;
    const type = header.toString("latin1", 4, 8);
    let size = header.readUInt32BE(0);
    let headerSize = 8;
    if (size === 1) {
      if (bytesRead < 16) return false;
      size = Number(header.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size === 0) {
      size = length - offset; // Last box extends to EOF.
    }
    if (size < headerSize || size > length - offset) return false;
    if (offset === 0 && (type !== "ftyp" || size < headerSize + 8)) return false;
    if (type === "moov" && size > headerSize) hasMovie = true;
    if (type === "mdat" && size > headerSize) hasData = true;
    offset += size;
  }
  return offset === length && hasMovie && hasData;
}

// Inspect only files in the fresh workspace. Never follow a path supplied in the answer.
export async function findMuseVideo(cwd, startedAt, expectedPath) {
  const dir = path.join(cwd, "generated_videos");
  try {
    for (const folder of [path.dirname(cwd), cwd, dir]) {
      if (!(await fs.lstat(folder)).isDirectory()) return null;
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let found = null;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.mp4$/i.test(entry.name)) continue;
    const videoPath = path.join(dir, entry.name);
    if (expectedPath && expectedPath !== videoPath) continue;
    const bytes = await validateMp4(videoPath);
    if (bytes === null || (await fs.lstat(videoPath)).mtimeMs < startedAt - 2000) continue;
    if (found) throw new LlmRouterError("Multiple new Muse MP4s. Inspect the workspace before retrying.");
    found = { videoPath, bytes };
  }
  return found;
}

export async function videoDigest(filename) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename, { flags: READ_FILE })) hash.update(chunk);
  return hash.digest("hex");
}

// A crash can leave both names of the same freshly published inode. Remove
// only our own temporary name, and only after comparing the new native copy.
async function releaseGrokTempLink(videoPath, copy) {
  const output = await fs.lstat(videoPath, { bigint: true });
  if (!output.isFile() || output.nlink !== 2n) return;
  const dir = path.dirname(videoPath);
  for (const name of await fs.readdir(dir)) {
    if (!/^\.grok-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/.test(name)) continue;
    const tmp = path.join(dir, name);
    const link = await fs.lstat(tmp, { bigint: true });
    if (!link.isFile() || link.nlink !== 2n || link.dev !== output.dev || link.ino !== output.ino) continue;
    if (await videoDigest(copy) !== await videoDigest(videoPath)) return;
    await fs.unlink(tmp);
    return;
  }
}

export async function saveGrokVideo(media, cwd, startedAt, grokHome) {
  const source = media.path;
  if (typeof source !== "string" || !path.isAbsolute(source) || path.basename(source) !== media.filename ||
      !/\.mp4$/i.test(source)) throw new LlmRouterError("Grok returned no local MP4 asset");
  const dir = path.dirname(await fs.realpath(source));
  const ctx = current();
  // Only the standalone CLI inherits the host's custom Grok directory.
  const home = grokHome || ctx?.env?.GROK_HOME || (!ctx && process.env.GROK_HOME) || path.join(os.homedir(), ".grok");
  const root = path.join(home, "agent-host", "projects");
  const projects = await fs.realpath(root).catch(() => root);
  const inAssets = path.basename(dir) === "assets" && path.relative(projects, path.dirname(path.dirname(dir))) === "";
  if ((!inAssets && path.relative(await fs.realpath(cwd), dir) !== "") ||
      (await fs.lstat(source)).mtimeMs < startedAt - 2000 || await validateMp4(source) === null) {
    throw new LlmRouterError("Grok returned an invalid, stale or unexpected MP4 asset");
  }
  const videoPath = path.join(cwd, "grok.mp4");
  if (path.relative(source, videoPath) !== "") {
    // A crash during a copy must leave the canonical destination available
    // for recovery. Publish only a complete private file, without overwrites.
    const tmp = path.join(cwd, ".grok-" + randomUUID() + ".tmp");
    try {
      await fs.copyFile(source, tmp, constants.COPYFILE_EXCL);
      await fs.chmod(tmp, 0o600);
      if (!(await validateMp4(tmp))) throw new LlmRouterError("Incomplete Grok MP4 copy");
      try {
        await fs.link(tmp, videoPath);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await releaseGrokTempLink(videoPath, tmp);
        if (!(await validateMp4(videoPath)) ||
            await videoDigest(tmp) !== await videoDigest(videoPath)) throw error;
      }
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  }
  await fs.chmod(videoPath, 0o600);
  const bytes = await validateMp4(videoPath);
  if (!bytes) throw new LlmRouterError("Invalid local Grok MP4");
  return { videoPath, bytes };
}
