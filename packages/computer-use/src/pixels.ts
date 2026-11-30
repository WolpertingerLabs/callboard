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

/**
 * Decode a PNG to 8-bit RGB, or `undefined` if it is malformed, unsupported or
 * over the limits. With `expected`, a header declaring any other dimensions is
 * refused before anything is inflated: a hostile driver cannot make the caller
 * allocate for a size the frame it is compared with does not have.
 */
export function decodePng(png: Uint8Array, expected?: { width: number; height: number }): DecodedImage | undefined {
  try {
    return decode(Buffer.from(png.buffer, png.byteOffset, png.byteLength), expected);
  } catch {
    return undefined;
  }
}

function decode(buf: Buffer, dims?: { width: number; height: number }): DecodedImage | undefined {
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
        if (dims && (width !== dims.width || height !== dims.height)) return undefined;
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
  // Unfiltered in place, one tight loop per filter type: this runs on every
  // pixel of every capture a screen check compares, inside its time window.
  // Rows are kept with their filter byte; `Uint8Array` stores wrap mod 256.
  const line = stride + 1;
  for (let y = 0; y < height; y++) {
    const start = y * line + 1;
    const filter = raw[start - 1]!;
    const end = start + stride;
    switch (filter) {
      case 0:
        break;
      case 1:
        for (let i = start + bpp; i < end; i++) raw[i] = raw[i]! + raw[i - bpp]!;
        break;
      case 2:
        if (y > 0) for (let i = start; i < end; i++) raw[i] = raw[i]! + raw[i - line]!;
        break;
      case 3:
        if (y > 0) {
          for (let i = start; i < start + bpp; i++) raw[i] = raw[i]! + (raw[i - line]! >> 1);
          for (let i = start + bpp; i < end; i++) raw[i] = raw[i]! + ((raw[i - bpp]! + raw[i - line]!) >> 1);
        } else for (let i = start + bpp; i < end; i++) raw[i] = raw[i]! + (raw[i - bpp]! >> 1);
        break;
      case 4:
        if (y > 0) {
          for (let i = start; i < start + bpp; i++) raw[i] = raw[i]! + raw[i - line]!;
          for (let i = start + bpp; i < end; i++) {
            const a = raw[i - bpp]!,
              b = raw[i - line]!,
              c = raw[i - line - bpp]!;
            const pa = b > c ? b - c : c - b,
              pb = a > c ? a - c : c - a,
              pc = a + b - 2 * c > 0 ? a + b - 2 * c : 2 * c - a - b;
            raw[i] = raw[i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          }
        } else for (let i = start + bpp; i < end; i++) raw[i] = raw[i]! + raw[i - bpp]!;
        break;
      default:
        return undefined;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  if (depth === 8 && (colour === 2 || colour === 6)) {
    // The common case (every browser screenshot): straight copies.
    for (let y = 0, o = 0; y < height; y++) {
      let i = y * line + 1;
      for (let x = 0; x < width; x++, i += channels, o += 3) {
        rgb[o] = raw[i]!;
        rgb[o + 1] = raw[i + 1]!;
        rgb[o + 2] = raw[i + 2]!;
      }
    }
    return { width, height, rgb };
  }
  const sample = (row: number, index: number): number => {
    // The index-th sample of a row, scaled to 8 bits (16-bit takes the high byte).
    if (depth === 8) return raw[row + index]!;
    if (depth === 16) return raw[row + index * 2]!;
    const bit = index * depth;
    const v = (raw[row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
    return colour === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
  };
  for (let y = 0; y < height; y++) {
    const row = y * line + 1;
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
/** The screen fails when more than this share of the (unmasked) grid cells differ. */
export const GRID_MAX_CHANGED = 0.03;
/** A cell is moving when its mean luminance moves by more than this between two captures moments apart. */
export const MOTION_LUMA_TOLERANCE = 2;
/** Past this share of cells moving, too little of the screen is left to compare: refused. */
export const MOTION_MAX_MASKED = 0.5;

/** Mean luminance per grid cell; NaN for a cell no pixel falls in (a screen smaller than the grid). */
export type LumaGrid = Float64Array;
/** One byte per grid cell: 1 where the screen was seen moving. */
export type MotionMask = Uint8Array;

export function lumaGrid(image: DecodedImage): LumaGrid {
  const { width, height, rgb } = image;
  const sums = new Float64Array(GRID * GRID),
    counts = new Float64Array(GRID * GRID);
  const column = new Uint16Array(width);
  for (let x = 0; x < width; x++) column[x] = Math.floor((x * GRID) / width);
  // Integer luma (×1000), summed per row segment before touching the cell arrays.
  const row = new Float64Array(GRID);
  const rowCount = new Uint32Array(GRID);
  for (let y = 0, o = 0; y < height; y++) {
    row.fill(0);
    rowCount.fill(0);
    for (let x = 0; x < width; x++, o += 3) {
      const c = column[x]!;
      row[c]! += 299 * rgb[o]! + 587 * rgb[o + 1]! + 114 * rgb[o + 2]!;
      rowCount[c]!++;
    }
    const base = Math.floor((y * GRID) / height) * GRID;
    for (let c = 0; c < GRID; c++) {
      sums[base + c]! += row[c]!;
      counts[base + c]! += rowCount[c]!;
    }
  }
  for (let i = 0; i < sums.length; i++) sums[i] = counts[i] ? sums[i]! / 1000 / counts[i]! : Number.NaN;
  return sums;
}

/**
 * The cells that changed between two captures taken moments apart — a video,
 * an animation, a carousel — widened by one cell each way, since what moves
 * does not stay inside the cells it happened to be in.
 */
export function motionMask(a: LumaGrid, b: LumaGrid): MotionMask {
  const moving = new Uint8Array(GRID * GRID);
  for (let i = 0; i < moving.length; i++) if (Math.abs(a[i]! - b[i]!) > MOTION_LUMA_TOLERANCE) moving[i] = 1;
  const mask = new Uint8Array(GRID * GRID);
  for (let y = 0; y < GRID; y++)
    for (let x = 0; x < GRID; x++) {
      if (!moving[y * GRID + x]) continue;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const yy = y + dy,
            xx = x + dx;
          if (yy >= 0 && yy < GRID && xx >= 0 && xx < GRID) mask[yy * GRID + xx] = 1;
        }
    }
  return mask;
}

export function unionMask(a: MotionMask | undefined, b: MotionMask | undefined): MotionMask {
  const out = new Uint8Array(GRID * GRID);
  for (let i = 0; i < out.length; i++) out[i] = (a?.[i] ?? 0) | (b?.[i] ?? 0);
  return out;
}

export interface ScreenVerdict {
  match: boolean;
  /** Why not: a size change, a changed region at an input point, a changed screen, or too much of it moving to tell. */
  reason?: "size" | "region" | "grid" | "motion";
}

/**
 * Is `after` still the screen `before` was?
 *
 * - **Input points:** the box around each must match almost exactly. If the
 *   box overlaps cells seen moving, its pixels cannot tell a swap from a
 *   video frame, so it is left to the identity of what is under the point —
 *   and when the caller has no such identity (`identity: false`), refused.
 * - **The screen:** every cell not seen moving is compared, within a small
 *   tolerance; more than half the screen moving leaves too little to compare,
 *   and is refused.
 */
export function compareScreens(
  before: DecodedImage,
  after: DecodedImage,
  points: readonly { x: number; y: number }[],
  options: {
    /** Cells moving now (between a check's two captures). */
    mask?: MotionMask;
    /** Cells that were moving when the action was pinned; left out of the whole-screen comparison too. */
    pinMask?: MotionMask;
    /** The pin's last capture: a box moving then but still now is compared with it instead. */
    pinFinal?: DecodedImage;
    identity?: boolean;
    beforeGrid?: LumaGrid;
    afterGrid?: LumaGrid;
  } = {},
): ScreenVerdict {
  if (before.width !== after.width || before.height !== after.height) return { match: false, reason: "size" };
  const { width, height } = before;
  const mask = options.mask;
  const pinMask = options.pinMask;
  const cellOf = (x: number, y: number) => Math.floor((y * GRID) / height) * GRID + Math.floor((x * GRID) / width);
  for (const { x, y } of points) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) return { match: false, reason: "region" };
    const x0 = Math.max(0, x - REGION_RADIUS),
      x1 = Math.min(width, x + REGION_RADIUS),
      y0 = Math.max(0, y - REGION_RADIUS),
      y1 = Math.min(height, y + REGION_RADIUS);
    const overlaps = (m: MotionMask | undefined) => {
      if (!m) return false;
      for (let yy = y0; yy < y1; yy += 4)
        for (let xx = x0; xx < x1; xx += 4) if (m[cellOf(xx, yy)] || m[cellOf(Math.min(x1 - 1, xx + 3), Math.min(y1 - 1, yy + 3))]) return true;
      return false;
    };
    if (overlaps(mask)) {
      if (options.identity) continue;
      return { match: false, reason: "motion" };
    }
    // Moving when pinned but still now: compare with what the pin last saw,
    // not skip it — a change to the target after the motion stopped is seen.
    let reference = before;
    if (overlaps(pinMask)) {
      if (!options.pinFinal || options.pinFinal.width !== width || options.pinFinal.height !== height) return { match: false, reason: "motion" };
      reference = options.pinFinal;
    }
    let changed = 0;
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const o = (yy * width + xx) * 3;
        if (
          Math.abs(reference.rgb[o]! - after.rgb[o]!) > REGION_CHANNEL_TOLERANCE ||
          Math.abs(reference.rgb[o + 1]! - after.rgb[o + 1]!) > REGION_CHANNEL_TOLERANCE ||
          Math.abs(reference.rgb[o + 2]! - after.rgb[o + 2]!) > REGION_CHANNEL_TOLERANCE
        )
          changed++;
      }
    }
    if (changed > (x1 - x0) * (y1 - y0) * REGION_MAX_CHANGED) return { match: false, reason: "region" };
  }
  const a = options.beforeGrid ?? lumaGrid(before),
    b = options.afterGrid ?? lumaGrid(after);
  let cells = 0,
    masked = 0,
    changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (Number.isNaN(a[i]!)) continue;
    if (mask?.[i] || pinMask?.[i]) {
      masked++;
      continue;
    }
    cells++;
    if (Math.abs(a[i]! - b[i]!) > GRID_LUMA_TOLERANCE) changed++;
  }
  if (masked > (cells + masked) * MOTION_MAX_MASKED) return { match: false, reason: "motion" };
  return changed <= cells * GRID_MAX_CHANGED ? { match: true } : { match: false, reason: "grid" };
}

/** {@link compareScreens} with nothing seen moving and no identity: every point's box and the whole screen must match. */
export function sameScreen(before: DecodedImage, after: DecodedImage, points: readonly { x: number; y: number }[]): boolean {
  return compareScreens(before, after, points).match;
}
