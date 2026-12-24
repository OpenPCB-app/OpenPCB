/** Enough of a PNG reader to check the pictures: 8-bit RGB, not interlaced. */
import { inflateSync } from "node:zlib";

export interface DecodedPng {
  width: number;
  height: number;
  /** Three bytes per pixel, rows from the top. */
  pixels: Uint8Array;
  /** `0xRRGGBB` at the pixel that contains the point. */
  at(x: number, y: number): number;
}

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

export function decodePng(png: Uint8Array): DecodedPng {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((byte, i) => png[i] === byte))
    throw new Error("not a PNG");
  let width = 0;
  let height = 0;
  let ended = false;
  const data: Uint8Array[] = [];
  for (let at = 8; at < png.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const body = png.subarray(at + 8, at + 8 + length);
    if (
      crc32(png.subarray(at + 4, at + 8 + length)) !==
      view.getUint32(at + 8 + length)
    ) {
      throw new Error(`bad checksum in ${type}`);
    }
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (body[8] !== 8 || body[9] !== 2 || body[12] !== 0) {
        throw new Error("only 8-bit RGB without interlacing");
      }
    }
    if (type === "IDAT") data.push(body);
    if (type === "IEND") ended = true;
    at += 12 + length;
  }
  if (!ended) throw new Error("no IEND");
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 3;
  if (raw.length !== (stride + 1) * height)
    throw new Error("wrong data length");
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    for (let i = 0; i < stride; i += 1) {
      const p = y * stride + i;
      const left = i >= 3 ? pixels[p - 3]! : 0;
      const up = y > 0 ? pixels[p - stride]! : 0;
      const upLeft = i >= 3 && y > 0 ? pixels[p - stride - 3]! : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const [dl, du, dc] = [left, up, upLeft].map((v) =>
          Math.abs(estimate - v),
        );
        guess = dl! <= du! && dl! <= dc! ? left : du! <= dc! ? up : upLeft;
      }
      pixels[p] = raw[y * (stride + 1) + 1 + i]! + guess;
    }
  }
  return {
    width,
    height,
    pixels,
    at(x, y) {
      const p = (Math.floor(y) * width + Math.floor(x)) * 3;
      return (pixels[p]! << 16) | (pixels[p + 1]! << 8) | pixels[p + 2]!;
    },
  };
}
