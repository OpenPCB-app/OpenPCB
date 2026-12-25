import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_LONGEST_EDGE_PX,
  MAX_LONGEST_EDGE_PX,
  renderBoardImage,
  RenderImageError,
  type BoardImageOptions,
  type ImageFrame,
} from "../../../shared/rendering/image";
import type { DesignerPcbProjection } from "../../../sdks/designer";
import {
  board,
  freeHole,
  placement,
  projection,
  trace,
  via,
} from "./helpers/drc-fixtures";
import {
  boardZoneRow,
  keepoutRow,
  polygonZoneRow,
} from "./helpers/pcb-zone-fixtures";
import { decodePng } from "./helpers/png-decode";
import { denseBoard, planeBoard } from "./helpers/render-fixtures";

const F_CU = 0xe2463d;
const B_CU = 0x4587f5;
const THROUGH_PAD = 0xcfae52;
const SUBSTRATE = 0x18211f;

const sampleDir = process.env.OPENPCB_RENDER_SAMPLES;

function pixelOf(frame: ImageFrame, x: number, y: number): [number, number] {
  return [
    (frame.mirrored ? frame.maxXMm - x : x - frame.minXMm) / frame.mmPerPx,
    (frame.maxYMm - y) / frame.mmPerPx,
  ];
}

/** Draw, write the sample when asked to, and look colours up by board mm. */
function draw(
  name: string,
  board: DesignerPcbProjection,
  options: BoardImageOptions = {},
) {
  const image = renderBoardImage(board, options);
  if (sampleDir) {
    mkdirSync(sampleDir, { recursive: true });
    writeFileSync(join(sampleDir, `board-${name}.png`), image.png);
  }
  const png = decodePng(image.png);
  expect([png.width, png.height]).toEqual([image.widthPx, image.heightPx]);
  return {
    ...image,
    decoded: png,
    colorAt: (x: number, y: number) => png.at(...pixelOf(image.frame, x, y)),
  };
}

function rectOutline(widthMm: number, heightMm: number) {
  return {
    kind: "rect" as const,
    widthMm,
    heightMm,
    centerMm: { x: 0, y: 0 },
  };
}

function box(x0: number, y0: number, x1: number, y1: number) {
  return [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ];
}

const allOmitted = (image: { omitted: string[] }): string =>
  image.omitted.join(" ");

/** Without what is drawn over the copper. */
const bare: BoardImageOptions = {
  grid: false,
  padNumbers: false,
  netNames: false,
  references: false,
  ratsnest: false,
};

