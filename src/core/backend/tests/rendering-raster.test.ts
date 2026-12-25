import { describe, expect, test } from "bun:test";

import {
  drawRasterText,
  encodePng,
  RasterCanvas,
  rasterTextWidth,
} from "../../../shared/rendering/raster";
import { lcg } from "./helpers/drc-synthetic";
import { decodePng } from "./helpers/png-decode";

const WHITE = 0xffffff;

/** White on black, so a channel sum is covered area in pixels. */
function paintedArea(canvas: RasterCanvas): number {
  let sum = 0;
  for (let i = 0; i < canvas.pixels.length; i += 3) sum += canvas.pixels[i]!;
  return sum / 255;
}

function polygon(canvas: RasterCanvas, points: Array<[number, number]>): void {
  points.forEach(([x, y], i) =>
    i ? canvas.lineTo(x, y) : canvas.moveTo(x, y),
  );
  canvas.closePath();
}

describe("raster canvas coverage", () => {
  test("a rectangle on fractions of a pixel covers exactly those fractions", () => {
    const canvas = new RasterCanvas(8, 8, 0);
    canvas.rect(1.25, 2.5, 4.75, 5);
    canvas.fill(WHITE);
    const at = (x: number, y: number) => canvas.pixels[(y * 8 + x) * 3]!;
    expect(at(2, 3)).toBe(255);
    expect(Math.abs(at(1, 3) - 255 * 0.75)).toBeLessThanOrEqual(1);
    expect(Math.abs(at(2, 2) - 255 * 0.5)).toBeLessThanOrEqual(1);
    expect(Math.abs(at(1, 2) - 255 * 0.375)).toBeLessThanOrEqual(1);
    expect(at(5, 3)).toBe(0);
  });

  test("polygons cover their shoelace area, whichever way they wind", () => {
    const random = lcg(7);
    for (let round = 0; round < 50; round += 1) {
      const p = Array.from({ length: 3 }, (): [number, number] => [
        2 + random() * 96,
        2 + random() * 96,
      ]);
      const twice =
        (p[1]![0] - p[0]![0]) * (p[2]![1] - p[0]![1]) -
        (p[2]![0] - p[0]![0]) * (p[1]![1] - p[0]![1]);
      const canvas = new RasterCanvas(100, 100, 0);
      polygon(canvas, p);
      canvas.fill(WHITE);
      // Each of the few hundred edge pixels rounds to 1/255.
      expect(Math.abs(paintedArea(canvas) - Math.abs(twice) / 2)).toBeLessThan(
        1.5,
      );
    }
  });

  test("circle and round-capped stroke cover their analytic areas", () => {
    const disc = new RasterCanvas(100, 100, 0);
    disc.circle(50.3, 49.6, 30);
    disc.fill(WHITE);
    // Chords stay within a twentieth of a pixel of the circle.
    const missing = Math.PI * 900 - paintedArea(disc);
    expect(Math.abs(missing)).toBeLessThan(0.05 * 2 * Math.PI * 30);

    const line = new RasterCanvas(120, 120, 0);
    line.stroke([20, 20, 80, 100], 10);
    line.fill(WHITE);
    const exact = 100 * 10 + Math.PI * 25;
    expect(Math.abs(paintedArea(line) - exact)).toBeLessThan(2);
  });

  test("united shapes cover their union, however they wind", () => {
    const square = (x: number, back: boolean): Array<[number, number]> => {
      const ring: Array<[number, number]> = [
        [x, 10],
        [x + 40, 10],
        [x + 40, 50],
        [x, 50],
      ];
      return back ? ring.reverse() : ring;
    };
    for (const back of [false, true]) {
      const canvas = new RasterCanvas(100, 100, 0);
      polygon(canvas, square(10, false));
      canvas.unite();
      polygon(canvas, square(30, back));
      canvas.unite();
      canvas.fillUnion(WHITE, 0.5);
      // 60 x 40 at half opacity, the shared 20 x 40 painted once.
      expect(Math.abs(paintedArea(canvas) - 1200)).toBeLessThan(6);
      const before = paintedArea(canvas);
      canvas.fillUnion(WHITE);
      expect(paintedArea(canvas)).toBe(before);
    }
  });

  test("a bent stroke counts its overlap once, also when it turns back", () => {
    const canvas = new RasterCanvas(100, 100, 0);
    canvas.stroke([20, 50, 80, 50, 20, 50], 10);
    canvas.fill(WHITE);
    expect(Math.abs(paintedArea(canvas) - (600 + Math.PI * 25))).toBeLessThan(
      2,
    );
  });

  test("even-odd leaves holes empty, non-zero fills equal windings", () => {
    for (const [rule, middle] of [
      ["evenodd", 0],
      ["nonzero", 255],
    ] as const) {
      const canvas = new RasterCanvas(20, 20, 0);
      canvas.rect(2, 2, 18, 18);
      canvas.rect(6, 6, 14, 14);
      canvas.fill(WHITE, 1, rule);
      expect(canvas.pixels[(10 * 20 + 10) * 3]).toBe(middle);
      expect(canvas.pixels[(4 * 20 + 4) * 3]).toBe(255);
    }
  });

  test("alpha mixes once per fill, however often the path overlaps", () => {
    const canvas = new RasterCanvas(10, 10, 0x000000);
    canvas.rect(0, 0, 10, 10);
    canvas.rect(0, 0, 10, 10);
    canvas.fill(0xff8000, 0.5);
    expect([...canvas.pixels.subarray(0, 3)]).toEqual([128, 64, 0]);
  });

  test("shapes past the edges and outside the clip leave no trace", () => {
    const canvas = new RasterCanvas(20, 20, 0);
    canvas.rect(-500, -500, 500, 500);
    canvas.fill(WHITE);
    expect(paintedArea(canvas)).toBe(400);

    const clipped = new RasterCanvas(20, 20, 0);
    clipped.setClip(5, 5, 15, 12);
    clipped.circle(10, 10, 50);
    clipped.fill(WHITE);
    expect(paintedArea(clipped)).toBe(70);
    clipped.clearClip();
    clipped.rect(30, 30, 40, 40);
    clipped.fill(WHITE);
    expect(paintedArea(clipped)).toBe(70);
  });

  test("a path with a coordinate that is no number paints nothing", () => {
    const canvas = new RasterCanvas(20, 20, 0);
    polygon(canvas, [
      [1, 1],
      [Number.NaN, 5],
      [10, 10],
    ]);
    canvas.fill(WHITE);
    expect(paintedArea(canvas)).toBe(0);
    canvas.rect(1, 1, 3, 3);
    canvas.fill(WHITE);
    expect(paintedArea(canvas)).toBe(4);
  });
});

