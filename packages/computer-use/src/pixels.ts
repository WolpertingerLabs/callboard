/**
 * Screen comparison for approved actions: did the screen stay the screen the
 * action was approved against?
 *
 * The PNG bytes come from a driver, and through a remote driver from whatever
 * runs inside a sandbox, so the decoder treats them as hostile. It decodes only
 * what screenshot producers emit (non-interlaced, every standard colour type
 * and bit depth), checks every chunk's CRC, refuses unknown critical chunks,
 * and sizes the inflate from the declared dimensions BEFORE inflating, with a
 * hard output cap: a decompression bomb stops at `maxOutputLength`. Anything it
 * does not understand is `undefined`, and the caller fails closed on that.
 */
import { inflateSync } from "node:zlib";

/** Largest declared width or height decoded. */
export const MAX_DECODE_DIMENSION = 8192;
/** Largest inflated scanline data decoded (an 8K RGBA screen is ~127 MiB). */
export const MAX_INFLATED_BYTES = 128 * 1024 * 1024;
/** Largest total IDAT payload accepted before inflating. */
const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;

export interface DecodedImage {
  width: number;
  height: number;
  /** 8-bit RGB, row-major; alpha is ignored (screenshots are opaque). */
  rgb: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** Samples per pixel, and the bit depths the PNG spec allows, by colour type. */
const COLOUR_TYPES: Record<number, { channels: number; depths: readonly number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

/** Decode a PNG to 8-bit RGB, or `undefined` if it is malformed, unsupported or over the limits. */
export function decodePng(png: Uint8Array): DecodedImage | undefined {
  try {
    return decode(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
  } catch {
    return undefined;
  }
}

function decode(buf: Buffer): DecodedImage | undefined {
  if (buf.length < 8 + 25 || !buf.subarray(0, 8).equals(SIGNATURE)) return undefined;
  let offset = 8;
  let header: { width: number; height: number; depth: number; colour: number } | undefined;
  let palette: Buffer | undefined;
  const idat: Buffer[] = [];
  let compressed = 0;
  let ended = false;
  let seenIdat = false;
  let idatEnded = false;
  while (offset < buf.length) {
    if (ended || offset + 12 > buf.length) return undefined;
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > buf.length) return undefined;
    const type = buf.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return undefined;
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (crc32(buf, offset + 4, offset + 8 + length) !== buf.readUInt32BE(offset + 8 + length)) return undefined;
    offset += 12 + length;
    if (!header && type !== "IHDR") return undefined;
    switch (type) {
      case "IHDR": {
        if (header || length !== 13) return undefined;
        const width = data.readUInt32BE(0),
          height = data.readUInt32BE(4),
          depth = data[8]!,
          colour = data[9]!;
        if (width < 1 || height < 1 || width > MAX_DECODE_DIMENSION || height > MAX_DECODE_DIMENSION) return undefined;
        if (!COLOUR_TYPES[colour]?.depths.includes(depth)) return undefined;
        // Compression and filter method 0 are the only ones defined; interlacing is refused.
        if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return undefined;
        header = { width, height, depth, colour };
        break;
      }
      case "PLTE":
        if (palette || seenIdat || length === 0 || length % 3 !== 0 || length > 256 * 3) return undefined;
        palette = data;
        break;
      case "IDAT":
        // IDAT chunks must be consecutive.
        if (idatEnded) return undefined;
        seenIdat = true;
        compressed += length;
        if (compressed > MAX_COMPRESSED_BYTES) return undefined;
        idat.push(data);
        break;
      case "IEND":
        if (length !== 0) return undefined;
        ended = true;
        break;
      default:
        // An unknown critical chunk changes how the image decodes: refuse it. Ancillary chunks are skipped.
        if (type.charCodeAt(0) < 0x61) return undefined;
        break;
    }
    if (type !== "IDAT" && seenIdat) idatEnded = true;
  }
  if (!ended || !header || !seenIdat) return undefined;
  const { width, height, depth, colour } = header;
  if (colour === 3 && !palette) return undefined;
  const channels = COLOUR_TYPES[colour]!.channels;
  const bitsPerPixel = channels * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const expected = height * (stride + 1);
  // Sized from the declared dimensions before any inflating.
  if (expected > MAX_INFLATED_BYTES) return undefined;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  if (raw.length !== expected) return undefined;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = y > 0 ? dst - stride : -1;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i]!;
      const a = i >= bpp ? rows[dst + i - bpp]! : 0;
      const b = prev >= 0 ? rows[prev + i]! : 0;
      const c = i >= bpp && prev >= 0 ? rows[prev + i - bpp]! : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c,
            pa = Math.abs(p - a),
            pb = Math.abs(p - b),
            pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          return undefined;
      }
      rows[dst + i] = v & 0xff;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  const sample = (row: number, index: number): number => {
    // The index-th sample of a row, scaled to 8 bits (16-bit takes the high byte).
    if (depth === 8) return rows[row + index]!;
    if (depth === 16) return rows[row + index * 2]!;
    const bit = index * depth;
    const v = (rows[row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
    return colour === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
  };
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      if (colour === 3) {
        const index = sample(row, x);
        if (index * 3 + 2 >= palette!.length) return undefined;
        rgb[o] = palette![index * 3]!;
        rgb[o + 1] = palette![index * 3 + 1]!;
        rgb[o + 2] = palette![index * 3 + 2]!;
      } else if (colour === 0 || colour === 4) {
        const g = sample(row, x * channels);
        rgb[o] = rgb[o + 1] = rgb[o + 2] = g;
      } else {
        rgb[o] = sample(row, x * channels);
        rgb[o + 1] = sample(row, x * channels + 1);
        rgb[o + 2] = sample(row, x * channels + 2);
      }
    }
  }
  return { width, height, rgb };
}