describe("board picture geometry", () => {
  for (const [name, options] of [
    ["top", {}],
    ["bottom", { side: "bottom" }],
    ["zoom", { areaMm: { minXMm: -14, maxXMm: 16, minYMm: -11, maxYMm: 10 } }],
  ] as const) {
    test(`known points have the colour of their copper: ${name}`, () => {
      const image = draw(`points-${name}`, planeBoard(), {
        ...bare,
        ...options,
      });
      expect(image.frame.mirrored).toBe(name === "bottom");
      expect(image.colorAt(-4, -2)).toBe(F_CU);
      expect(image.colorAt(4, 0)).toBe(B_CU);
      // The square pad's corner, off its hole.
      expect(image.colorAt(9.46 - 0.75, 6 + 0.75)).toBe(THROUGH_PAD);
      // Drill, and the clearance around the track that cuts the plane.
      expect(image.colorAt(12, 6)).toBe(0x040506);
      expect(image.colorAt(-4 + 0.4, -2)).toBe(SUBSTRATE);
    });
  }

  test("the bottom view is mirrored and says so", () => {
    const top = renderBoardImage(planeBoard());
    const bottom = renderBoardImage(planeBoard(), { side: "bottom" });
    expect(top.caption).toContain("from the top");
    expect(bottom.caption).toContain("mirrored");
    const [topX] = pixelOf(top.frame, 15, 0);
    const [bottomX] = pixelOf(bottom.frame, 15, 0);
    expect(topX).toBeGreaterThan(top.widthPx / 2);
    expect(bottomX).toBeLessThan(bottom.widthPx / 2);
  });

  test("the legend distinguishes two pours on one layer by net", () => {
    const board = planeBoard();
    board.zones.push(polygonZoneRow("power", "F.Cu", "vcc", box(-5, -9, 15, 6), { priority: 1 }));
    const planes = draw("two-planes", board, bare).legend.filter((entry) => entry.label.startsWith("F.Cu zone"));
    expect(planes.map((entry) => entry.label)).toEqual(["F.Cu zone GND", "F.Cu zone +5V"]);
    expect(planes[0]!.color).not.toBe(planes[1]!.color);
  });

  test("a zone is tinted and its holes stay empty", () => {
    const image = draw("zone", planeBoard(), bare);
    const zone = image.colorAt(-15, -8);
    expect(zone).not.toBe(SUBSTRATE);
    expect(zone).not.toBe(F_CU);
    expect(image.legend).toContainEqual({
      label: "F.Cu zone GND",
      color: `#${zone.toString(16).padStart(6, "0")}`,
    });
    // Beside the pad of another net, and inside the cutout.
    expect(image.colorAt(-12, 5 + 1.1)).toBe(SUBSTRATE);
    expect(image.colorAt(14, -7)).not.toBe(zone);
    const without = draw("no-zones", planeBoard(), { ...bare, zones: false });
    expect(without.colorAt(-15, -8)).toBe(SUBSTRATE);
  });

  test("only the requested layers are drawn", () => {
    const image = draw("back-copper", planeBoard(), {
      ...bare,
      layers: ["B.Cu", "Edge.Cuts"],
    });
    expect(image.colorAt(4, 0)).toBe(B_CU);
    expect(image.colorAt(-4, -2)).toBe(SUBSTRATE);
    expect(image.legend.map((entry) => entry.label)).not.toContain("F.Cu");
  });

  test("mask openings and courtyards are outlines around the pads", () => {
    const board = planeBoard();
    const layers = ["F.Cu", "Edge.Cuts"] as const;
    const plain = draw("copper-only", board, { ...bare, layers });
    const lined = draw("mask-courtyard", board, {
      ...bare,
      layers: [...layers, "F.Mask", "F.CrtYd"],
    });
    expect(lined.legend.map((entry) => entry.label)).toEqual(
      expect.arrayContaining(["mask opening", "courtyard"]),
    );
    expect(Buffer.from(lined.png).equals(Buffer.from(plain.png))).toBe(false);
    expect(lined.colorAt(-12, 5)).toBe(plain.colorAt(-12, 5));
  });
});

describe("board picture shapes that overlap", () => {
  test("two zones of one net show the copper of both", () => {
    const image = draw(
      "zones-overlap",
      projection({
        board: board({ outline: rectOutline(40, 20) }),
        netNames: { gnd: "GND" },
        zones: [
          boardZoneRow("F.Cu", "gnd"),
          polygonZoneRow("inner", "F.Cu", "gnd", box(-5, -9, 15, 6), {
            priority: 1,
          }),
        ],
      }),
      bare,
    );
    const single = image.colorAt(-10, 0);
    expect(single).not.toBe(SUBSTRATE);
    expect(image.colorAt(10, 0)).toBe(single);
  });

  test("filled silkscreen is solid up to its edge, whichever way it winds", () => {
    const clockwise = box(12, 3, 16, 7).reverse();
    const shapes = [box(12, -7, 16, -3), clockwise].map((pointsMm, i) => ({
      id: `s${i}`,
      kind: "polygon" as const,
      layer: "F.SilkS" as const,
      fill: "solid" as const,
      strokeWidthMm: 0.4,
      pointsMm,
      lockedAt: null,
    }));
    const part = (id: string, y: number, layer: "F.Cu" | "B.Cu") => {
      const made = placement(id, { positionMm: { x: 0, y }, layer });
      made.mirrored = layer === "B.Cu";
      made.footprint.preview = {
        ...made.footprint.preview!,
        graphics: [
          {
            kind: "rect",
            x: -2,
            y: -2,
            width: 4,
            height: 4,
            fill: "solid",
            strokeWidthMm: 0.4,
            layer: "F.SilkS",
          },
        ],
      };
      return made;
    };
    const model = projection({
      board: board({ outline: rectOutline(40, 20) }),
      placements: [part("A", 5, "F.Cu"), part("B", -5, "B.Cu")],
      overlayShapes: shapes,
    });
    for (const side of ["top", "bottom"] as const) {
      const image = draw(`silk-fill-${side}`, model, {
        ...bare,
        side,
        layers: ["F.SilkS", "B.SilkS"],
      });
      for (const [x, y, color] of [
        [12.1, -5, 0xf2f0e6],
        [12.1, 5, 0xf2f0e6],
        [-1.9, 5, 0xf2f0e6],
        [-1.9, -5, 0xa9e4ea],
      ] as const) {
        expect(image.colorAt(x, y)).toBe(color);
      }
    }
  });

  test("overlapping cutouts and an edge notch show no board material", () => {
    const circle = (id: string, x: number) => ({
      id,
      shape: {
        kind: "circle" as const,
        centerMm: { x, y: 0 },
        widthMm: 8,
        heightMm: 8,
      },
    });
    const image = draw(
      "cutouts",
      projection({
        board: board({
          outline: rectOutline(40, 20),
          cutouts: [circle("a", -5), circle("b", 0), circle("c", 20)],
        }),
      }),
      bare,
    );
    for (const x of [-7, -2.5, 18, 20.3]) {
      expect(image.colorAt(x, 0)).toBe(0x0a0d11);
    }
    expect(image.colorAt(10, 5)).toBe(SUBSTRATE);
  });
});

