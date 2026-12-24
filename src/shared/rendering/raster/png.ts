/** PNG writer for 8-bit RGB pictures, on `node:zlib` (backend only). */
import { deflateSync } from "node:zlib";

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const COLOR_TYPE_RGB = 2;
const FILTER_UP = 2;
/** The highest level takes about ten times as long for a tenth of the size. */
const DEFLATE_LEVEL = 4;

const CRC_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** `pixels`: RGB, 3 bytes a pixel, rows top to bottom. */
export function encodePng(
  width: number,
  height: number,
  pixels: Uint8Array,
): Uint8Array {
  const rowBytes = width * 3;
  if (pixels.length !== rowBytes * height) {
    throw new RangeError(
      `Expected ${rowBytes * height} bytes for ${width} x ${height} RGB pixels, got ${pixels.length}`,
    );
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = COLOR_TYPE_RGB;

  const filtered = new Uint8Array((rowBytes + 1) * height);
  let out = 0;
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    filtered[out] = FILTER_UP;
    out += 1;
    for (let i = 0; i < rowBytes; i += 1, src += 1, out += 1) {
      filtered[out] =
        y === 0 ? pixels[src]! : pixels[src]! - pixels[src - rowBytes]!;
    }
  }
  const parts = [
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(filtered, { level: DEFLATE_LEVEL })),
    chunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}