/** Half the side of the box compared around each input point. */
export const REGION_RADIUS = 32;
/** A region pixel differs when any channel moves by more than this. */
export const REGION_CHANNEL_TOLERANCE = 24;
/** A region fails when more than this share of its pixels differ (a blinking caret is under 1%). */
export const REGION_MAX_CHANGED = 0.02;
/** The whole screen is compared as a GRID×GRID lattice of mean luminance. */
export const GRID = 32;
/** A grid cell differs when its mean luminance moves by more than this (0–255). */
export const GRID_LUMA_TOLERANCE = 10;
/** The screen fails when more than this share of grid cells differ. */
export const GRID_MAX_CHANGED = 0.03;

/**
 * Is `after` still the screen `before` was? Every point's surrounding box must
 * match almost exactly, and the screen as a whole must match within a small
 * tolerance — so a blinking caret or a spinner elsewhere passes, but a control
 * swapped under the point, a dialog, a scroll or a layout shift does not.
 */
export function sameScreen(before: DecodedImage, after: DecodedImage, points: readonly { x: number; y: number }[]): boolean {
  if (before.width !== after.width || before.height !== after.height) return false;
  const { width, height } = before;
  for (const { x, y } of points) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) return false;
    const x0 = Math.max(0, x - REGION_RADIUS),
      x1 = Math.min(width, x + REGION_RADIUS),
      y0 = Math.max(0, y - REGION_RADIUS),
      y1 = Math.min(height, y + REGION_RADIUS);
    let changed = 0;
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const o = (yy * width + xx) * 3;
        if (
          Math.abs(before.rgb[o]! - after.rgb[o]!) > REGION_CHANNEL_TOLERANCE ||
          Math.abs(before.rgb[o + 1]! - after.rgb[o + 1]!) > REGION_CHANNEL_TOLERANCE ||
          Math.abs(before.rgb[o + 2]! - after.rgb[o + 2]!) > REGION_CHANNEL_TOLERANCE
        )
          changed++;
      }
    }
    if (changed > (x1 - x0) * (y1 - y0) * REGION_MAX_CHANGED) return false;
  }
  const a = lumaGrid(before),
    b = lumaGrid(after);
  let cells = 0,
    changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (Number.isNaN(a[i]!)) continue;
    cells++;
    if (Math.abs(a[i]! - b[i]!) > GRID_LUMA_TOLERANCE) changed++;
  }
  return changed <= cells * GRID_MAX_CHANGED;
}

function lumaGrid(image: DecodedImage): Float64Array {
  const { width, height, rgb } = image;
  const sums = new Float64Array(GRID * GRID),
    counts = new Float64Array(GRID * GRID);
  for (let y = 0; y < height; y++) {
    const gy = Math.floor((y * GRID) / height);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const cell = gy * GRID + Math.floor((x * GRID) / width);
      sums[cell]! += 0.299 * rgb[o]! + 0.587 * rgb[o + 1]! + 0.114 * rgb[o + 2]!;
      counts[cell]!++;
    }
  }
  // A screen narrower or shorter than GRID leaves some cells empty: NaN, skipped.
  for (let i = 0; i < sums.length; i++) sums[i] = counts[i] ? sums[i]! / counts[i]! : Number.NaN;
  return sums;
}