describe("board picture tells what it cannot show", () => {
  test("a reference cut off by the window is written inside it", () => {
    const image = draw("reference-clipped", planeBoard(), {
      areaMm: { minXMm: -13, maxXMm: -7, minYMm: 3.5, maxYMm: 6 },
    });
    // Between the pads, where the board has no text of its own.
    let white = 0;
    const [x0, y0] = pixelOf(image.frame, -10.4, 5.4);
    const [x1, y1] = pixelOf(image.frame, -9.6, 4.6);
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        if (image.decoded.at(x, y) === 0xffffff) white += 1;
      }
    }
    expect(white).toBeGreaterThan(20);
  });

  test("parts without a footprint get a cross and are named", () => {
    const model = planeBoard();
    const missing = placement("U9", { positionMm: { x: 0, y: 3 } });
    missing.footprint.preview = null;
    model.placements.push(
      missing,
      placement("U8", { positionMm: { x: 2, y: 3 } }),
      placement("U7", { positionMm: { x: Number.NaN, y: 3 } }),
    );
    const image = draw("no-footprint", model);
    expect(image.colorAt(0, 3)).toBe(0xff8a3c);
    expect(image.colorAt(2, 3)).toBe(0xff8a3c);
    expect(allOmitted(image)).toMatch(/U9 \(no footprint\).*U8/);
    expect(allOmitted(image)).toContain("usable position not drawn: U7");
  });

  test("keepouts of the drawn layers are hatched, with their rule", () => {
    const model = projection({
      board: board({ outline: rectOutline(20, 20) }),
      keepouts: [
        keepoutRow("k", ["F.Cu"], box(-5, -5, 5, 5), {
          pads: false,
          copperPour: false,
          footprints: false,
        }),
      ],
    });
    const image = draw("keepout", model, bare);
    expect(image.legend).toContainEqual({
      label: "keepout: no tracks, vias",
      color: "#ff7ac6",
    });
    expect(image.colorAt(-5, 1)).not.toBe(SUBSTRATE);
    const back = draw("keepout-other-layer", model, {
      ...bare,
      layers: ["B.Cu"],
    });
    expect(back.colorAt(-5, 1)).toBe(SUBSTRATE);
  });

  test("a corrupt item is lost alone, and counted", () => {
    const model = projection({
      board: board({ outline: rectOutline(20, 10) }),
      traces: [
        trace("good", null, [
          [-5, 0],
          [5, 0],
        ]),
        trace("bad", null, [
          [-5, 2],
          [5, 2],
          [6, 3],
        ]),
      ],
      vias: [via("good", { center: { x: -8, y: 0 } })],
    });
    for (const x of [Number.NaN, Infinity, 1e18]) {
      model.traces[1]!.pointsNm[1]!.x = x;
      const image = draw("corrupt", model, bare);
      expect(image.colorAt(0, 0)).toBe(F_CU);
      expect(image.colorAt(-8.3, 0)).toBe(0xb9c0c8);
      expect(image.omitted).toEqual([
        "1 shape with unusable coordinates or sizes not drawn.",
      ]);
    }
  });

  test("the whole board includes free holes and silkscreen beside it", () => {
    const model = projection({
      board: board({ outline: rectOutline(10, 10) }),
      freeHoles: [freeHole("h", { x: 12, y: 0 }, 3)],
      overlayTexts: [
        {
          id: "t",
          layer: "F.SilkS",
          positionMm: { x: 0, y: 9 },
          text: "NOTE",
          fontSizeMm: 1.5,
          rotationDeg: 0,
          mirror: false,
          justify: "center",
          lockedAt: null,
        },
      ],
    });
    const { frame } = draw("beside-the-board", model);
    expect(frame.maxXMm).toBeGreaterThan(13.5);
    expect(frame.maxYMm).toBeGreaterThan(9.7);
  });

  test("the legend names surface pads, and vias that miss a layer", () => {
    const labels = draw("points-legend", planeBoard()).legend.map(
      (entry) => entry.label,
    );
    expect(labels).toContain("F.Cu pad");
    const model = projection({
      board: board({ outline: rectOutline(20, 10), layerCount: 4 }),
      vias: [
        via("through", { center: { x: -6, y: 0 } }),
        via("buried", {
          center: { x: 0, y: 0 },
          fromLayer: "In1.Cu",
          toLayer: "In2.Cu",
        }),
      ],
    });
    const image = draw("vias", model, bare);
    expect(image.legend.map((entry) => entry.label)).toEqual(
      expect.arrayContaining(["via", "blind or buried via"]),
    );
    expect(image.colorAt(0.3, 0)).not.toBe(image.colorAt(-5.7, 0));
  });

  test("a legend that does not fit is shortened, or dropped and reported", () => {
    const model = projection({
      board: board({ outline: rectOutline(12, 120), layerCount: 8 }),
      netNames: { a: "GND", b: "A_NET_NAME_THAT_IS_FAR_WIDER_THAN_THE_BOARD" },
      zones: (["F.Cu", "In1.Cu", "In2.Cu", "In3.Cu", "B.Cu"] as const).map(
        (layer, i) => boardZoneRow(layer, i % 2 ? "b" : "a"),
      ),
    });
    const wide = draw("narrow", model);
    expect(wide.omitted).toEqual([]);
    // The right border stays empty: no entry runs into the picture's edge.
    for (let y = 0; y < 180; y += 1) {
      expect(wide.decoded.at(wide.widthPx - 3, y)).toBe(0x0a0d11);
    }
    const small = draw("narrow-small", model, { longestEdgePx: 320 });
    expect(allOmitted(small)).toContain("legend did not fit");
    expect(small.legend).toEqual(wide.legend);
    const boardPx = 120 / small.frame.mmPerPx;
    expect(boardPx).toBeGreaterThan(200);
  });
});

