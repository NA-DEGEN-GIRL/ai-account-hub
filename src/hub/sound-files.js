import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "../process.js";

// Mirror Sound's save_track.py validation in-process. Neither the original
// resource links nor the signed URLs ever leave memory or go to a subprocess.
const resourceName = /^((?:sound|music)-[0-9]{1,3}(?:\.[0-9]{1,2})?s-[0-9a-f]{12})\.(wav|dat|latents)$/;
const limits = { wav: 116_000_000, state: 10 * 1024 * 1024 };
function resource(link) {
  if (link?.type !== "resource_link" || typeof link.name !== "string") return;
  const match = resourceName.exec(link.name);
  if (!match || typeof link.uri !== "string" || !link.uri.startsWith("sediment://")) return;
  const kind = match[2] === "wav" ? "wav" : "state";
  const url = link._meta?.["openai/downloadUrl"];
  if (
    link.mimeType !== (kind === "wav" ? "audio/wav" : "application/octet-stream") ||
    !Number.isSafeInteger(link.size) ||
    link.size <= 0 ||
    link.size > limits[kind] ||
    typeof url !== "string" ||
    url.length > 65536 ||
    !/^https:\/\/sdmnt[a-z0-9]+\.oaiusercontent\.com\/[^\s\\#]+$/.test(url)
  )
    return;
  return { kind, stem: match[1], name: link.name, size: link.size, url };
}

function check(condition) {
  if (!condition) throw Error("Invalid Sound file");
}
const ownerOnly = (st) => process.platform === "win32" || (st.uid === process.getuid() && !(st.mode & 0o077));
function folder(home, ...parts) {
  let dir = home;
  // Inspect each parent before creating the next. Never follow a preexisting
  // link or apply permissions to an unfamiliar target.
  for (const part of ["", ...parts]) {
    dir = path.join(dir, part);
    if (part) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
    }
    const stat = fs.lstatSync(dir);
    check(stat.isDirectory() && !stat.isSymbolicLink() && ownerOnly(stat));
  }
  return dir;
}
function locations(hub, nonce) {
  check(typeof nonce === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(nonce));
  check(path.isAbsolute(hub.home) && path.relative(path.join(hub.home, "state"), hub.state) === "");
  return {
    original: folder(hub.home, ".private", "sound", nonce),
    output: folder(hub.home, "state", "media", "sound", nonce),
  };
}
function regular(file, limit) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat)
    check(stat.isFile() && stat.nlink === 1 && ownerOnly(stat) && stat.size > 0 && stat.size <= limit);
  return stat;
}
function originals(dir) {
  const saved = {};
  for (const name of fs.readdirSync(dir)) {
    const match = resourceName.exec(name);
    if (!match) continue;
    const kind = match[2] === "wav" ? "wav" : "state";
    const file = path.join(dir, name);
    check(!saved[kind] && (!saved.stem || saved.stem === match[1]) && regular(file, limits[kind]));
    saved.stem = match[1];
    saved[kind] = file;
  }
  return saved;
}

export function preflightSoundFiles(hub, nonce) {
  try {
    const { original, output } = locations(hub, nonce);
    check(!originals(original).stem && !fs.readdirSync(output).length);
    for (const dir of [original, output]) {
      const probe = path.join(dir, randomUUID() + ".probe");
      fs.writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
      try {
        // Exercise the same no-clobber publish operation before submitting a
        // render. Some writable volumes do not support hard links.
        fs.linkSync(probe, probe + ".link");
        fs.unlinkSync(probe + ".link");
      } finally {
        fs.unlinkSync(probe);
      }
    }
  } catch {
    throw Error("Sound needs fresh, writable private storage");
  }
}
export function soundFileState(hub, nonce) {
  try {
    const saved = originals(locations(hub, nonce).original);
    return { wav: !!saved.wav, state: !!saved.state };
  } catch {
    throw Error("Could not check saved Sound files");
  }
}

