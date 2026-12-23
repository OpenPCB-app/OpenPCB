import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as THREE from "three";
import { describe, expect, test, vi } from "vitest";
import type { PcbOverlayText } from "../../../../../sdks";
import { textToStrokes } from "../../../../../shared/rendering/pcb/artwork/stroke-font";
import { OverlayLayer } from "./OverlayLayer";

vi.mock("../../../../../shared/frontend/canvas/primitives/EDAText", () => ({
  EDAText: ({ rotation }: { rotation?: number[] }) => <i data-rotation={rotation?.join(",") ?? "none"} />,
}));

const numbers = (markup: string, name: string): [number, number, number] =>
  markup.match(new RegExp(`${name}="([^"]+)"`))![1]!.split(",").map(Number) as [number, number, number];

describe("OverlayLayer text", () => {
  test.each([
    [0, false], [30, false], [90, false], [0, true], [30, true], [90, true],
  ])("at %s degrees, mirrored %s, stands on the canvas as it is exported", (rotationDeg, mirror) => {
    const text: PcbOverlayText = {
      id: "t", layer: "B.SilkS", positionMm: { x: 8, y: 12 }, text: "F7",
      fontSizeMm: 2, rotationDeg, mirror, justify: "left", lockedAt: null,
    };
    for (const viewSide of ["top", "bottom"] as const) {
      const markup = renderToStaticMarkup(<OverlayLayer texts={[text]} shapes={[]} viewSide={viewSide} />);
      expect(markup).toContain('data-rotation="none"');
      const matrix = new THREE.Matrix4().compose(
        new THREE.Vector3(...numbers(markup, "position")),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...numbers(markup, "rotation"))),
        new THREE.Vector3(...numbers(markup, "scale")),
      );
      const strokes = (originMm: { x: number; y: number }, deg: number, mirrored: boolean) =>
        textToStrokes("F7", { originMm, sizeMm: 2, rotationDeg: deg, mirror: mirrored, justify: "left", anchorY: "middle" }).flat();
      const exported = strokes(text.positionMm, rotationDeg, mirror);
      strokes({ x: 0, y: 0 }, 0, false).forEach((point, index) => {
        const drawn = new THREE.Vector3(point.x, point.y, 0).applyMatrix4(matrix);
        expect(drawn.x).toBeCloseTo(exported[index]!.x, 6);
        expect(drawn.y).toBeCloseTo(exported[index]!.y, 6);
      });
    }
  });
});
