import fs from "node:fs";

function check(ok) {
  if (!ok) throw Error("Invalid Sound WAV");
}

// Validate RIFF boundaries, including metadata after the one audio chunk.
// Sound renders are PCM16. Public VoiceCaster previews may be IEEE float32.
function layout(b, preview = false) {
  check(
    b.toString("latin1", 0, 4) === "RIFF" &&
      b.readUInt32LE(4) + 8 === b.length &&
      b.toString("latin1", 8, 12) === "WAVE",
  );
  let rate, channels, width, start, length;
  for (let p = 12; p < b.length;) {
    const name = b.toString("latin1", p, p + 4),
      size = b.readUInt32LE(p + 4);
    p += 8;
    check(p + size + (size & 1) <= b.length);
    if (name === "fmt ") {
      check(!rate && size >= 16);
      let type = b.readUInt16LE(p);
      channels = b.readUInt16LE(p + 2);
      rate = b.readUInt32LE(p + 4);
      const bits = b.readUInt16LE(p + 14);
      if (type === 0xfffe) {
        check(
          size >= 40 &&
            b.readUInt16LE(p + 16) === 22 &&
            [0, bits].includes(b.readUInt16LE(p + 18)) &&
            b.toString("hex", p + 28, p + 40) === "00001000800000aa00389b71",
        );
        type = b.readUInt32LE(p + 24);
      }
      check((type === 1 && bits === 16) || (preview && type === 3 && bits === 32));
      width = bits / 8;
      check(
        [1, 2].includes(channels) &&
          rate > 0 &&
          rate <= 384000 &&
          b.readUInt32LE(p + 8) === rate * channels * width &&
          b.readUInt16LE(p + 12) === channels * width,
      );
    } else if (name === "data") {
      check(rate && !start && size > 0 && size % (width * channels) === 0);
      start = p;
      length = size;
    }
    p += size + (size & 1);
  }
  check(start);
  const data = b.subarray(start, start + length);
  if (width === 4) for (let i = 0; i < data.length; i += 4) check(Number.isFinite(data.readFloatLE(i)));
  return { rate, channels, data };
}

export function verifyPreview(bytes) {
  layout(bytes, true);
}

// The same 100 ms RMS windows run across joins. Count whole and partial
// windows below -50 dBFS toward the quiet tail, without modifying samples.
function meter(rate, channels) {
  const window = Math.max(1, Math.floor(rate / 10)) * channels;
  let peak = 0,
    energy = 0,
    samples = 0,
    quiet = 0,
    local = 0,
    count = 0;
  function flush() {
    quiet = local < count * 32768 ** 2 * 1e-5 ? quiet + count : 0;
    energy += local;
    samples += count;
    local = count = 0;
  }
  return {
    add(pcm) {
      for (let i = 0; i < pcm.length; i += 2) {
        const v = pcm.readInt16LE(i);
        peak = Math.max(peak, Math.abs(v));
        local += v * v;
        if (++count === window) flush();
      }
    },
    finish() {
      if (count) flush();
      const seconds = (n) => +(n / (channels * rate)).toFixed(4);
      const db = (v) => (v ? +(20 * Math.log10(v / 32768)).toFixed(2) : null);
      return {
        seconds: seconds(samples),
        sampleRate: rate,
        channels,
        peakDbfs: db(peak),
        rmsDbfs: db(Math.sqrt(energy / samples)),
        nearSilent: peak < 32768 * 10 ** (-70 / 20),
        quietTailSeconds: seconds(quiet),
      };
    },
  };
}

export function measure(bytes) {
  const { rate, channels, data } = layout(bytes);
  const stats = meter(rate, channels);
  stats.add(data);
  return stats.finish();
}

// Rebuild only the RIFF header. Each payload is copied byte-for-byte in
// chronological order, with at most one original in memory. On recovery,
// verify a prior export against those exact bytes rather than overwrite it.
export function joinWav(parts, fd, existingSize) {
  const compare = existingSize && Buffer.alloc(65536);
  function transfer(data, pos) {
    for (let i = 0; i < data.length;) {
      if (compare) {
        const length = Math.min(compare.length, data.length - i);
        const n = fs.readSync(fd, compare, 0, length, pos + i);
        check(n && data.subarray(i, i + n).equals(compare.subarray(0, n)));
        i += n;
      } else {
        const n = fs.writeSync(fd, data, i, data.length - i, pos + i);
        check(n);
        i += n;
      }
    }
  }
  let stats, rate, channels, clipSeconds;
  let total = 44;
  for (const part of parts) {
    const clip = layout(part);
    if (!stats) {
      ({ rate, channels } = clip);
      stats = meter(rate, channels);
    }
    check(clip.rate === rate && clip.channels === channels && total + clip.data.length - 8 <= 0xffffffff);
    transfer(clip.data, total);
    total += clip.data.length;
    stats.add(clip.data);
    clipSeconds = +(clip.data.length / (2 * channels * rate)).toFixed(4);
  }
  check(stats && (!existingSize || total === existingSize));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(total - 8, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(total - 44, 40);
  transfer(header, 0);
  check(fs.fstatSync(fd).size === total);
  return { ...stats.finish(), clipSeconds, joined: true };
}
