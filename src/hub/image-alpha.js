import { PNG } from "pngjs";

// pngjs bounds decompression for non-interlaced images using the final IHDR.
// Check that the inspected dimensions are the only ones the decoder can see.
function readAlpha(data, { width, height }, layer = false) {
  if (
    width * height > 16777216 ||
    Math.max(width, height) > 16384 ||
    data.readUInt32BE(8) !== 13 ||
    data.toString("ascii", 12, 16) !== "IHDR" ||
    data.readUInt32BE(16) !== width ||
    data.readUInt32BE(20) !== height ||
    data[28] !== 0
  )
    throw Error("Use a non-interlaced PNG with up to 16777216 pixels and a maximum edge of 16384");
  let palette = false,
    chunks = 0;
  for (let pos = 33; pos < data.length;) {
    const length = data.readUInt32BE(pos);
    const type = data.toString("ascii", pos + 4, pos + 8);
    if (++chunks > 65536 || type === "IHDR" || (type === "PLTE" && (palette || length > 768)))
      throw Error("Invalid PNG chunk layout");
    if (type === "PLTE") palette = true;
    pos += length + 12;
    if (pos > data.length || (type === "IEND" && pos !== data.length))
      throw Error("Invalid PNG chunk length");
  }
  const pixels = PNG.sync.read(data, { skipRescale: data[24] === 16 }).data;
  const max = data[24] === 16 ? 65535 : 255;
  let clear = false,
    visible = false,
    nonOpaque = false;
  let emptyPixels = 0,
    visiblePixels = 0;
  const minimum = Math.max(2, Math.ceil((width * height) / 10000));
  for (let i = 3; i < pixels.length; i += 4) {
    const alpha = pixels[i];
    if (alpha === 0) clear = true;
    if (alpha > 0) visible = true;
    if (alpha < max) nonOpaque = true;
    if (layer) {
      if (!alpha) emptyPixels++;
      if (alpha >= max / 2) visiblePixels++;
      if (emptyPixels >= minimum && visiblePixels >= minimum) break;
    } else if (visible && clear) break;
  }
  return { clear, visible, nonOpaque, hasCutout: emptyPixels >= minimum && visiblePixels >= minimum };
}

export function validateMask(mask, target) {
  if (mask.format !== "png" || target.format !== "png" || ![4, 6].includes(mask.data[25]))
    throw Error("Mask requires a PNG target and a PNG mask with an alpha channel");
  if (mask.width !== target.width || mask.height !== target.height)
    throw Error("Mask and first PNG must have the same dimensions");
  let alpha;
  try {
    alpha = readAlpha(mask.data, mask);
  } catch {
    throw Error("Invalid mask. Use a non-interlaced alpha PNG up to 16777216 pixels and 16384 per edge");
  }
  if (!alpha.clear) throw Error("Mask must have fully transparent pixels to mark the requested edit area");
}

// A paid output is always preserved. A colour channel or a filename alone
// cannot prove that the returned image actually contains transparent pixels.
export function checkTransparency(data, info, { layer = false } = {}) {
  if (info.format === "png") {
    try {
      const alpha = readAlpha(data, info, layer);
      if (!alpha.nonOpaque)
        return {
          transparency: "opaque",
          warning: "No transparent pixels were found in the returned PNG.",
        };
      if (!alpha.visible)
        return {
          transparency: "unverified",
          warning: "The returned PNG has no visible pixels.",
        };
      if (layer && !alpha.hasCutout)
        return {
          transparency: "unverified",
          warning: "A separate part needs both a clear background and a visible subject.",
        };
      return { transparency: "verified" };
    } catch {
      // Keep the original when the decoder cannot safely inspect it.
    }
  }
  return {
    transparency: "unverified",
    warning: "Output transparency was not verified. Inspect the original.",
  };
}
