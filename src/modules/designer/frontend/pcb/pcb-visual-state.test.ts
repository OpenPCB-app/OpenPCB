import { describe, expect, test } from "vitest";
import {
  boardLayerOpacity,
  createPcbVisualState,
  layerOpacity,
  shouldRenderCopperLayer,
  viaOpacity,
} from "./pcb-visual-state";

const THROUGH = ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"] as const;

describe("PCB layer emphasis", () => {
  test("Normal dims nothing, whichever layer is active", () => {
    const state = createPcbVisualState({
      displayMode: "normal",
      activeLayer: "B.Cu",
    });
    for (const layer of THROUGH) expect(layerOpacity(state, layer)).toBe(1);
    expect(boardLayerOpacity(state, "F.SilkS")).toBe(1);
  });

  test("Dim keeps the active layer full and the others visible", () => {
    const state = createPcbVisualState({
      displayMode: "dim",
      activeLayer: "B.Cu",
    });
    expect(layerOpacity(state, "B.Cu")).toBe(1);
    expect(layerOpacity(state, "F.Cu")).toBeGreaterThanOrEqual(0.3);
    expect(layerOpacity(state, "F.Cu")).toBeLessThan(0.6);
    expect(boardLayerOpacity(state, "F.SilkS")).toBe(
      layerOpacity(state, "F.Cu"),
    );
  });

  test("Hide draws no copper of the other layers", () => {
    const state = createPcbVisualState({
      displayMode: "solo",
      activeLayer: "F.Cu",
    });
    expect(shouldRenderCopperLayer(state, "B.Cu")).toBe(false);
    expect(boardLayerOpacity(state, "B.Cu")).toBe(0);
    expect(boardLayerOpacity(state, "F.Cu")).toBe(1);
  });

  test("routing dims the other layers less than Dim does", () => {
    const routing = createPcbVisualState({
      displayMode: "normal",
      activeLayer: "F.Cu",
      routing: true,
      routeNetId: "net-1",
    });
    const dim = createPcbVisualState({ displayMode: "dim", activeLayer: "F.Cu" });
    expect(layerOpacity(routing, "F.Cu")).toBe(1);
    expect(layerOpacity(routing, "B.Cu")).toBeLessThan(1);
    expect(layerOpacity(routing, "B.Cu")).toBeGreaterThan(
      layerOpacity(dim, "B.Cu"),
    );
  });

  test("a through via is an obstacle on every layer and never dims", () => {
    for (const displayMode of ["normal", "dim", "solo"] as const) {
      for (const activeLayer of THROUGH) {
        const state = createPcbVisualState({
          displayMode,
          activeLayer,
          routing: true,
        });
        expect(viaOpacity(state, THROUGH)).toBe(1);
      }
    }
  });

  test("a blind via that misses the active layer goes with its own layers", () => {
    const blind = ["F.Cu", "In1.Cu"] as const;
    expect(
      viaOpacity(
        createPcbVisualState({ displayMode: "solo", activeLayer: "B.Cu" }),
        blind,
      ),
    ).toBe(0);
    expect(
      viaOpacity(
        createPcbVisualState({ displayMode: "dim", activeLayer: "In1.Cu" }),
        blind,
      ),
    ).toBe(1);
  });
});