// Validate all RIFF boundaries, including metadata after the audio data.
// Levels are measured on PCM16 samples, without making any changes to the WAV.
function measure(b) {
  check(
    b.toString("latin1", 0, 4) === "RIFF" &&
      b.readUInt32LE(4) + 8 === b.length &&
      b.toString("latin1", 8, 12) === "WAVE",
  );
  let rate, channels, start, length;
  for (let p = 12; p < b.length;) {
    const name = b.toString("latin1", p, p + 4);
    const size = b.readUInt32LE(p + 4);
    p += 8;
    check(p + size + (size & 1) <= b.length);
    if (name === "fmt ") {
      check(!rate && size >= 16);
      const type = b.readUInt16LE(p);
      channels = b.readUInt16LE(p + 2);
      rate = b.readUInt32LE(p + 4);
      check(
        type === 1 ||
          (type === 0xfffe &&
            size >= 40 &&
            b.readUInt16LE(p + 16) === 22 &&
            [0, 16].includes(b.readUInt16LE(p + 18)) &&
            b.toString("hex", p + 24, p + 40) === "0100000000001000800000aa00389b71"),
      );
      check(
        [1, 2].includes(channels) &&
          rate > 0 &&
          rate <= 384000 &&
          b.readUInt32LE(p + 8) === rate * channels * 2 &&
          b.readUInt16LE(p + 12) === channels * 2 &&
          b.readUInt16LE(p + 14) === 16,
      );
    } else if (name === "data") {
      check(rate && !start && size > 0 && size % (2 * channels) === 0);
      start = p;
      length = size;
    }
    p += size + (size & 1);
  }
  check(start);
  const window = Math.max(1, Math.floor(rate / 10)) * channels * 2;
  let peak = 0,
    energy = 0,
    quiet = 0;
  for (let offset = start; offset < start + length; offset += window) {
    const end = Math.min(offset + window, start + length);
    let local = 0;
    for (let i = offset; i < end; i += 2) {
      const v = b.readInt16LE(i);
      peak = Math.max(peak, Math.abs(v));
      local += v * v;
    }
    energy += local;
    quiet = local < ((end - offset) / 2) * 32768 ** 2 * 1e-5 ? quiet + end - offset : 0;
  }
  const seconds = (bytes) => +(bytes / (2 * channels * rate)).toFixed(4);
  const db = (v) => (v ? +(20 * Math.log10(v / 32768)).toFixed(2) : null);
  return {
    seconds: seconds(length),
    sampleRate: rate,
    channels,
    peakDbfs: db(peak),
    rmsDbfs: db(Math.sqrt(energy / (length / 2))),
    nearSilent: peak < 32768 * 10 ** (-70 / 20),
    quietTailSeconds: seconds(quiet),
  };
}

