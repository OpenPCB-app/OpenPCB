import { describe, expect, test } from "bun:test";
import { fanOut } from "../../../shared/pcb-routing/pair-lanes";

describe("fanOut", () => {
  test("bends at the last whole nanometre before the end of the straight piece, never after it", () => {
    // What runs side by side past the edge of the pads, however short, lies outside the gap of the pair.
    for (const [dir, straightNm] of [[0, 450_000.4], [1, 450_000.4], [2, 700_000], [3, 700_000]] as const) {
      const lane = { at: { x: 0, y: 0 }, dir };
      const pad = { x: dir === 2 ? 500_000 : 0, y: dir === 2 ? 0 : 500_000 };
      const { start, lines } = fanOut(pad, dir, lane, straightNm);
      const walked = Math.hypot(lines[1]!.at.x - start.x, lines[1]!.at.y - start.y);
      expect(walked).toBeLessThanOrEqual(straightNm);
      expect(walked).toBeGreaterThan(straightNm - 2);
    }
  });
});
