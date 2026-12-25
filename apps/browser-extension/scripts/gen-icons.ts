import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

/**
 * Generates crisp PNG icons (16, 32, 48, 128, 256px) for the browser extensions with zero native
 * image-library dependencies: dark ADI `#161616` rounded square with the ADI orange `#E8532A`
 * crop/capture frame mark.
 */

const SIZES = [16, 32, 48, 128, 256] as const;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)), false);
  return chunk;
}

function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw, { level: 9 });
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = [
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ];

  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function signedDistRoundedBox(px: number, py: number, bx: number, by: number, r: number): number {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function blendPixel(
  buf: Uint8Array,
  idx: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  if (a <= 0) return;
  const srcA = Math.min(1, a);
  const dstA = buf[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
  buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
  buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function renderIcon(size: number): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const half = size / 2;
  const pad = size * 0.06;
  const boxHalf = half - pad;
  const radius = size * 0.22;

  // Inner capture reticle geometry (normalized 0..1 coordinates).
  const frameMin = 0.24;
  const frameMax = 0.76;
  const cornerLen = 0.16;
  const stroke = Math.max(1.2, size * 0.085);
  const dotR = Math.max(1.4, size * 0.095);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const cx = x + 0.5 - half;
      const cy = y + 0.5 - half;
      const bgDist = signedDistRoundedBox(cx, cy, boxHalf, boxHalf, radius);
      const bgAlpha = Math.max(0, Math.min(1, 0.5 - bgDist));
      if (bgAlpha <= 0) continue;

      // ADI dark tile (#161616) with subtle hairline border.
      blendPixel(rgba, idx, 0x16, 0x16, 0x16, bgAlpha);
      const borderAlpha = Math.max(0, Math.min(1, 1.2 - Math.abs(bgDist + 0.6))) * 0.16 * bgAlpha;
      blendPixel(rgba, idx, 0xff, 0xff, 0xff, borderAlpha);

      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      const px = x + 0.5;
      const py = y + 0.5;

      // Four crisp ink corner brackets (#ECEAE6).
      const corners: Array<[number, number, number, number]> = [
        [frameMin * size, frameMin * size, 1, 1],
        [frameMax * size, frameMin * size, -1, 1],
        [frameMin * size, frameMax * size, 1, -1],
        [frameMax * size, frameMax * size, -1, -1],
      ];
      let bracketAlpha = 0;
      const arm = cornerLen * size;
      const hs = stroke / 2;
      for (const [ox, oy, dx, dy] of corners) {
        const lx = (px - ox) * dx;
        const ly = (py - oy) * dy;
        const onH = lx >= -hs && lx <= arm && Math.abs(ly) <= hs;
        const onV = ly >= -hs && ly <= arm && Math.abs(lx) <= hs;
        if (onH || onV) {
          bracketAlpha = 1;
          break;
        }
      }
      if (bracketAlpha > 0) {
        blendPixel(rgba, idx, 0xec, 0xea, 0xe6, bracketAlpha);
      }

      // Single ADI accent dot (#E8532A) centered in the reticle.
      const centerDist = Math.hypot((nx - 0.5) * size, (ny - 0.5) * size) - dotR;
      const dotAlpha = Math.max(0, Math.min(1, 0.5 - centerDist));
      if (dotAlpha > 0) {
        blendPixel(rgba, idx, 0xe8, 0x53, 0x2a, dotAlpha);
      }
    }
  }

  return encodePng(size, size, rgba);
}

export function generateIcons(outDir: string): void {
  mkdirSync(outDir, { recursive: true });
  for (const size of SIZES) {
    writeFileSync(join(outDir, `icon-${size}.png`), renderIcon(size));
  }
}

if (import.meta.main) {
  const dir = process.argv[2] || join(import.meta.dir, "..", "dist", "icons");
  generateIcons(dir);
  console.log(`Generated icons in ${dir}`);
}