describe("board picture zone fills", () => {
  test("a changed board of the same revision is filled anew", () => {
    const model = projection({
      board: board({ outline: rectOutline(20, 10) }),
      netNames: { gnd: "GND", sig: "SIG" },
      zones: [boardZoneRow("F.Cu", "gnd")],
    });
    const first = draw("fill-before", model, bare);
    expect(first.colorAt(0, 0.6)).not.toBe(SUBSTRATE);
    model.traces.push(
      trace("new", "sig", [
        [-5, 0],
        [5, 0],
      ]),
    );
    const second = draw("fill-after", model, bare);
    expect(second.colorAt(0, 0.3)).toBe(SUBSTRATE);
  });
});

describe("board picture highlight, markers and labels", () => {
  test("a highlighted net keeps its colour and the rest is dimmed", () => {
    const options = { ...bare, highlight: { nets: ["LED"] } };
    const image = draw("highlight-net", planeBoard(), options);
    expect(image.colorAt(-4, -2)).toBe(F_CU);
    const other = image.colorAt(-12, 5);
    const normal = draw("plain", planeBoard(), bare).colorAt(-12, 5);
    const brightness = (c: number) => (c >> 16) + ((c >> 8) & 255) + (c & 255);
    expect(brightness(other)).toBeLessThan(brightness(normal) / 2);
  });

  test("a highlighted part keeps its pads, another part does not", () => {
    const image = draw("highlight-part", planeBoard(), {
      ...bare,
      highlight: { references: ["J1"] },
    });
    expect(image.colorAt(9.46 - 0.75, 6.75)).toBe(THROUGH_PAD);
    expect(image.colorAt(-4, -2)).not.toBe(F_CU);
  });

  test("unrouted lines and markers show, markers above everything", () => {
    const image = draw("markers", planeBoard(), {
      markers: [
        { xMm: -4, yMm: -2, severity: "error" },
        { xMm: 14, yMm: -7, severity: "warning", label: "7" },
      ],
    });
    expect(image.legend.map((entry) => entry.label)).toContain(
      "not routed yet (dashed)",
    );
    const near = (x: number, y: number, color: number): boolean => {
      const [px, py] = pixelOf(image.frame, x, y);
      for (let dy = -8; dy <= 8; dy += 1) {
        for (let dx = -8; dx <= 8; dx += 1) {
          if (image.decoded.at(px + dx, py + dy) === color) return true;
        }
      }
      return false;
    };
    expect(near(-4, -2, 0xff2bd6)).toBe(true);
    expect(near(14, -7, 0xffa61a)).toBe(true);
    expect(near(-12, 5, 0x8dff5a)).toBe(true);
  });

  test("markers on one spot share a badge, and none is lost", () => {
    const image = draw("marker-cluster", planeBoard(), {
      markers: Array.from({ length: 60 }, (_, i) => ({
        xMm: i * 0.02,
        yMm: 0,
        severity: i === 3 ? ("error" as const) : ("info" as const),
      })),
    });
    expect(image.omitted).toEqual([]);
    const [x, y] = pixelOf(image.frame, 0, 0);
    // The first badge has the colour of its most severe marker.
    let error = 0;
    for (let dy = -60; dy <= 60; dy += 1) {
      for (let dx = -60; dx <= 60; dx += 1) {
        if (image.decoded.at(x + dx, y + dy) === 0xff2bd6) error += 1;
      }
    }
    expect(error).toBeGreaterThan(200);
  });

  test("labels that do not fit are counted, and fit in a smaller window", () => {
    const board = denseBoard();
    const whole = draw("dense", board);
    expect(whole.omitted.join(" ")).toMatch(/\d+ pad numbers that did not fit/);
    expect(whole.omitted.join(" ")).toContain("24 parts on the bottom side");
    const close = draw("dense-zoom", board, {
      areaMm: { minXMm: -31, maxXMm: -17, minYMm: -9, maxYMm: 9 },
    });
    expect(close.omitted.join(" ")).not.toContain("pad number");
    expect(close.omitted.join(" ")).toMatch(/parts outside the drawn area/);
  });

  test("samples of the dense board", () => {
    draw("dense-bottom", denseBoard(), { side: "bottom" });
    draw("dense-highlight", denseBoard(), {
      highlight: { references: ["U3"] },
    });
  });
});

