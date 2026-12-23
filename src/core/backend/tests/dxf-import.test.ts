import { describe, expect, test } from "bun:test";
import { inspectDxf } from "../../../modules/designer/backend/import/dxf/to-outline";
import { validateContour } from "../../../shared/rendering/pcb/contour-validation";
import {
  chainEdgesToLoops,
  type EdgeSeg,
} from "../../../shared/rendering/pcb/chain-edges";

/** Build a DXF from group-code/value pairs. */
function dxf(...pairs: Array<[number, string | number]>): string {
  return pairs.map(([code, value]) => `${code}\n${value}`).join("\n") + "\n";
}

function line(x0: number, y0: number, x1: number, y1: number): Array<[number, string | number]> {
  return [
    [0, "LINE"],
    [8, "Edge.Cuts"],
    [10, x0],
    [20, y0],
    [11, x1],
    [21, y1],
  ];
}

function wrapEntities(
  entities: Array<[number, string | number]>,
  header: Array<[number, string | number]> = [],
): string {
  return dxf(
    ...(header.length
      ? ([[0, "SECTION"], [2, "HEADER"], ...header, [0, "ENDSEC"]] as Array<
          [number, string | number]
        >)
      : []),
    [0, "SECTION"],
    [2, "ENTITIES"],
    ...entities,
    [0, "ENDSEC"],
    [0, "EOF"],
  );
}

const RECT = wrapEntities([
  ...line(0, 0, 20, 0),
  ...line(20, 0, 20, 10),
  ...line(20, 10, 0, 10),
  ...line(0, 10, 0, 0),
]);

describe("chainEdgesToLoops", () => {
  test("closes a square from four unordered, mixed-direction edges", () => {
    const edges: EdgeSeg[] = [
      { from: { x: 0, y: 10 }, to: { x: 0, y: 0 } },
      { from: { x: 20, y: 0 }, to: { x: 20, y: 10 } }, // reversed relative to walk
      { from: { x: 0, y: 0 }, to: { x: 20, y: 0 } },
      { from: { x: 20, y: 10 }, to: { x: 0, y: 10 } },
    ];
    const result = chainEdgesToLoops(edges, 0.01);
    expect(result.loops).toHaveLength(1);
    expect(result.loops[0]!.edges).toHaveLength(4);
    expect(result.openChainCount).toBe(0);
  });

  test("reports an open chain when an edge is missing", () => {
    const edges: EdgeSeg[] = [
      { from: { x: 0, y: 0 }, to: { x: 20, y: 0 } },
      { from: { x: 20, y: 0 }, to: { x: 20, y: 10 } },
    ];
    const result = chainEdgesToLoops(edges, 0.01);
    expect(result.loops).toHaveLength(0);
    expect(result.openChainCount).toBeGreaterThan(0);
  });
});

