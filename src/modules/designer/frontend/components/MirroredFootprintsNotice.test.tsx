// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  DesignerPlacedPart,
  DesignerSchematicProjection,
} from "../../../../sdks/designer";
import { MirroredFootprintsNotice } from "./MirroredFootprintsNotice";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const part = (
  reference: string,
  footprintFrame?: "mirrored" | "unproven",
  footprintStale = false,
) =>
  ({ id: reference, reference, footprintFrame, footprintStale }) as DesignerPlacedPart;

function show(
  parts: DesignerPlacedPart[],
  extra: Partial<DesignerSchematicProjection> = {},
) {
  const onUpdate = vi.fn(async () => {});
  act(() =>
    root.render(
      <MirroredFootprintsNotice
        projection={{ parts, ...extra } as DesignerSchematicProjection}
        onUpdate={onUpdate}
      />,
    ),
  );
  return { onUpdate, button: host.querySelector("button") };
}

describe("MirroredFootprintsNotice", () => {
  test("stays away when every footprint is fine", () => {
    show([part("R1"), part("R2", undefined, true)]);
    expect(host.textContent).toBe("");
  });

  test("updates every mirrored part with one click", async () => {
    const { onUpdate, button } = show([
      part("R1"),
      part("U1", "mirrored", true),
      part("U2", "mirrored", true),
    ]);
    expect(host.textContent).toContain("U1, U2");
    expect(button?.textContent).toBe("Update 2 footprints");
    await act(async () => button?.click());
    expect(onUpdate).toHaveBeenCalledWith(["U1", "U2"]);
  });

  test("offers no update the library can't deliver", () => {
    const { button } = show([part("J1", "unproven")]);
    expect(host.textContent).toContain("J1");
    expect(button).toBeNull();
  });

  test("a board imported mirrored has to be imported again", () => {
    const { button } = show([part("U1", "mirrored", true)], { mirroredKicadImport: true });
    expect(host.textContent).toContain("Import the KiCad project again");
    expect(button).toBeNull();
  });
});
