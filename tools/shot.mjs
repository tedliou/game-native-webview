// T16 (spec/conformance.md): how much of an OS screenshot is the test page background #1f2937.
// Includes a small PNG reader (8-bit RGB/RGBA, not interlaced) so the check needs no packages.
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

const BG = [0x1f, 0x29, 0x37];
const TOLERANCE = 8;
export const T16_MIN_SHARE = 0.25;

export function readPng(file) {
  const buf = readFileSync(file);
  let pos = 8, width = 0, height = 0, colorType = 0, depth = 0, interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      depth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const channels = { 2: 3, 6: 4 }[colorType];
  if (depth !== 8 || !channels || interlace) throw new Error(`unsupported PNG (depth ${depth}, color type ${colorType}, interlace ${interlace})`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[y * stride + x - channels] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? px[(y - 1) * stride + x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + x] = v & 0xff;
    }
  }
  return { width, height, channels, px };
}

/** Share of pixels within TOLERANCE of the page background, 0..1. */
export function backgroundShare(file) {
  const { width, height, channels, px } = readPng(file);
  let hit = 0;
  for (let i = 0; i < width * height; i++) {
    const o = i * channels;
    if (Math.abs(px[o] - BG[0]) <= TOLERANCE && Math.abs(px[o + 1] - BG[1]) <= TOLERANCE && Math.abs(px[o + 2] - BG[2]) <= TOLERANCE) hit++;
  }
  return hit / (width * height);
}

/** The T16 step in the same shape as the in-game steps. */
export function t16Step(file, ms) {
  try {
    const share = backgroundShare(file);
    const pct = (share * 100).toFixed(1);
    return { id: "T16", pass: share >= T16_MIN_SHARE, ms, detail: share >= T16_MIN_SHARE ? "" : `background ${pct}% of screenshot` };
  } catch (e) {
    return { id: "T16", pass: false, ms, detail: String(e.message ?? e) };
  }
}

if (process.argv[1]?.endsWith("shot.mjs") && process.argv[2]) {
  console.log(`${(backgroundShare(process.argv[2]) * 100).toFixed(1)}%`);
}
