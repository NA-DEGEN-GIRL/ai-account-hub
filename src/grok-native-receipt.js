import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function requireValid(ok) {
  if (!ok) throw Error("Unverified Grok receipt");
}

// Only the wire types needed for the observed GenerateVideo completion.
// Never recursively search unknown fields, conversation text or tool prompts.
function fields(bytes, allowed, repeated) {
  requireValid(Buffer.isBuffer(bytes));
  let i = 0;
  const result = new Map();
  function uint() {
    let n = 0;
    for (let shift = 0; shift <= 49 && i < bytes.length; shift += 7) {
      const v = bytes[i++];
      n += (v & 127) * 2 ** shift;
      if (v < 128) {
        requireValid((!shift || v) && Number.isSafeInteger(n));
        return n;
      }
    }
    throw Error("Invalid protobuf integer");
  }
  while (i < bytes.length) {
    const tag = uint(),
      id = Math.floor(tag / 8),
      wire = tag % 8;
    requireValid(id > 0 && id <= 0x1fffffff && (!allowed || allowed.includes(id)));
    requireValid(result.size < 32 && (id === repeated || !result.has(id)));
    let value;
    if (allowed === frameFields && id === 2) {
      requireValid(wire === 1);
      value = bytes.readDoubleLE(i);
      i += 8;
    } else if (wire === 2) {
      const size = uint();
      requireValid(size <= bytes.length - i);
      value = bytes.subarray(i, i + size);
      i += size;
    } else if (wire === 0) value = uint();
    else throw Error("Unexpected protobuf wire type");
    if (id === repeated) {
      const entries = result.get(id) ?? [];
      requireValid(entries.length < 4);
      entries.push(value);
      result.set(id, entries);
    } else result.set(id, value);
  }
  return result;
}
const frameFields = [1, 2];
function text(bytes) {
  requireValid(Buffer.isBuffer(bytes) && bytes.length > 0);
  const value = utf8.decode(bytes);
  requireValid(!value.includes("\0"));
  return value;
}
function image(bytes) {
  const file = text(bytes);
  requireValid(path.isAbsolute(file));
  return file;
}

// One outer tool envelope, its native call (field 81) and the success for
// this exact asset. Unknown input fields, including unverified reference-list
// encodings, must never be treated as an empty list.
function completion(value, asset) {
  const envelope = fields(value, [2]);
  const call = fields(envelope.get(2));
  if (!call.has(81)) return null;
  requireValid(call.size === 6 && text(call.get(57)).startsWith("call-"));
  for (const [start, end] of [
    [59, 60],
    [1005, 1006],
  ]) {
    requireValid(Number.isSafeInteger(call.get(start)) && Number.isSafeInteger(call.get(end)));
    requireValid(call.get(start) > 0 && call.get(end) >= call.get(start));
  }
  const video = fields(call.get(81), [1, 2]);
  const args = fields(video.get(1), [1, 3, 5, 6, 7, 8, 9], 9);
  const success = fields(fields(video.get(2), [1]).get(1), [1, 2]);
  const duration = args.get(5);
  requireValid(text(success.get(1)) === asset && success.get(2) === duration);
  requireValid(Number.isInteger(duration) && duration >= 1 && duration <= 15);
  const resolution = text(args.get(7));
  requireValid(["480p", "720p"].includes(resolution));
  let previous = 0;
  const keyframes = (args.get(9) ?? []).map((bytes) => {
    const frame = fields(bytes, frameFields);
    const timestamp_s = frame.get(2);
    requireValid(Number.isFinite(timestamp_s) && timestamp_s > previous && timestamp_s < duration);
    previous = timestamp_s;
    return { image_path: image(frame.get(1)), timestamp_s };
  });
  requireValid(args.has(8) || keyframes.length);
  return {
    prompt: text(args.get(1)),
    image_path: args.has(3) ? image(args.get(3)) : undefined,
    last_frame_path: args.has(8) ? image(args.get(8)) : undefined,
    reference_image_paths: [],
    keyframes,
    duration,
    aspect_ratio: args.has(6) ? text(args.get(6)) : undefined,
    resolution,
  };
}

function snapshot(file) {
  const st = lstatSync(file);
  requireValid(st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= 16 * 1024 * 1024);
  // Immutable SQLite deliberately ignores WAL files. Reject an active writer
  // rather than treating a stale checkpoint as the completed conversation.
  for (const suffix of ["-wal", "-journal"]) {
    const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
    requireValid(!sidecar || (sidecar.isFile() && sidecar.size === 0));
  }
  return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join("/");
}

// Invoke only after the CLI exits, when its stream has already established a
// successful generation in this session. Never modify the source session.
export function readGrokNativeReceipt(options) {
  let db, scratch;
  try {
    const { grokHome, sessionId, media } = options;
    requireValid(typeof sessionId === "string" && uuid.test(sessionId));
    requireValid(path.isAbsolute(grokHome) && !/^[\\/]{2}/.test(grokHome));
    requireValid(
      path.isAbsolute(media.path) &&
        path.basename(media.path) === media.filename &&
        /\.mp4$/i.test(media.path),
    );
    let dir = path.resolve(grokHome);
    requireValid(path.relative(dir, realpathSync(dir)) === "");
    for (const name of ["", "agent-host", "sessions", sessionId]) {
      dir = path.join(dir, name);
      requireValid(lstatSync(dir).isDirectory());
    }
    const file = path.join(dir, "session.sqlite");
    const before = snapshot(file);
    try {
      db = new DatabaseSync(pathToFileURL(file).href + "?mode=ro&immutable=1", { readOnly: true });
    } catch (err) {
      // Early node:sqlite versions treat a file: URI as a literal filename
      // (SQLITE_CANTOPEN). A plain read-only open may create WAL sidecars.
      // Give those versions a private, short-lived copy of the checkpoint.
      if (err.code !== "ERR_SQLITE_ERROR" || err.errcode !== 14) throw err;
      requireValid(snapshot(file) === before);
      scratch = mkdtempSync(path.join(tmpdir(), "hub-receipt-"));
      const copy = path.join(scratch, "receipt.sqlite");
      writeFileSync(copy, readFileSync(file), { flag: "wx", mode: 0o600 });
      db = new DatabaseSync(copy, { readOnly: true });
    }
    const schema = db
      .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='cursorDiskKV'")
      .get();
    requireValid(
      schema?.sql === "CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
    );
    const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE substr(value,1,1)=x'12' LIMIT 257");
    let result = null,
      count = 0;
    for (const { key, value } of rows.iterate()) {
      requireValid(++count <= 256 && value.length <= 1024 * 1024);
      requireValid(key === "agentKv:blob:" + createHash("sha256").update(value).digest("hex"));
      const item = completion(Buffer.from(value), media.path);
      if (!item) continue;
      requireValid(!result);
      result = item;
    }
    requireValid(snapshot(file) === before);
    return result;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a read-only handle must not obscure an unavailable receipt.
    }
    if (scratch) {
      try {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 4 });
      } catch {
        // A transient Windows file lock must not invalidate verified output.
        // Retry after native handles have closed. Never log the scratch path.
        process.once("exit", () => {
          try {
            rmSync(scratch, { recursive: true, force: true });
          } catch {}
        });
      }
    }
  }
}
