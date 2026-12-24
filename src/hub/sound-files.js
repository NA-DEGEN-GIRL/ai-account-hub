import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "../process.js";
import { joinWav, measure, verifyPreview } from "./sound-join.js";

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
function folder(home, parts, create = true) {
  let dir = home;
  // Inspect each parent before creating the next. Never follow a preexisting
  // link or apply permissions to an unfamiliar target.
  for (const part of ["", ...parts]) {
    dir = path.join(dir, part);
    if (part && create) {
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
function safeHome(hub) {
  check(path.isAbsolute(hub.home) && path.relative(path.join(hub.home, "state"), hub.state) === "");
  return hub.home;
}
function originalDir(hub, nonce, create = false) {
  check(typeof nonce === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(nonce));
  return folder(safeHome(hub), [".private", "sound", nonce], create);
}
function locations(hub, nonce) {
  return {
    original: originalDir(hub, nonce, true),
    output: folder(hub.home, ["state", "media", "sound", nonce]),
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

// Open only verified WAV paths. Continuation data is opaque to the Hub.
function openVerified(file, expected) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
  );
  try {
    const actual = fs.fstatSync(fd);
    check(
      actual.isFile() &&
        actual.nlink === 1 &&
        ownerOnly(actual) &&
        actual.dev === expected.dev &&
        actual.ino === expected.ino &&
        actual.size === expected.size,
    );
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}
function readWav(file) {
  const before = regular(file, limits.wav);
  check(before);
  const fd = openVerified(file, before);
  try {
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Internal only. The caller separately checks the original job, login and
// workspace. The 180-second input budget counts THIS clip, not a playback mix.
export function resolveSoundSource(hub, nonce) {
  try {
    const saved = originals(originalDir(hub, nonce));
    check(saved.wav && saved.state?.endsWith(".dat"));
    const { seconds } = measure(readWav(saved.wav));
    check(seconds > 0 && seconds <= 180);
    return { statePath: saved.state, seconds, wavPath: saved.wav };
  } catch {
    throw Error("A verified original Sound recording and its matching continuation are required");
  }
}

function publish(file, limit, writeOrVerify) {
  const existing = regular(file, limit);
  const stage = path.join(path.dirname(file), randomUUID() + ".part");
  const fd = existing ? openVerified(file, existing) : fs.openSync(stage, "wx", 0o600);
  try {
    let result;
    try {
      result = writeOrVerify(fd, existing?.size);
      if (!existing) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!existing) fs.linkSync(stage, file);
    return result;
  } finally {
    if (!existing) fs.unlinkSync(stage);
  }
}
function publishOriginal(file, bytes) {
  publish(file, limits.wav, (fd, size) => {
    if (size) check(size === bytes.length && fs.readFileSync(fd).equals(bytes));
    else fs.writeFileSync(fd, bytes);
  });
}

// VoiceCaster returns one inline WAV. Do not accept a URL, caller-provided
// filename, path, state or another format as a public voice audition.
export async function saveVoicePreview(hub, ref, raw, { signal } = {}) {
  try {
    signal?.throwIfAborted();
    check(
      typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref) && !raw?.isError && Array.isArray(raw?.content),
    );
    const clips = raw.content.filter((x) => x?.type === "audio");
    check(clips.length === 1 && clips[0].mimeType === "audio/wav");
    const { data } = clips[0];
    check(
      typeof data === "string" &&
        data.length > 0 &&
        data.length <= Math.ceil(limits.wav / 3) * 4 &&
        data.length % 4 === 0 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(data),
    );
    const bytes = Buffer.from(data, "base64");
    check(bytes.length <= limits.wav && bytes.toString("base64") === data);
    verifyPreview(bytes);
    const directory = folder(safeHome(hub), ["state", "media", "sound-voices"]);
    const wavPath = path.join(directory, ref + ".wav");
    publishOriginal(wavPath, bytes);
    return wavPath;
  } catch {
    throw Error("Could not save a verified Sound voice preview");
  }
}

// Only a trusted receipt identifying the returned WAV as an extension permits
// appending it. Walk backwards to the last standalone take. Never concatenate
// a previous public mix or another account's originals.
function* playbackParts(hub, nonce, sourceNonce) {
  const read = hub.db.prepare(
    "SELECT j.accountId,j.state,r.details FROM job j JOIN recovery r USING(nonce) WHERE j.kind='sound' AND j.nonce=?",
  );
  const seen = new Set();
  let account, identity, login;
  for (let id = nonce; ;) {
    check(typeof id === "string" && !seen.has(id));
    const row = read.get(id);
    check(row);
    const proof = JSON.parse(row.details);
    if (id === nonce) {
      check(
        proof.extensionClip === true && proof.sourceNonce === sourceNonce && proof.identity && proof.login,
      );
      account = row.accountId;
      ({ identity, login } = proof);
    } else {
      check(
        row.state === "completed" &&
          row.accountId === account &&
          identity === proof.identity &&
          login === proof.login,
      );
    }
    seen.add(id);
    if (proof.extensionClip !== true) break;
    id = proof.sourceNonce;
  }
  for (const id of [...seen].reverse()) {
    const files = originals(originalDir(hub, id));
    check(files.wav);
    yield readWav(files.wav);
  }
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

export async function exportSoundFiles(
  hub,
  nonce,
  { signal, run = runCommand, sourceNonce, extensionClip } = {},
) {
  try {
    const { original, output } = locations(hub, nonce);
    const saved = originals(original);
    check(saved.wav);
    const wavPath = path.join(output, "audio.wav");
    let stats;
    if (extensionClip === true) {
      check(sourceNonce);
      stats = publish(wavPath, 0xffffffff + 8, (fd, size) =>
        joinWav(playbackParts(hub, nonce, sourceNonce), fd, size),
      );
    } else {
      const bytes = readWav(saved.wav);
      stats = measure(bytes);
      publishOriginal(wavPath, bytes);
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
