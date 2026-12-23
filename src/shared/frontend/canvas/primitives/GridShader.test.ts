import { describe, expect, it } from "vitest";
import * as canvas from "..";
import { GridShader, visibleGridStep } from "./GridShader";

describe("grid spacing on screen", () => {
  it("draws the true pitch while its dots are far enough apart", () => {
    expect(visibleGridStep(10)).toBe(1);
    expect(visibleGridStep(250)).toBe(1);
  });

  it("steps up by 2, 5 and 10 when the dots would merge", () => {
    expect(visibleGridStep(9)).toBe(2);
    expect(visibleGridStep(4)).toBe(5);
    expect(visibleGridStep(1.5)).toBe(10);
    expect(visibleGridStep(0.6)).toBe(20);
    expect(visibleGridStep(0.02)).toBe(500);
  });

  it("stays readable at every zoom and pitch", () => {
    for (let pitchPx = 0.001; pitchPx < 1000; pitchPx *= 1.07) {
      const drawnPx = pitchPx * visibleGridStep(pitchPx);
      expect(drawnPx).toBeGreaterThanOrEqual(10);
      if (pitchPx < 10) expect(drawnPx).toBeLessThan(26);
    }
  });

  it("is the grid every editor imports, not the package's", () => {
    expect(canvas.GridShader).toBe(GridShader);
  });
});
