import { describe, expect, test } from "vitest";
import type {
  DesignerPcbProjection,
  PcbBoardOutline,
  PcbPlacedPart,
  PcbPointMm,
} from "../../../../sdks";
import { flattenOutline } from "../../../../shared/pcb-geometry/outline-geometry";
import { padOutlineWorldMm } from "../../../../shared/pcb-geometry/pad-outline";
import { placementPads } from "../../../../shared/pcb-geometry/pad-geometry";
import { projectPointToSegment } from "../../../../shared/pcb-geometry/segment-predicates";
import { boardContentBoundsMm, fitOutlineToContent } from "./board-fit";

const RECT: PcbBoardOutline = {
  kind: "rect",
  widthMm: 60,
  heightMm: 60,
  centerMm: { x: 0, y: 0 },
};

/** Two pads at x = +-12 and a body that reaches 3 mm up but 1 mm down. */
const connector = (over: Partial<PcbPlacedPart> = {}): PcbPlacedPart =>
  ({
    id: "J1-pcb",
    partId: "J1",
    componentId: "c1",
    reference: "J1",
    positionMm: { x: 5, y: -4 },
    rotationDeg: 0,
    mirrored: false,
    layer: "F.Cu",
    footprint: {
      footprintId: "fp",
      name: "Connector",
      mountType: "smd",
      sourceHash: null,
      preview: {
        kind: "footprint",
        units: "mm",
        name: "Connector",
        pads: [-12, 12].map((x, index) => ({
          id: `pad-${index}`,
          number: String(index + 1),
          shape: "rect",
          centerMm: { x, y: 0 },
          widthMm: 2,
          heightMm: 1,
          rotationDeg: 0,
          layer: "F.Cu",
        })),
        graphics: [
          { kind: "rect", layer: "F.Fab", x: -13, y: -1, width: 26, height: 4, fill: "none", strokeWidthMm: 0 },
        ],
        labels: [],
        bounds: { minX: -13, minY: -1, maxX: 13, maxY: 3 },
        warnings: [],
      },
    },
    ...over,
  }) as unknown as PcbPlacedPart;

const projection = (over: Record<string, unknown> = {}, outline = RECT) =>
  ({
    board: { outline },
    placements: [],
    traces: [],
    vias: [],
    freeHoles: [],
    freePads: [],
    zones: [],
    ...over,
  }) as unknown as DesignerPcbProjection;

function edgeDistanceMm(outline: PcbBoardOutline, point: PcbPointMm): number {
  const ring = flattenOutline(outline);
  let inside = false;
  let distance = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i]!;
    const b = ring[j]!;
    distance = Math.min(distance, projectPointToSegment(point, a, b).distance);
    if (
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    ) {
      inside = !inside;
    }
  }
  return inside ? distance : -distance;
}

describe("Fit to parts", () => {
  test("every pad stays inside with the margin, at any rotation, side and board shape", () => {
    const outlines: PcbBoardOutline[] = [
      RECT,
      { ...RECT, kind: "roundrect", cornerRadiusMm: 6 },
      { ...RECT, kind: "circle" },
      {
        ...RECT,
        kind: "polygon",
        pointsMm: [
          { x: -30, y: -30 },
          { x: 30, y: -30 },
          { x: 0, y: 30 },
        ],
      },
    ];
    for (const outline of outlines) {
      for (const rotationDeg of [0, 45, 90, 180, 270]) {
        for (const layer of ["F.Cu", "B.Cu"] as const) {
          const placement = connector({ rotationDeg, layer });
          const fitted = fitOutlineToContent(
            projection({ placements: [placement] }, outline),
          )!;
          for (const pad of placementPads(placement)) {
            for (const corner of padOutlineWorldMm(placement, pad)) {
              expect(edgeDistanceMm(fitted, corner)).toBeGreaterThan(1.99);
            }
          }
        }
      }
    }
  });

  test("the box turns and flips with the part", () => {
    const box = (over: Partial<PcbPlacedPart>) => {
      const b = boardContentBoundsMm(
        projection({ placements: [connector(over)] }),
      )!;
      return [b.minX, b.minY, b.maxX, b.maxY].map((v) => Math.round(v * 1e6) / 1e6);
    };
    expect(box({})).toEqual([-8, -5, 18, -1]);
    expect(box({ rotationDeg: 90 })).toEqual([2, -17, 6, 9]);
    expect(box({ rotationDeg: 180 })).toEqual([-8, -7, 18, -3]);
    expect(box({ rotationDeg: 90, layer: "B.Cu" })).toEqual([2, -17, 6, 9]);
  });

  test("free holes, free pads, track width and via copper count", () => {
    const only = (over: Record<string, unknown>) =>
      boardContentBoundsMm(projection(over));
    expect(
      only({ freeHoles: [{ id: "h", centerMm: { x: 20, y: 10 }, drillMm: 3 }] }),
    ).toEqual({ minX: 18.5, minY: 8.5, maxX: 21.5, maxY: 11.5 });
    expect(
      only({
        freePads: [
          {
            id: "p",
            centerMm: { x: -20, y: 0 },
            shape: "rect",
            widthMm: 4,
            heightMm: 2,
            rotationDeg: 90,
            padType: "smd",
            layer: "F.Cu",
          },
        ],
      }),
    ).toEqual({ minX: -21, minY: -2, maxX: -19, maxY: 2 });
    expect(
      only({
        traces: [
          {
            id: "t",
            widthMm: 1,
            pointsNm: [
              { x: 0, y: 0 },
              { x: 10_000_000, y: 0 },
            ],
          },
        ],
      }),
    ).toEqual({ minX: -0.5, minY: -0.5, maxX: 10.5, maxY: 0.5 });
    expect(
      only({
        vias: [{ id: "v", centerMm: { x: 1, y: 1 }, diameterMm: 0.8, drillMm: 0.4 }],
      }),
    ).toEqual({ minX: 0.6, minY: 0.6, maxX: 1.4, maxY: 1.4 });
  });

  test("a cutout beside the parts stays inside the board", () => {
    const cutout = { ...RECT, kind: "circle", widthMm: 6, heightMm: 6, centerMm: { x: 40, y: 0 } };
    const { board } = projection();
    expect(
      boardContentBoundsMm(
        projection({
          board: { ...board, cutouts: [{ id: "c", shape: cutout }] },
          placements: [connector()],
        }),
      ),
    ).toEqual({ minX: -8, minY: -5, maxX: 43, maxY: 3 });
  });

  test("a round board stays round and a drawn one becomes a rectangle", () => {
    const parts = { placements: [connector()] };
    const circle = fitOutlineToContent(projection(parts, { ...RECT, kind: "circle" }))!;
    expect(circle.kind).toBe("circle");
    expect(circle.widthMm).toBe(circle.heightMm);
    const pointsMm = [
      { x: -30, y: -30 },
      { x: 30, y: -30 },
      { x: 0, y: 30 },
    ];
    expect(
      fitOutlineToContent(projection(parts, { ...RECT, kind: "polygon", pointsMm })),
    ).toEqual({
      kind: "rect",
      widthMm: 30,
      heightMm: 8,
      centerMm: { x: 5, y: -3 },
    });
  });

  test("an empty board has nothing to fit", () => {
    expect(fitOutlineToContent(projection())).toBeNull();
  });
});
