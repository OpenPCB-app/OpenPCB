import { expect, test } from "vitest";
import type { DesignerPcbProjection } from "../../../../sdks";
import { contentBoundsMm, outlineBoundsMm } from "./pcb-content-bounds";

const outline = {
  kind: "rect" as const,
  widthMm: 50,
  heightMm: 30,
  centerMm: { x: 0, y: 0 },
};

function projection(parts: unknown[] = []): DesignerPcbProjection {
  return {
    board: { outline },
    placements: parts,
    traces: [],
    vias: [],
    freeHoles: [],
    freePads: [],
  } as unknown as DesignerPcbProjection;
}

test("an empty board is framed by its outline", () => {
  expect(contentBoundsMm(projection())).toEqual(outlineBoundsMm(outline));
});

test("a part outside the outline is inside the frame, rotated and all", () => {
  const part = {
    positionMm: { x: 31, y: 0 },
    rotationDeg: 90,
    layer: "F.Cu",
    mirrored: false,
    footprint: {
      preview: { bounds: { minX: -2, maxX: 2, minY: -20, maxY: 20 } },
    },
  };
  expect(contentBoundsMm(projection([part]))).toEqual({
    minX: -25,
    maxX: 51,
    minY: -15,
    maxY: 15,
  });
});

test("a part without a footprint still counts at its position", () => {
  const part = {
    positionMm: { x: 0, y: 40 },
    rotationDeg: 0,
    layer: "F.Cu",
    footprint: { preview: null },
  };
  expect(contentBoundsMm(projection([part])).maxY).toBe(40);
});