describe("inspectDxf", () => {
  test("turns a LINE rectangle into one valid outer loop", () => {
    const result = inspectDxf(RECT);
    expect(result.loops).toHaveLength(1);
    const outer = result.loops[0]!;
    expect(outer.role).toBe("outer");
    expect(outer.valid).toBe(true);
    expect(outer.widthMm).toBeCloseTo(20, 3);
    expect(outer.heightMm).toBeCloseTo(10, 3);
    expect(validateContour(outer.outline)).toEqual({ ok: true });
  });

  test("applies $INSUNITS = inch scaling", () => {
    const result = inspectDxf(
      wrapEntities(
        [
          ...line(0, 0, 20, 0),
          ...line(20, 0, 20, 10),
          ...line(20, 10, 0, 10),
          ...line(0, 10, 0, 0),
        ],
        [
          [9, "$INSUNITS"],
          [70, 1],
        ],
      ),
    );
    expect(result.detectedUnits).toBe("inch");
    expect(result.loops[0]!.widthMm).toBeCloseTo(20 * 25.4, 2);
  });

  test("a user unit override wins over the header", () => {
    const result = inspectDxf(RECT, { unitScaleMm: 2 });
    expect(result.loops[0]!.widthMm).toBeCloseTo(40, 3);
  });

  test("imports a CIRCLE as a closed two-arc loop", () => {
    const result = inspectDxf(
      wrapEntities([
        [0, "CIRCLE"],
        [8, "Edge.Cuts"],
        [10, 0],
        [20, 0],
        [40, 5],
      ]),
    );
    expect(result.loops).toHaveLength(1);
    const loop = result.loops[0]!;
    expect(loop.valid).toBe(true);
    expect(loop.outline.segments.some((seg) => seg.type === "arc")).toBe(true);
    expect(loop.widthMm).toBeCloseTo(10, 2);
    expect(loop.heightMm).toBeCloseTo(10, 2);
  });

  test("enforces the byte cap", () => {
    expect(() => inspectDxf(RECT, { maxBytes: 10 })).toThrow();
  });

  test("chains an ARC + lines into one loop (ARC angles are radians)", () => {
    // Quarter-arc rounded bottom-left corner (center 5,5 r5, 180°→270°) + 4
    // lines. A double degree→radian bug would misplace the arc and break chaining.
    const arcEnt = (
      cx: number,
      cy: number,
      r: number,
      startDeg: number,
      endDeg: number,
    ): Array<[number, string | number]> => [
      [0, "ARC"],
      [8, "Edge.Cuts"],
      [10, cx],
      [20, cy],
      [40, r],
      [50, startDeg],
      [51, endDeg],
    ];
    const result = inspectDxf(
      wrapEntities([
        ...arcEnt(5, 5, 5, 180, 270),
        ...line(5, 0, 10, 0),
        ...line(10, 0, 10, 10),
        ...line(10, 10, 0, 10),
        ...line(0, 10, 0, 5),
      ]),
    );
    expect(result.loops).toHaveLength(1);
    const loop = result.loops[0]!;
    expect(loop.valid).toBe(true);
    expect(loop.outline.segments.some((s) => s.type === "arc")).toBe(true);
    expect(loop.widthMm).toBeCloseTo(10, 2);
    expect(loop.heightMm).toBeCloseTo(10, 2);
  });
});

type Groups = Array<[number, string | number]>;
/** Extrusion (0,0,-1): the entity's plane is the drawing seen from behind. */
const BEHIND: Groups = [[210, 0], [220, 0], [230, -1]];
const only = (entities: Groups) => {
  const result = inspectDxf(wrapEntities(entities));
  expect(result.openChainCount).toBe(0);
  expect(result.loops).toHaveLength(1);
  expect(result.loops[0]!.valid).toBe(true);
  return result.loops[0]!;
};

