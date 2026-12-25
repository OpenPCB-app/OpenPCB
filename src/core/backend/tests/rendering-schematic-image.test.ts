import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  renderSchematicImage,
  RenderImageError,
  type SchematicImageOptions,
} from "../../../shared/rendering/image";
import type { DesignerSchematicProjection } from "../../../sdks/designer";
import { ercProjection } from "./helpers/erc-fixtures";
import { decodePng } from "./helpers/png-decode";
import { sampleSchematic, schematicResistor } from "./helpers/render-fixtures";

const PAPER = 0xfcfbf6;
const BODY_FILL = 0xfff0b3;
const WIRE = 0x0a8a3a;

const sampleDir = process.env.OPENPCB_RENDER_SAMPLES;

function draw(
  name: string,
  schematic: DesignerSchematicProjection,
  options: SchematicImageOptions = {},
) {
  const image = renderSchematicImage(schematic, options);
  if (sampleDir) {
    mkdirSync(sampleDir, { recursive: true });
    writeFileSync(join(sampleDir, `schematic-${name}.png`), image.png);
  }
  const png = decodePng(image.png);
  const { frame } = image;
  const pixel = (x: number, y: number): [number, number] => [
    (x - frame.minXMm) / frame.mmPerPx,
    (frame.maxYMm - y) / frame.mmPerPx,
  ];
  return {
    ...image,
    colorAt: (x: number, y: number) => png.at(...pixel(x, y)),
    /** Pixels of one colour in a box of sheet mm. */
    count: (color: number, box: [number, number, number, number]) => {
      const [x0, y0] = pixel(box[0], box[3]);
      const [x1, y1] = pixel(box[2], box[1]);
      let n = 0;
      for (let y = Math.floor(y0); y <= y1; y += 1) {
        for (let x = Math.floor(x0); x <= x1; x += 1) {
          if (png.at(x, y) === color) n += 1;
        }
      }
      return n;
    },
  };
}

