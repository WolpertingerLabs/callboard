// A minimal PNG encoder for tests: every colour type and bit depth the decoder
// accepts, every scanline filter, and hooks to build malformed files.
import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function chunk(type, data = Buffer.alloc(0), { badCrc = false } = {}) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((crc32(Buffer.concat([head.subarray(4), data])) ^ (badCrc ? 1 : 0)) >>> 0);
  return Buffer.concat([head, data, crc]);
}
export const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function ihdr(width, height, depth = 8, colour = 2, interlace = 0) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = depth;
  d[9] = colour;
  d[12] = interlace;
  return d;
}
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function filterRow(filter, row, prev, bpp) {
  const out = Buffer.alloc(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0,
      b = prev ? prev[i] : 0,
      c = i >= bpp && prev ? prev[i - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else if (filter === 4) {
      const p = a + b - c,
        pa = Math.abs(p - a),
        pb = Math.abs(p - b),
        pc = Math.abs(p - c);
      pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[i] = (row[i] - pred) & 0xff;
  }
  return out;
}
/**
 * Encode `pixel(x, y)` → [r, g, b] (or a palette index / grey level, per
 * colour type) as a PNG. Rows cycle through all five filters.
 */
export function encodePng(width, height, pixel, { colour = 2, depth = 8, palette, extraChunks = [] } = {}) {
  const channels = CHANNELS[colour];
  const stride = Math.ceil((width * channels * depth) / 8);
  const bpp = Math.max(1, (channels * depth) >> 3);
  const rows = [];
  let prev;
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(stride);
    for (let x = 0; x < width; x++) {
      const v = pixel(x, y);
      const samples = colour === 2 ? v : colour === 6 ? [...v, 255] : colour === 4 ? [v, 255] : [v];
      samples.forEach((sample, k) => {
        const index = x * channels + k;
        if (depth === 8) row[index] = sample;
        else if (depth === 16) row.writeUInt16BE(sample * 257, index * 2);
        else {
          const bit = index * depth;
          row[bit >> 3] |= (sample & ((1 << depth) - 1)) << (8 - depth - (bit & 7));
        }
      });
    }
    const filter = y % 5;
    rows.push(Buffer.from([filter]), filterRow(filter, row, prev, bpp));
    prev = row;
  }
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", ihdr(width, height, depth, colour)),
    ...(palette ? [chunk("PLTE", Buffer.from(palette.flat()))] : []),
    ...extraChunks,
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND"),
  ]);
}
/** A screen-like image: a light page, a dark "button" at (40..80, 40..60), with `edit(x, y, rgb)` applied. */
export function screen(width = 200, height = 120, edit = () => undefined) {
  return encodePng(width, height, (x, y) => {
    const base = x >= 40 && x < 80 && y >= 40 && y < 60 ? [30, 90, 200] : [240, 240, 240];
    return edit(x, y, base) ?? base;
  });
}