describe("board picture limits", () => {
  test("the longest edge is the requested one", () => {
    for (const longestEdgePx of [undefined, 640, MAX_LONGEST_EDGE_PX]) {
      const image = renderBoardImage(planeBoard(), { longestEdgePx });
      expect(Math.max(image.widthPx, image.heightPx)).toBe(
        longestEdgePx ?? DEFAULT_LONGEST_EDGE_PX,
      );
    }
    for (const longestEdgePx of [
      0,
      100.5,
      MAX_LONGEST_EDGE_PX + 1,
      Number.NaN,
    ]) {
      expect(() => renderBoardImage(planeBoard(), { longestEdgePx })).toThrow(
        RenderImageError,
      );
    }
  });

  test("an empty board still gives a picture", () => {
    const image = draw("empty", projection());
    expect(image.omitted).toEqual([]);
    expect(image.colorAt(0.3, 0.3)).toBe(SUBSTRATE);
  });

  test("windows that make no sense are refused with the reason", () => {
    const area = { minXMm: 0, maxXMm: 10, minYMm: 0, maxYMm: 10 };
    for (const [change, reason] of [
      [{ maxXMm: Number.NaN }, /finite/],
      [{ maxXMm: Infinity }, /finite/],
      [{ maxXMm: -1 }, /empty/],
      [{ maxYMm: 0.001 }, /at least/],
      [{ maxXMm: 1e9 }, /at most/],
    ] as const) {
      expect(() =>
        renderBoardImage(planeBoard(), { areaMm: { ...area, ...change } }),
      ).toThrow(reason);
    }
  });

  test("unknown names are refused instead of dimming everything", () => {
    const board = planeBoard();
    expect(() =>
      renderBoardImage(board, { highlight: { nets: ["NOPE"] } }),
    ).toThrow(/no net "NOPE"/);
    expect(() =>
      renderBoardImage(board, { highlight: { references: ["U9"] } }),
    ).toThrow(/no part "U9"/);
    expect(() => renderBoardImage(board, { layers: ["In1.Cu"] })).toThrow(
      /In1\.Cu/,
    );
  });

  test("a part placed kilometres away does not break the picture", () => {
    const board = planeBoard();
    board.placements[0]!.positionMm = { x: 5e6, y: 0 };
    const image = renderBoardImage(board);
    expect(image.omitted.join(" ")).toContain("1 part outside the drawn area");
  });
});