describe("schematic picture", () => {
  test("symbol bodies, wires and paper are where the model has them", () => {
    const image = draw("sample", sampleSchematic(), { grid: false });
    expect(image.colorAt(0, 0)).toBe(BODY_FILL);
    expect(image.colorAt(-19, 15.24)).toBe(WIRE);
    expect(image.colorAt(37, 15.24 - 6.096)).toBe(WIRE);
    expect(image.colorAt(0, -26)).toBe(PAPER);
    expect(image.omitted).toEqual([]);
    expect(image.legend.map((entry) => entry.label)).toEqual([
      "symbol",
      "wire, dot = junction",
      "net label",
      "ground",
      "power rail",
      "no connect (cross)",
      "not connected (ring)",
    ]);
  });

  test("reference, value and pin texts are written", () => {
    const areaMm = { minXMm: -45, maxXMm: 0, minYMm: -5, maxYMm: 26 };
    const image = draw("zoom", sampleSchematic(), { areaMm, grid: false });
    const ink = 0x111111;
    // R1 above its body, its value under that.
    expect(image.count(ink, [-30, 18, -26, 20])).toBeGreaterThan(20);
    expect(image.count(ink, [-30, 16.4, -26, 18])).toBeGreaterThan(20);
    expect(image.count(0x006b70, [-10, 14, -6, 16])).toBeGreaterThan(20);
    expect(image.count(0xa3271f, [-14, 15.3, -11, 17.5])).toBeGreaterThan(5);
    expect(image.omitted.join(" ")).toMatch(/parts outside the drawn area/);
  });

  test("a turned and mirrored part has its pins where the projection says", () => {
    const at = { x: 10, y: 20 };
    const part = schematicResistor("R1", "", at, {
      rotationDeg: 90,
      mirrored: true,
    });
    const image = draw("turned", ercProjection({ parts: [part] }), {
      grid: false,
    });
    // The body is upright now: long in Y, narrow in X.
    const body = 0x8c1d18;
    expect(image.count(body, [8.8, 21.9, 9.2, 22.1])).toBeGreaterThan(0);
    expect(image.count(body, [12.2, 19.8, 12.8, 20.2])).toBe(0);
    for (const pin of part.pins) {
      const { x, y } = pin.worldPositionNm;
      const inward = y / 1e6 > at.y ? -1 : 1;
      expect(
        image.count(body, [
          x / 1e6 - 0.1,
          y / 1e6 + inward - 0.1,
          x / 1e6 + 0.1,
          y / 1e6 + inward + 0.1,
        ]),
      ).toBeGreaterThan(0);
    }
  });

  test("a highlighted net keeps its colour and the rest is dimmed", () => {
    const image = draw("highlight-net", sampleSchematic(), {
      grid: false,
      highlight: { nets: ["IN_0"] },
    });
    expect(image.colorAt(-19, 15.24)).toBe(WIRE);
    expect(image.colorAt(-19, 15.24 - 6.096)).not.toBe(WIRE);
    expect(image.colorAt(-19, 15.24 - 6.096)).not.toBe(PAPER);
    expect(image.colorAt(0, 0)).not.toBe(BODY_FILL);
    const part = draw("highlight-part", sampleSchematic(), {
      grid: false,
      highlight: { references: ["U1"] },
    });
    expect(part.colorAt(0, 0)).toBe(BODY_FILL);
  });

  test("markers are drawn at the given positions", () => {
    const image = draw("markers", sampleSchematic(), {
      markers: [
        { xMm: 10, yMm: -26.92, severity: "error" },
        { xMm: -4.92, yMm: -32, severity: "warning" },
      ],
    });
    expect(image.count(0xff2bd6, [7, -30, 13, -24])).toBeGreaterThan(20);
    expect(image.count(0xffa61a, [-8, -35, -2, -29])).toBeGreaterThan(20);
  });

  test("texts too small for the scale are counted", () => {
    const image = draw("small", sampleSchematic(), { longestEdgePx: 320 });
    expect(image.omitted.join(" ")).toMatch(
      /\d+ texts too small or too crowded/,
    );
  });

  test("a label that the window would cut is written smaller or moved", () => {
    const label = {
      id: "l",
      text: "A_LONG_NET_LABEL_NAME_FOR_THE_CLOCK_OUTPUT_ENABLE",
      positionNm: { x: 120e6, y: -25e6 },
      attached: true,
    };
    const blue = 0x1746c8;
    const schematic = ercProjection({ labels: [label] });
    const fits = draw("label-window", schematic, {
      grid: false,
      areaMm: { minXMm: 110, maxXMm: 135, minYMm: -32, maxYMm: -20 },
    });
    expect(fits.omitted).toEqual([]);
    // It starts beside its anchor and ends inside the window.
    expect(fits.count(blue, [120.6, -26, 121.2, -24])).toBeGreaterThan(20);
    expect(fits.count(blue, [134.98, -26, 135, -24])).toBe(0);
    const moved = draw("label-moved", schematic, {
      grid: false,
      areaMm: { minXMm: 98, maxXMm: 123, minYMm: -32, maxYMm: -20 },
    });
    expect(moved.omitted).toEqual([]);
    expect(moved.count(blue, [98, -26, 123, -24])).toBeGreaterThan(100);
    const small = draw("label-cut", schematic, {
      grid: false,
      longestEdgePx: 320,
      areaMm: { minXMm: 118, maxXMm: 121, minYMm: -26, maxYMm: -24 },
    });
    expect(small.omitted.join(" ")).toContain("1 text cut off by the edge");
  });

  test("a part whose reference is outside the window is still named", () => {
    const image = draw("reference-window", sampleSchematic(), {
      grid: false,
      areaMm: { minXMm: -34, maxXMm: -22, minYMm: 13, maxYMm: 17 },
    });
    expect(image.count(0x111111, [-30, 13, -26, 17])).toBeGreaterThan(50);
    expect(image.omitted.join(" ")).not.toContain("cut off");
    // R2 is below the window, so its name has no place in it.
    expect(image.count(0x111111, [-30, 13, -26, 13.8])).toBe(0);
  });

  test("a close label stays beside its anchor", () => {
    const image = draw(
      "label-close",
      ercProjection({
        labels: [
          {
            id: "l",
            text: "LONG_NET_NAME",
            positionNm: { x: 0, y: 0 },
            attached: true,
          },
        ],
      }),
      {
        grid: false,
        areaMm: { minXMm: -2, maxXMm: 20, minYMm: -5, maxYMm: 5 },
      },
    );
    expect(image.count(0x1746c8, [0.6, -0.5, 1.1, 0.5])).toBeGreaterThan(20);
  });

  test("stacked pins share one text with all their numbers", () => {
    const areaMm = { minXMm: 0, maxXMm: 20, minYMm: 12, maxYMm: 20 };
    const plain = schematicResistor("R1", "", { x: 10, y: 15 });
    const stacked = structuredClone(plain);
    const model = stacked.symbol.preview;
    const first = model.labels.find((label) => label.id === "p1:number")!;
    stacked.symbol.preview = {
      ...model,
      labels: [...model.labels, { ...first, id: "p3:number", text: "3" }],
      pins: [...model.pins, { ...model.pins[0]!, id: "p3", number: "3" }],
    };
    const ink = (part: typeof plain, name: string) =>
      draw(name, ercProjection({ parts: [part] }), {
        grid: false,
        areaMm,
      }).count(0xa3271f, [5, 15.3, 7.5, 17]);
    // "1" alone is one stroke; "1,3" is several times as much ink.
    expect(ink(stacked, "pins-stacked")).toBeGreaterThan(
      2 * ink(plain, "pins-plain"),
    );
  });

  test("one corrupt wire does not take the others with it", () => {
    const schematic = sampleSchematic();
    schematic.wires[1]!.pointsNm[0]!.x = Number.NaN;
    schematic.parts[2]!.positionNm.x = Number.NaN;
    const image = draw("corrupt", schematic, { grid: false });
    expect(image.colorAt(-19, 15.24)).toBe(WIRE);
    expect(image.omitted.join(" ")).toMatch(/1 shape with unusable/);
    expect(image.omitted.join(" ")).toContain("not drawn: R2");
  });

  test("an empty schematic gives an empty sheet", () => {
    const image = draw("empty", ercProjection());
    expect(image.omitted).toEqual([]);
    expect(image.legend).toEqual([]);
    expect(image.colorAt(1, 1)).toBe(PAPER);
  });

  test("bad windows, sizes and names are refused", () => {
    const schematic = sampleSchematic();
    const areaMm = { minXMm: 0, maxXMm: 1e7, minYMm: 0, maxYMm: 10 };
    expect(() => renderSchematicImage(schematic, { areaMm })).toThrow(
      /at most/,
    );
    expect(() =>
      renderSchematicImage(schematic, { longestEdgePx: 9000 }),
    ).toThrow(RenderImageError);
    expect(() =>
      renderSchematicImage(schematic, { highlight: { nets: ["NOPE"] } }),
    ).toThrow(/no net "NOPE"/);
    schematic.parts[0]!.positionNm.x = 1e13;
    expect(() => renderSchematicImage(schematic)).toThrow(/pass areaMm/);
  });
});