describe("raster text", () => {
  test("umlauts and sharp s keep their glyphs and missing letters remain identifiable", () => {
    const ink = (text: string) => {
      const canvas = new RasterCanvas(210, 40, 0);
      drawRasterText(canvas, text, 105, 20, { sizePx: 20, color: WHITE });
      return canvas.pixels;
    };
    expect(ink("ö")).not.toEqual(ink("o"));
    expect(ink("ö")).toEqual(ink("o\u0308"));
    expect(ink("ß")).not.toEqual(ink("ö"));
    expect(rasterTextWidth("ßö", 20)).toBe(rasterTextWidth("ab", 20));
    expect(ink("电")).toEqual(ink("U+7535"));
    expect(ink("电")).not.toEqual(ink("源"));
  });

  test("ink stays inside the box the width function promises", () => {
    for (const vertical of [false, true]) {
      const canvas = new RasterCanvas(200, 200, 0);
      drawRasterText(canvas, "R12-AB", 100, 100, {
        sizePx: 20,
        color: WHITE,
        vertical,
      });
      const halfAlong = rasterTextWidth("R12-AB", 20) / 2 + 2;
      const halfAcross = 12;
      let ink = 0;
      for (let y = 0; y < 200; y += 1) {
        for (let x = 0; x < 200; x += 1) {
          if (canvas.pixels[(y * 200 + x) * 3] === 0) continue;
          ink += 1;
          const [along, across] = vertical ? [y, x] : [x, y];
          expect(Math.abs(along + 0.5 - 100)).toBeLessThan(halfAlong);
          expect(Math.abs(across + 0.5 - 100)).toBeLessThan(halfAcross);
        }
      }
      expect(ink).toBeGreaterThan(200);
    }
  });

  test("active-low markup becomes a bar, not characters", () => {
    expect(rasterTextWidth("~{RESET}", 10)).toBe(rasterTextWidth("RESET", 10));
    const plain = new RasterCanvas(100, 40, 0);
    const barred = new RasterCanvas(100, 40, 0);
    drawRasterText(plain, "RESET", 50, 20, { sizePx: 10, color: WHITE });
    drawRasterText(barred, "~{RESET}", 50, 20, { sizePx: 10, color: WHITE });
    const bar = 13 * 100 * 3;
    expect(plain.pixels.subarray(0, bar).some((v) => v > 0)).toBe(false);
    expect(barred.pixels.subarray(0, bar).some((v) => v > 0)).toBe(true);
  });
});

describe("PNG encoder", () => {
  test("decodes to the same pixels", () => {
    const random = lcg(3);
    for (const [width, height] of [
      [1, 1],
      [7, 5],
      [64, 33],
    ] as const) {
      const pixels = Uint8Array.from({ length: width * height * 3 }, () =>
        Math.floor(random() * 256),
      );
      const decoded = decodePng(encodePng(width, height, pixels));
      expect([decoded.width, decoded.height]).toEqual([width, height]);
      expect(Buffer.from(decoded.pixels).equals(Buffer.from(pixels))).toBe(
        true,
      );
    }
  });
});