async function download(dir, item, signal, fetchImpl) {
  const temp = path.join(dir, randomUUID() + ".part");
  const handle = await fs.promises.open(temp, "wx", 0o600);
  try {
    try {
      const timeout = AbortSignal.timeout(90_000);
      const response = await fetchImpl(item.url, {
        redirect: "error",
        credentials: "omit",
        headers: { "accept-encoding": "identity" },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.status !== 200 || response.redirected || !response.body) {
        await response.body?.cancel();
        return;
      }
      let remaining = item.size;
      for await (const chunk of response.body) {
        remaining -= chunk.length;
        check(remaining >= 0);
        await handle.writeFile(chunk);
      }
      check(remaining === 0);
      await handle.sync();
    } finally {
      await handle.close();
    }
    check(regular(temp, item.size)?.size === item.size);
    if (item.kind === "wav") measure(fs.readFileSync(temp));
    // Publish complete files only. Hard-link creation fails if another worker
    // already published this name, and never overwrites an existing path.
    fs.linkSync(temp, path.join(dir, item.name));
  } finally {
    fs.unlinkSync(temp);
  }
}

export async function saveSoundFiles(hub, nonce, result, { signal, fetchImpl = fetch } = {}) {
  try {
    const dir = locations(hub, nonce).original;
    const saved = originals(dir);
    const links = Array.isArray(result?.content) ? result.content.map(resource).filter(Boolean) : [];
    const candidates = links.some((x) => x.kind === "wav") ? links.filter((x) => x.kind === "wav") : links;
    const stems = new Set(candidates.map((x) => x.stem));
    const stem = saved.stem ?? (stems.size === 1 ? candidates[0].stem : null);
    for (const kind of ["wav", "state"]) {
      const link = links.find((x) => x.kind === kind && x.stem === stem);
      if (!link || saved[kind] || signal?.aborted) continue;
      try {
        await download(dir, link, signal, fetchImpl);
      } catch {
        // Keep any verified sibling. The caller owns the one allowed recovery
        // lookup for missing files, including expired signed URLs.
      }
    }
    return soundFileState(hub, nonce);
  } catch {
    throw Error("Could not store Sound files");
  }
}

async function encode(output, seconds, signal, run) {
  const mp3 = path.join(output, "audio.mp3");
  const temp = randomUUID() + ".mp3";
  const staged = path.join(output, temp);
  const args = ["-nostdin", "-v", "error", "-xerror", "-n", "-protocol_whitelist", "file"];
  const options = { cwd: output, signal, timeoutMs: 90_000, killTree: true };
  const exists = regular(mp3, limits.wav);
  try {
    if (!exists) {
      await run(
        "ffmpeg",
        [
          ...args,
          "-f",
          "wav",
          "-i",
          "audio.wav",
          "-map",
          "0:a:0",
          "-map_metadata",
          "-1",
          "-codec:a",
          "libmp3lame",
          "-q:a",
          "2",
          temp,
        ],
        options,
      );
      if (process.platform !== "win32") fs.chmodSync(staged, 0o600);
      check(regular(staged, limits.wav));
    }
    const { stdout } = await run(
      "ffmpeg",
      [
        ...args,
        "-f",
        "mp3",
        "-i",
        exists ? "audio.mp3" : temp,
        "-progress",
        "pipe:1",
        "-nostats",
        "-f",
        "null",
        "-",
      ],
      options,
    );
    const decoded = Number([...stdout.matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1]) / 1e6;
    check(decoded > 0 && Math.abs(decoded - seconds) <= 0.15);
    if (!exists) fs.linkSync(staged, mp3);
    return mp3;
  } finally {
    if (!exists) fs.rmSync(staged, { force: true });
  }
}

export async function exportSoundFiles(hub, nonce, { signal, run = runCommand } = {}) {
  try {
    const { original, output } = locations(hub, nonce);
    const saved = originals(original);
    check(saved.wav);
    const bytes = fs.readFileSync(saved.wav);
    const stats = measure(bytes);
    const wavPath = path.join(output, "audio.wav");
    if (regular(wavPath, limits.wav)) check(fs.readFileSync(wavPath).equals(bytes));
    else {
      const temp = path.join(output, randomUUID() + ".part");
      fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
      try {
        fs.linkSync(temp, wavPath);
      } finally {
        fs.unlinkSync(temp);
      }
    }
    const warnings = [];
    if (!saved.state) warnings.push("The continuation file was unavailable.");
    if (stats.nearSilent) warnings.push("The recording is nearly silent.");
    if (stats.quietTailSeconds > Math.max(1, stats.seconds * 0.35))
      warnings.push("Check the long quiet tail.");
    let mp3Path;
    try {
      mp3Path = await encode(output, stats.seconds, signal, run);
    } catch {
      warnings.push("Could not export a verified MP3. Use the original WAV.");
    }
    return { wavPath, ...(mp3Path && { mp3Path }), ...stats, warnings };
  } catch {
    throw Error("Could not export a verified Sound WAV");
  }
}
