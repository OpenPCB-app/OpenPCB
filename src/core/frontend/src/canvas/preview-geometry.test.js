import { describe, expect, it } from "vitest";
import { graphicStrokeSegments } from "../../../../shared/frontend/canvas/preview/geometry";

describe("preview geometry segments", () => {
  it("builds line and rect segments", () => {
    expect(
      graphicStrokeSegments({
        kind: "line",
        a: { x: 1, y: 2 },
        b: { x: 3, y: 4 },
        strokeWidthMm: 0.1,
      }),
    ).toEqual([[1, 2, 3, 4]]);

    const rect = graphicStrokeSegments({
      kind: "rect",
      x: 0,
      y: 0,
      width: 2,
      height: 1,
      fill: "none",
      strokeWidthMm: 0.1,
    });
    expect(rect).toHaveLength(4);
  });

  it("builds circle, polyline, arc and bezier segments", () => {
    const circle = graphicStrokeSegments({
      kind: "circle",
      center: { x: 0, y: 0 },
      radiusMm: 1,
      fill: "none",
      strokeWidthMm: 0.1,
    });
    expect(circle).toHaveLength(24);

    const poly = graphicStrokeSegments({
      kind: "polyline",
      points: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
      ],
      closed: true,
      fill: "none",
      strokeWidthMm: 0.1,
    });
    expect(poly).toHaveLength(3);

    const arc = graphicStrokeSegments({
      kind: "arc3",
      start: { x: 1, y: 0 },
      mid: { x: 0, y: 1 },
      end: { x: -1, y: 0 },
      strokeWidthMm: 0.1,
    });
    expect(arc.length).toBeGreaterThan(1);

    const bezier = graphicStrokeSegments({
      kind: "bezier",
      points: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
        { x: 2, y: 1 },
      ],
      strokeWidthMm: 0.1,
    });
    expect(bezier).toHaveLength(20);
  });

  it("draws an arc through its middle point, from either end", () => {
    const at = (turn) => ({
      x: 3 + 2 * Math.cos(turn * 2 * Math.PI),
      y: -1 + 2 * Math.sin(turn * 2 * Math.PI),
    });
    const wrong = [];
    for (let from = 0; from < 1; from += 1 / 16) {
      for (const sweep of [1 / 16, 1 / 4, 1 / 2, 3 / 4, -1 / 16, -1 / 4, -1 / 2, -3 / 4]) {
        const mid = at(from + sweep / 2);
        const lines = graphicStrokeSegments({
          kind: "arc3",
          start: at(from),
          mid,
          end: at(from + sweep),
          strokeWidthMm: 0.1,
        });
        const missedBy = Math.min(
          ...lines.map(([x1, y1, x2, y2]) => {
            const [dx, dy] = [x2 - x1, y2 - y1];
            const t = ((mid.x - x1) * dx + (mid.y - y1) * dy) / (dx * dx + dy * dy);
            const on = Math.min(1, Math.max(0, t));
            return Math.hypot(x1 + on * dx - mid.x, y1 + on * dy - mid.y);
          }),
        );
        if (missedBy > 0.02) wrong.push([from, sweep, missedBy]);
      }
    }
    expect(wrong).toEqual([]);
  });
});
