/**
 * Minimal grayscale PNG codec (Phase 2 Stage A).
 *
 * The Result PDF extractor needs to rotate, crop, and re-encode page
 * images in pure Node — no image library is available on Render Free and
 * no new dependency may be added while Phase 1 is pending. This module
 * implements exactly what the extractor needs:
 *   - decode 8-bit grayscale (color type 0), grayscale+alpha (4),
 *     8-bit RGB (color type 2), or 8-bit RGBA (color type 6),
 *     non-interlaced PNGs (what `pdftoppm -gray -png` / `-png` emit,
 *     and what `@napi-rs/canvas` emits for rendered PDF pages —
 *     RGBA, alpha ignored)
 *   - rotate by quarter turns, crop rectangles
 *   - encode 8-bit grayscale PNGs (filter 0 rows)
 *
 * Pixel data is a row-major Buffer of grayscale bytes (0 = black).
 * Anything else (other bit depths, color types, Adam7 interlace) throws
 * a clear error instead of silently mis-decoding.
 */
import { inflateSync, deflateSync } from "node:zlib";

export interface GrayImage {
  width: number;
  height: number;
  /** Row-major grayscale bytes, length width*height. */
  data: Buffer;
}

const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  const crc = crc32(Buffer.concat([Buffer.from(type, "ascii"), data]));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(png: Buffer): GrayImage {
  if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error("not a PNG file");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (width === 0 || height === 0) throw new Error("PNG has no IHDR");
  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth} (only 8-bit)`);
  if (colorType !== 0 && colorType !== 2 && colorType !== 4 && colorType !== 6) {
    throw new Error(
      `unsupported PNG color type ${colorType} (only grayscale 0 / RGB 2 / gray+alpha 4 / RGBA 6)`,
    );
  }
  if (interlace !== 0) throw new Error("interlaced PNGs are not supported");
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  const data = Buffer.alloc(width * height);
  let pos = 0;
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const row = Buffer.from(raw.subarray(pos, pos + stride));
    pos += stride;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? row[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`unsupported PNG filter ${filter}`);
      row[x] = v;
    }
    for (let x = 0; x < width; x += 1) {
      if (channels === 1) {
        data[y * width + x] = row[x];
      } else if (channels === 2) {
        // Grayscale + alpha: alpha is ignored (pages are opaque).
        data[y * width + x] = row[x * 2];
      } else if (channels === 3) {
        const r = row[x * 3];
        const g = row[x * 3 + 1];
        const b = row[x * 3 + 2];
        data[y * width + x] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      } else {
        // RGBA: alpha is ignored (pages are opaque).
        const r = row[x * 4];
        const g = row[x * 4 + 1];
        const b = row[x * 4 + 2];
        data[y * width + x] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      }
    }
    prev = row;
  }
  return { width, height, data };
}

export function encodePngGray(image: GrayImage): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(image.width, 0);
  ihdr.writeUInt32BE(image.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type grayscale
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const rows: Buffer[] = [];
  for (let y = 0; y < image.height; y += 1) {
    const row = Buffer.alloc(1 + image.width);
    row[0] = 0;
    // `.set`/`.subarray` work on both Buffer and Uint8Array (`.copy`
    // is Buffer-only, and decodePng returns a plain Uint8Array).
    row.set(image.data.subarray(y * image.width, (y + 1) * image.width), 1);
    rows.push(row);
  }
  const idat = deflateSync(Buffer.concat(rows), { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Rotate counter-clockwise by `turns` quarter turns (PIL rotate() convention). */
export function rotateCcw(image: GrayImage, turns: number): GrayImage {
  const t = ((turns % 4) + 4) % 4;
  if (t === 0) return image;
  const { width: w, height: h, data } = image;
  if (t === 2) {
    const out = Buffer.alloc(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) out[(h - 1 - y) * w + (w - 1 - x)] = data[y * w + x];
    }
    return { width: w, height: h, data: out };
  }
  // 90° CCW (t=1) or 270° CCW (t=3): dimensions swap.
  const out = Buffer.alloc(w * h);
  const nw = h;
  const nh = w;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const v = data[y * w + x];
      if (t === 1) out[(nh - 1 - x) * nw + y] = v; // CCW
      else out[x * nw + (nw - 1 - y)] = v; // CW (270 CCW)
    }
  }
  return { width: nw, height: nh, data: out };
}

export function crop(image: GrayImage, x0: number, y0: number, x1: number, y1: number): GrayImage {
  const cx0 = Math.max(0, Math.floor(x0));
  const cy0 = Math.max(0, Math.floor(y0));
  const cx1 = Math.min(image.width, Math.ceil(x1));
  const cy1 = Math.min(image.height, Math.ceil(y1));
  const w = Math.max(1, cx1 - cx0);
  const h = Math.max(1, cy1 - cy0);
  const out = Buffer.alloc(w * h);
  for (let y = 0; y < h; y += 1) {
    const src = (cy0 + y) * image.width + cx0;
    out.set(image.data.subarray(src, src + w), y * w);
  }
  return { width: w, height: h, data: out };
}

/** Count pixels darker than `threshold` inside a rectangle (ink detection). */
export function darkPixelCount(
  image: GrayImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  threshold = 128,
): number {
  let n = 0;
  const cx0 = Math.max(0, Math.floor(x0));
  const cy0 = Math.max(0, Math.floor(y0));
  const cx1 = Math.min(image.width, Math.ceil(x1));
  const cy1 = Math.min(image.height, Math.ceil(y1));
  for (let y = cy0; y < cy1; y += 1) {
    const base = y * image.width;
    for (let x = cx0; x < cx1; x += 1) {
      if (image.data[base + x] < threshold) n += 1;
    }
  }
  return n;
}