describe("entities drawn from behind", () => {
  // An L with one rounded corner: every mix-up of side or bulge changes it.
  const corners = [[0, 0, 0], [50, 0, 0], [50, 20, 0.5], [30, 20, 0], [30, 40, 0], [0, 40, 0]] as const;
  const lwpolyline = (side: 1 | -1): Groups => [
    [0, "LWPOLYLINE"], [8, "0"], [90, corners.length], [70, 1],
    ...corners.flatMap(([x, y, bulge]): Groups => [
      [10, side * x], [20, y], ...(bulge ? ([[42, side * bulge]] as Groups) : []),
    ]),
    ...(side < 0 ? BEHIND : []),
  ];
  const polyline = (side: 1 | -1): Groups => [
    [0, "POLYLINE"], [8, "0"], [66, 1], [70, 1], ...(side < 0 ? BEHIND : []),
    ...corners.flatMap(([x, y, bulge]): Groups => [
      [0, "VERTEX"], [8, "0"], [10, side * x], [20, y], [42, side * bulge],
    ]),
    [0, "SEQEND"],
  ];

  test.each([["LWPOLYLINE", lwpolyline], ["POLYLINE", polyline]] as const)("%s", (_, shape) => {
    // Compared as sent to the editor, where -0 and 0 are the same.
    expect(JSON.stringify(only(shape(-1)).outline)).toBe(JSON.stringify(only(shape(1)).outline));
    expect(only(shape(1)).outline.centerMm.x).toBeGreaterThan(20);
  });

  test("ARC", () => {
    const board = (arc: Groups) =>
      only([...line(0, 0, 50, 0), ...arc, ...line(50, 20, 0, 20), ...line(0, 20, 0, 0)]);
    const arc = (cx: number, from: number, to: number): Groups => [
      [0, "ARC"], [8, "0"], [10, cx], [20, 10], [40, 10], [50, from], [51, to],
    ];
    const plain = board(arc(50, 270, 90));
    const behind = board([...arc(-50, 90, 270), ...BEHIND]);
    expect(behind.widthMm).toBeCloseTo(60, 6);
    expect(behind.areaMm2).toBeCloseTo(plain.areaMm2, 6);
  });

  test("CIRCLE", () => {
    const loop = only([[0, "CIRCLE"], [8, "0"], [10, -30], [20, 5], [40, 4], ...BEHIND]);
    expect(loop.outline.centerMm.x).toBeCloseTo(30, 6);
    expect(loop.outline.centerMm.y).toBeCloseTo(5, 6);
  });

  test("ELLIPSE keeps its centre and turns the other way", () => {
    // A notch in the right-hand edge of a 50 x 20 board.
    const board = (ellipse: Groups) =>
      only([...line(0, 0, 50, 0), ...ellipse, ...line(50, 20, 0, 20), ...line(0, 20, 0, 0)]);
    const ellipse = (majorY: number): Groups => [
      [0, "ELLIPSE"], [8, "0"], [10, 50], [20, 10], [11, 0], [21, majorY],
      [40, 0.5], [41, 0], [42, Math.PI],
    ];
    for (const loop of [board(ellipse(10)), board([...ellipse(-10), ...BEHIND])]) {
      expect(loop.widthMm).toBeCloseTo(50, 6);
      expect(loop.areaMm2).toBeCloseTo(1000 - (Math.PI * 10 * 5) / 2, 0);
    }
  });

  test("LINE is stored in world coordinates", () => {
    const loop = only([
      ...line(0, 0, 20, 0), ...BEHIND, ...line(20, 0, 20, 10), ...BEHIND,
      ...line(20, 10, 0, 10), ...line(0, 10, 0, 0),
    ]);
    expect(loop.outline.centerMm).toEqual({ x: 10, y: 5 });
  });

  test("any other plane is refused and named", () => {
    const result = inspectDxf(
      wrapEntities([[0, "CIRCLE"], [8, "0"], [10, 0], [20, 0], [40, 4], [210, 0], [220, 1], [230, 0]]),
    );
    expect(result.loops).toEqual([]);
    expect(result.diagnostics).toEqual([
      "Not imported: 1 CIRCLE not flat in the XY plane. Flatten the drawing and export it again.",
    ]);
  });
});

