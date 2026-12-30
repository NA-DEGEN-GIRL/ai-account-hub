import path from "node:path";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { runCommand } from "../process.js";
import { digest, MediaError } from "./jobs.js";
import { layout, measure, wavHeader } from "./sound-join.js";
import { nativeHubPath, pathHelp } from "./paths.js";

const formats = new Map([
  [".wav", "wav"],
  [".mp3", "mp3"],
  [".ogg", "ogg"],
  [".opus", "ogg"],
  [".flac", "flac"],
  [".m4a", "mov"],
  [".aac", "aac"],
]);
const MiB = 1024 * 1024;
const maxSource = 128 * MiB;
const maxDecoded = 128 * MiB;
const maxSeconds = 600;
const maxParts = 52;
// A large completed MCP event can turn into a truncated text block in Codex.
// Bound each encoded part by bytes, including room for base64 and framing.
const codexBytes = 590000;
const fileOptions = { mode: 0o600, flag: "wx" };
const same = (a, b) =>
  a.isFile() &&
  a.nlink === 1 &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;

// Read a bounded snapshot, never let a subprocess open a caller-supplied path.
// On a canonical host path, a newly redirected parent is also a change.
export async function audioInputs(files, signal, hub) {
  const inputs = [];
  let remaining = 2 * maxSource;
  for (const item of files) {
    signal?.throwIfAborted();
    const source = typeof item === "string" ? { path: item } : item;
    const file = nativeHubPath(hub, source.path);
    const spec = { ...source, path: file };
    const format = formats.get(path.extname(file).toLowerCase());
    if (!format || !path.isAbsolute(file))
      throw Error("Use an absolute WAV, MP3, OGG, Opus, FLAC, M4A or AAC path. " + pathHelp);
    if (spec.endSeconds !== undefined && !(spec.endSeconds > (spec.startSeconds ?? 0)))
      throw Error("endSeconds must be later than startSeconds");
    if (spec.endSeconds !== undefined && spec.endSeconds - (spec.startSeconds ?? 0) > maxSeconds)
      throw Error("Select at most 600 seconds of audio per analysis.");
    const before = await fs.lstat(file);
    if (!before.isFile() || before.nlink !== 1 || path.relative(await fs.realpath(file), file))
      throw Error("Audio requires a regular file without links. " + pathHelp);
    if (!before.size || before.size > Math.min(maxSource, remaining))
      throw Error("Audio files must be nonempty, at most 128 MiB each and 256 MiB combined");
    remaining -= before.size;
    const fd = await fs.open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      if (!same(await fd.stat(), before)) throw Error("Audio file changed before reading");
      const bytes = Buffer.allocUnsafe(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw Error("Audio file changed while reading");
        offset += bytesRead;
      }
      if (
        !same(await fd.stat(), before) ||
        !same(await fs.lstat(file), before) ||
        path.relative(await fs.realpath(file), file)
      )
        throw Error("Audio file changed while reading");
      inputs.push({ spec, format, digest: digest(bytes), before, bytes });
    } finally {
      await fd.close();
    }
  }
  return inputs;
}

export async function unchangedAudio(inputs) {
  for (const { spec, before, digest: expected } of inputs) {
    const st = await fs.lstat(spec.path).catch(() => null);
    if (st && same(st, before)) continue;
    // A copied file may finish updating its timestamps while the provider
    // listens. Revalidate only that file and compare the original bytes.
    const fresh = await audioInputs([spec]).catch(() => null);
    if (fresh?.[0].digest !== expected) return false;
  }
  return true;
}

async function ffmpeg(cwd, args, signal) {
  try {
    const result = await runCommand(
      "ffmpeg",
      ["-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-n", ...args],
      {
        cwd,
        signal,
        timeoutMs: 90000,
        noCmd: true,
        killTree: true,
        allowFailure: true,
      },
    );
    if (result.code) throw Error();
  } catch (e) {
    signal?.throwIfAborted();
    throw new MediaError(
      e?.details?.notSubmitted
        ? "Install FFmpeg on the Hub host for compressed or long audio. Short 16-bit PCM WAV works directly."
        : "Cannot convert the selected audio. Check its format and the Hub host's FFmpeg installation.",
    );
  }
}

const wav = (rate, channels, data) => Buffer.concat([wavHeader(rate, channels, data.length), data]);
const seconds = (frames, rate) => +(frames / rate).toFixed(7);

