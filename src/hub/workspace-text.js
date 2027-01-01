import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";
import { setImmediate } from "node:timers/promises";

// The existing local turn budget also bounds a single tool response in
// transit. No model-specific page size or maximum source file size.
export const transcriptBytes = 8 * 1024 * 1024;
export const budgetKey = "ai-account-hub/readBytes";

export function readBudget(extra) {
  const bytes = extra?._meta?.[budgetKey];
  return Number.isSafeInteger(bytes) && bytes > 0 ? Math.min(bytes, transcriptBytes) : transcriptBytes;
}

// Count the content as it travels inside a JSON tool result inside a chat
// message. Count complete code points, even for an explicit UTF-16 limit.
function cost(text) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(text))) - 6;
}

function fit(text, chars, bytes) {
  // A lone high surrogate is escaped in JSON and can cost more than
  // the whole pair. Compare only complete code points during the search.
  const boundary = (index) => (index && /[\uD800-\uDBFF]/.test(text[index - 1]) ? index - 1 : index);
  let end = Math.min(text.length, chars);
  if (cost(text.slice(0, boundary(end))) > bytes) {
    let low = 0;
    while (low < end) {
      const mid = Math.ceil((low + end) / 2);
      if (cost(text.slice(0, boundary(mid))) <= bytes) low = mid;
      else end = mid - 1;
    }
  }
  return boundary(end);
}

function checkOffset(text, offset) {
  if (/[\uDC00-\uDFFF]/.test(text[offset])) throw Error("Offset splits a character. Use nextOffset.");
}

export function skillPage(text, offset = 0, maxChars = Infinity, bytes, local) {
  if (offset > text.length) throw Error("Offset beyond end of text");
  checkOffset(text, offset);
  const next = offset + fit(text.slice(offset), maxChars, bytes);
  return {
    ...(local ? { totalChars: text.length } : {}),
    ...(next < text.length ? { nextOffset: next } : {}),
    text: text.slice(offset, next),
  };
}

// Metadata makes a revision cheap even for a many-gigabyte log. Recheck
// the open descriptor after reading. Never expose a path or an inode.
function revisionOf(st) {
  return createHash("sha256")
    .update([st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":"))
    .digest("hex")
    .slice(0, 16);
}

const binary = Symbol("binary");
function* chunks(fd, start, size) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  // Read ordinary small files in one pass so totalChars stays exact on
  // their first page. Large files use the same bounded buffer repeatedly.
  const buffer = Buffer.allocUnsafe(Math.min(size - start, 512 * 1024));
  for (let pos = start; pos < size;) {
    const count = readSync(fd, buffer, 0, Math.min(size - pos, buffer.length), pos);
    if (!count) throw Error("File changed. Read again from offset 0 without revision.");
    pos += count;
    const slice = buffer.subarray(0, count);
    if (slice.includes(0)) throw binary;
    let text;
    try {
      text = decoder.decode(slice, { stream: pos < size });
    } catch {
      throw binary;
    }
    yield { text, last: pos === size };
  }
}

function breaks(text) {
  let count = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) count++;
  return count;
}

async function scan(source, args, cursor, bytes, signal) {
  const { startLine = 1, endLine, offset = 0, maxChars = Infinity, find } = args;
  if (endLine < startLine) throw Error("endLine must be at least startLine.");
  if (find && (args.startLine || endLine)) throw Error("Use find with offset, then read by line number.");
  if (find && !find.isWellFormed()) throw Error("Search for complete Unicode characters.");
  let { char, line, byte } = cursor;
  let start,
    totalChars,
    overlap = "",
    result = "",
    more = false;
  for (const { text, last } of source) {
    // Yield between buffers so a long search cannot starve cancellation
    // or other requests on this MCP connection.
    if (!last) await setImmediate();
    signal?.throwIfAborted();
    if (last) totalChars = char + text.length;
    let from = Math.min(text.length, Math.max(0, offset - char));
    checkOffset(text, from);
    line += breaks(text.slice(0, from));
    while (line < startLine && from < text.length) {
      const nl = text.indexOf("\n", from);
      if (nl < 0) from = text.length;
      else {
        from = nl + 1;
        line++;
      }
    }
    char += from;
    byte += Buffer.byteLength(text.slice(0, from));
    if (from === text.length) continue;
    if (find) {
      const search = overlap + text.slice(from);
      const index = search.indexOf(find);
      if (index >= 0) {
        const matchOffset = char - overlap.length + index;
        const consumed = text.slice(from, from + index + find.length - overlap.length);
        Object.assign(cursor, {
          char: matchOffset + find.length,
          byte: byte + Buffer.byteLength(consumed),
          line: line + breaks(consumed),
        });
        return {
          found: true,
          matchOffset,
          matchLine: line + breaks(search.slice(0, index)) - breaks(overlap),
          nextMatchOffset: matchOffset + find.length,
        };
      }
      overlap = search.slice(search.length - Math.min(search.length, find.length - 1));
      char += text.length - from;
      byte += Buffer.byteLength(text.slice(from));
      line += breaks(text.slice(from));
      continue;
    }
    start ??= char;
    if (line > endLine) break;
    let to = text.length,
      rangeEnd = false;
    if (endLine !== undefined) {
      let at = from;
      for (let n = line; n <= endLine; n++) {
        const nl = text.indexOf("\n", at);
        if (nl < 0) break;
        at = nl + 1;
        if (n === endLine) {
          to = at;
          rangeEnd = true;
        }
      }
    }
    const available = text.slice(from, to);
    const n = fit(available, maxChars - result.length, bytes);
    const part = available.slice(0, n);
    result += part;
    char += n;
    line += breaks(part);
    byte += Buffer.byteLength(part);
    bytes -= cost(part);
    if (n < available.length) {
      more = true;
      break;
    }
    if (rangeEnd || last) break;
    if (result.length >= maxChars || bytes < 4) {
      more = true;
      break;
    }
  }
  if (char < offset) throw Error("Offset beyond end of text");
  if (find) return { found: false };
  if (line < startLine) throw Error("startLine beyond end of text");
  if (more && !result.length) throw Error("No room for the next character. Continue in a new turn.");
  if (more) Object.assign(cursor, { char, byte, line });
  return {
    text: result,
    offset: start ?? char,
    ...(more ? { nextOffset: char } : {}),
    ...(totalChars !== undefined || (!more && endLine === undefined)
      ? { totalChars: totalChars ?? char }
      : {}),
  };
}

export async function projectText(fd, st, args, { local, bytes, bookmarks, key, signal }) {
  const revision = revisionOf(st);
  const changed = "File changed. Read again from offset 0 without revision.";
  if (args.revision && revision !== args.revision) throw Error(changed);
  const previous = bookmarks.get(key);
  const cursor =
    previous?.revision === revision && previous.char === args.offset
      ? { ...previous }
      : { char: 0, byte: 0, line: 1, revision };
  const size = Number(st.size);
  let page;
  try {
    signal?.throwIfAborted();
    page = await scan(chunks(fd, cursor.byte, size), args, cursor, bytes, signal);
  } catch (e) {
    if (e !== binary) throw e;
    return { binary: true, bytes: size, hint: "For media, use the relevant Hub skill with the file path." };
  }
  if (revisionOf(fstatSync(fd, { bigint: true })) !== revision) throw Error(changed);
  if (page.nextOffset !== undefined || page.nextMatchOffset !== undefined) bookmarks.set(key, cursor);
  else bookmarks.delete(key);
  if (local) return { revision, ...page };
  const { totalChars, offset, ...plain } = page;
  return plain;
}