describe("splines", () => {
  const spline = (
    degree: number,
    knots: readonly number[],
    points: ReadonlyArray<readonly [number, number]>,
    extra: Groups = [],
  ): Groups => [
    [0, "SPLINE"], [8, "0"], [70, 8], [71, degree], [72, knots.length], [73, points.length],
    ...knots.map((k): [number, number] => [40, k]),
    ...extra,
    ...points.flatMap(([x, y]): Groups => [[10, x], [20, y], [30, 0]]),
  ];

  test("a rounded end reaches its true tip, not its control points", () => {
    const loop = only([
      ...line(0, 0, 50, 0),
      ...spline(3, [0, 0, 0, 0, 1, 1, 1, 1], [[50, 0], [50 + 40 / 3, 0], [50 + 40 / 3, 20], [50, 20]],
        // Fit points come along in many files; the control points define the curve.
        [[11, 50], [21, 0], [31, 0], [11, 60], [21, 10], [31, 0], [11, 50], [21, 20], [31, 0]]),
      ...line(50, 20, 0, 20),
      ...line(0, 20, 0, 0),
    ]);
    expect(Math.abs(loop.widthMm - 60)).toBeLessThanOrEqual(0.01);
  });

  test("a closed uniform B-spline has the size of its curve", () => {
    const square = [[0, 0], [40, 0], [40, 40], [0, 40]] as const;
    const points = [...square, ...square.slice(0, 3)];
    const loop = only(spline(3, Array.from({ length: 11 }, (_, i) => i), points));
    // Exact for this curve: 2/3 of 40 plus the control points' pull on the side.
    expect(Math.abs(loop.widthMm - 110 / 3)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(loop.areaMm2 - 1084.44)).toBeLessThan(2);
  });

  test("weights are used: a rational quadratic is a true quarter circle", () => {
    const loop = only([
      ...spline(2, [0, 0, 0, 1, 1, 1], [[10, 0], [10, 10], [0, 10]], [[41, 1], [41, Math.SQRT1_2], [41, 1]]),
      ...line(0, 10, 0, 0),
      ...line(0, 0, 10, 0),
    ]);
    for (const { to } of loop.outline.segments) {
      if (to.x === 0 || to.y === 0) continue;
      expect(Math.hypot(to.x, to.y)).toBeCloseTo(10, 6);
    }
    expect(Math.abs(loop.areaMm2 - 25 * Math.PI)).toBeLessThan(0.15);
  });

  test.each([
    ["fit points only", spline(3, [], [], [[11, 0], [21, 0], [11, 5], [21, 5], [11, 9], [21, 0]])],
    ["too few knots", spline(3, [0, 0, 1, 1], [[0, 0], [1, 0], [1, 1], [0, 1]])],
    ["a zero weight", spline(1, [0, 0, 1, 1], [[0, 0], [1, 0]], [[41, 1], [41, 0]])],
  ])("%s: refused instead of guessed", (_, entity) => {
    const result = inspectDxf(wrapEntities(entity));
    expect(result.loops).toEqual([]);
    expect(result.openChainCount).toBe(0);
    expect(result.diagnostics).toEqual([
      "Not imported: 1 SPLINE without usable control points and knots. Convert to polylines or arcs and export again.",
    ]);
  });

  test("a spline-fit POLYLINE is read without its frame points", () => {
    const vertex = (x: number, y: number, flags: number): Groups => [
      [0, "VERTEX"], [8, "0"], [10, x], [20, y], [70, flags],
    ];
    const loop = only([
      [0, "POLYLINE"], [8, "0"], [66, 1], [70, 5],
      ...vertex(90, 90, 16), ...vertex(0, 0, 8), ...vertex(20, 0, 8), ...vertex(20, 10, 8), ...vertex(0, 10, 8),
      [0, "SEQEND"],
    ]);
    expect(loop.widthMm).toBeCloseTo(20, 6);
  });
});

describe("what the file holds is imported or reported", () => {
  test("other entity types are counted", () => {
    const result = inspectDxf(
      wrapEntities([
        ...line(0, 0, 20, 0), ...line(20, 0, 20, 10), ...line(20, 10, 0, 10), ...line(0, 10, 0, 0),
        [0, "TEXT"], [8, "0"], [10, 1], [20, 1], [40, 2], [1, "REV A"],
        [0, "TEXT"], [8, "0"], [10, 1], [20, 5], [40, 2], [1, "TOP"],
        [0, "HATCH"], [8, "0"], [10, 0], [20, 0],
        [0, "INSERT"], [8, "0"], [2, "BOARD"], [10, 0], [20, 0],
      ]),
    );
    expect(result.loops).toHaveLength(1);
    expect(result.diagnostics).toEqual([
      "Not imported: 2 TEXT, 1 HATCH, 1 INSERT. INSERT is a block: explode it and export again if it holds part of the outline.",
    ]);
  });

  test("a polyline whose vertices carry identifiers keeps them all", () => {
    const corners = [[0, 0], [50, 0], [50, 20], [0, 20]] as const;
    const loop = only([
      [0, "LWPOLYLINE"], [8, "0"], [90, 4], [70, 1], [43, 0],
      ...corners.flatMap(([x, y], i): Groups => [[10, x], [20, y], [91, i]]),
    ]);
    expect(loop.widthMm).toBeCloseTo(50, 6);
    expect(loop.heightMm).toBeCloseTo(20, 6);
  });

  test("a file that is cut off or damaged is refused", () => {
    expect(() => inspectDxf(RECT.slice(0, RECT.indexOf("ENDSEC")))).toThrow("ends too early");
    expect(() => inspectDxf(wrapEntities([[0, "CIRCLE"], [8, "0"], [10, 0], [20, 0]]))).toThrow(
      "CIRCLE without a usable value for group code 40",
    );
  });

  test("an ellipse with absurd angles still ends", () => {
    const result = inspectDxf(
      wrapEntities([
        [0, "ELLIPSE"], [8, "0"], [10, 0], [20, 0], [11, 5], [21, 0], [40, 0.5], [41, 1e300], [42, -1e300],
      ]),
    );
    expect(result.loops).toEqual([]);
  });
});