async function decode({ bytes, spec, format }, cwd, signal) {
  let decoded;
  if (format === "wav") {
    try {
      decoded = layout(bytes);
    } catch {
      /* Try other WAV codecs with FFmpeg. */
    }
  }
  let offset = 0;
  if (!decoded || decoded.rate > 48000 || decoded.rate < 8000) {
    const input = path.join(cwd, "source.bin");
    const output = path.join(cwd, "decoded.wav");
    offset = spec.startSeconds ?? 0;
    const length = Math.min(maxSeconds + 1, (spec.endSeconds ?? Infinity) - offset + 0.05);
    await fs.writeFile(input, bytes, fileOptions);
    try {
      // Force the demuxer. Never let a renamed playlist open URLs or other files.
      await ffmpeg(
        cwd,
        [
          "-protocol_whitelist",
          "file",
          "-f",
          format,
          ...(format === "mov" ? ["-enable_drefs", "0"] : []),
          "-i",
          "source.bin",
          "-ss",
          String(offset),
          "-t",
          String(length),
          "-map",
          "0:a:0",
          "-vn",
          "-sn",
          "-dn",
          "-map_metadata",
          "-1",
          "-ar",
          "48000",
          "-c:a",
          "pcm_s16le",
          "-fs",
          String(maxDecoded),
          "decoded.wav",
        ],
        signal,
      );
      const st = await fs.lstat(output);
      if (!st.isFile() || st.nlink !== 1 || st.size >= maxDecoded - 65536)
        throw new MediaError("Decoded audio is too large. Select a shorter interval.");
      try {
        decoded = layout(await fs.readFile(output));
      } catch {
        throw new MediaError("Expected nonempty mono or stereo audio. Check the selected interval.");
      }
    } finally {
      await Promise.all([input, output].map((p) => fs.unlink(p).catch(() => {})));
    }
  }
  const { rate, channels, data } = decoded;
  const first = Math.round(((spec.startSeconds ?? 0) - offset) * rate);
  const last =
    spec.endSeconds === undefined
      ? data.length / (channels * 2)
      : Math.round((spec.endSeconds - offset) * rate);
  if (first >= last || last > data.length / (channels * 2))
    throw new MediaError("Audio interval is empty or extends beyond the recording. Check each file's times.");
  const samples = data.subarray(first * channels * 2, last * channels * 2);
  return { rate, channels, samples, start: offset + first / rate, frames: last - first };
}

// Match sample peaks only on explicit request. Keep the meter readings from
// before gain and never amplify digital silence.
function matchPeak(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 2) peak = Math.max(peak, Math.abs(samples.readInt16LE(i)));
  if (!peak) return 0;
  const factor = 29204 / peak;
  for (let i = 0; i < samples.length; i += 2)
    samples.writeInt16LE(Math.round(samples.readInt16LE(i) * factor), i);
  return +(20 * Math.log10(factor)).toFixed(3);
}

async function preview(cwd, data, signal) {
  const input = path.join(cwd, "part.wav");
  const output = path.join(cwd, "part.mp3");
  await fs.writeFile(input, data, fileOptions);
  try {
    await ffmpeg(
      cwd,
      [
        "-protocol_whitelist",
        "file",
        "-f",
        "wav",
        "-i",
        "part.wav",
        "-map_metadata",
        "-1",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "192k",
        "part.mp3",
      ],
      signal,
    );
    return await fs.readFile(output);
  } finally {
    await Promise.all([input, output].map((p) => fs.unlink(p).catch(() => {})));
  }
}

export async function stageAudio(prepared, cwd, signal) {
  const { inputs, options, provider } = prepared;
  const clips = [],
    parts = [],
    decoded = [];
  const codex = provider === "codex";
  let pcmParts = 0,
    long = false;
  let duration = 0;
  for (const source of inputs) {
    signal?.throwIfAborted();
    const selection = await decode(source, cwd, signal);
    source.bytes = undefined;
    decoded.push(selection);
    pcmParts += Math.ceil(selection.frames / Math.floor((codexBytes - 44) / (selection.channels * 2)));
    long ||= selection.samples.length > 4 * (codexBytes - 44);
    duration += selection.frames / selection.rate;
    if (duration > maxSeconds + 1e-6)
      throw new MediaError("Select at most 600 seconds of audio per analysis.");
  }
  // Apply the same transport to every candidate in a comparison. In auto,
  // ceil(600 / 22) + 24 parts covers every permitted batch.
  const mp3 = codex && options.transport === "auto" && (long || pcmParts > maxParts);
  for (const [index, source] of inputs.entries()) {
    const id = "A" + (index + 1);
    const { rate, channels, samples, start, frames } = decoded[index];
    const stats = measure(wav(rate, channels, samples));
    const gainDb = options.normalize ? matchPeak(samples) : 0;
    const limit = !codex ? rate * 45 : mp3 ? rate * 22 : Math.floor((codexBytes - 44) / (channels * 2));
    // Balance parts so that even the last has enough context for listening.
    const count = Math.ceil(frames / limit);
    if (parts.length + count > maxParts)
      throw new MediaError("Too many audio parts. Use shorter intervals, fewer files or transport=auto.");
    clips.push({
      id,
      file: path.basename(source.spec.path),
      startSeconds: start,
      endSeconds: +(start + frames / rate).toFixed(7),
      ...stats,
      gainDb,
      encoding: mp3 ? "mp3-192k" : "pcm16",
      delivered: [],
      missing: [],
    });
    for (let n = 0; n < count; n++) {
      const first = Math.floor((n * frames) / count),
        last = Math.floor(((n + 1) * frames) / count);
      const pcm = wav(rate, channels, samples.subarray(first * channels * 2, last * channels * 2));
      const data = mp3 ? await preview(cwd, pcm, signal) : pcm;
      if (!data.length || (codex && data.length > codexBytes))
        throw new MediaError("Audio part exceeds transport limit");
      const part = id + "-" + (n + 1);
      const file = path.join(cwd, part + (mp3 ? ".mp3" : ".wav"));
      await fs.writeFile(file, data, fileOptions);
      parts.push({
        id,
        part,
        file,
        hash: digest(data),
        mimeType: mp3 ? "audio/mpeg" : "audio/wav",
        startSeconds: +(start + seconds(first, rate)).toFixed(7),
        endSeconds: +(start + seconds(last, rate)).toFixed(7),
      });
    }
  }
  return { clips, parts };
}
