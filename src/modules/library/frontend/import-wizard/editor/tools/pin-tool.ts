import type { InteractionEvent } from "../../../../../../shared/frontend/canvas/interaction/types";
import type { EditorTool } from "../types";
import { useSymbolEditorStore } from "../useSymbolEditorStore";
import { eventToEditorMm } from "../../grid-snap";

/**
 * Pin tool — click to place a pin at the snapped location.
 * Gives each pin the lowest free number. Name defaults to the pin number.
 * Rotation defaults to 180° (pin pointing left, body-end on right).
 */
function nextPinNumber(pins: readonly { number: string }[]): string {
  const used = new Set(pins.map((pin) => pin.number.trim()));
  let next = 1;
  while (used.has(String(next))) next++;
  return String(next);
}

export function createPinTool(): EditorTool {
  return {
    id: "pin",
    cursor: "crosshair",

    onDeactivate() {
      useSymbolEditorStore.getState().setPreviewGraphic(null);
    },

    onPointerDown(event: InteractionEvent) {
      const store = useSymbolEditorStore.getState();
      const point = eventToEditorMm(event, store);
      const defaults = store.pinDefaults;

      const number = nextPinNumber(store.pins);

      store.pushSnapshot();
      store.addPin({
        name: number,
        number,
        electricalType: defaults.electricalType,
        positionMm: point,
        lengthMm: defaults.lengthMm,
        rotationDeg: defaults.rotationDeg,
      });
    },

    onPointerMove(event: InteractionEvent) {
      const store = useSymbolEditorStore.getState();
      const point = eventToEditorMm(event, store);

      // Show a preview dot at the cursor position
      store.setPreviewGraphic({
        kind: "circle",
        center: point,
        radiusMm: 0.2,
        fill: "solid",
        strokeWidthMm: 0,
      });
    },

    onKeyDown(event: KeyboardEvent) {
      // The hover preview is not a gesture: leave Escape unconsumed so the
      // dispatcher returns to the Select tool.
      if (event.key === "Escape") {
        useSymbolEditorStore.getState().setPreviewGraphic(null);
      }
    },
  };
}
