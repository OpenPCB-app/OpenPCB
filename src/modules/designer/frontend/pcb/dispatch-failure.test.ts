import { expect, it } from "vitest";
import type { DesignerDispatchResult } from "../../../../sdks";
import { dispatchFailureMessage } from "./dispatch-failure";

type Failure = DesignerDispatchResult & { ok: false };

it.each<[Failure, string]>([
  [
    { ok: false, code: "DUPLICATE_REFERENCE", reference: "U1" },
    "Edit rejected: the name U1 is already in use. Choose another name.",
  ],
  [
    { ok: false, code: "FOOTPRINT_PIN_MISMATCH", partId: "p", missingPinNumbers: ["3", "4"] },
    "Edit rejected: the footprint has no pad for these connected pins: 3, 4. Choose another footprint.",
  ],
  [
    { ok: false, code: "FOOTPRINT_NOT_AVAILABLE", partId: "p", footprintId: "f" },
    "Edit rejected: this component does not have that footprint. Choose another footprint.",
  ],
  [
    { ok: false, code: "COMPONENT_NOT_WIREABLE", componentId: "c", reason: "NO_PINS" },
    "Edit rejected: this component has no pins. Choose another component.",
  ],
  [
    { ok: false, code: "COMPONENT_NOT_FOUND", componentId: "c" },
    "Edit rejected: this component is not in the library. Choose another component.",
  ],
  [
    { ok: false, code: "PCB_ZONE_BOARD_EXISTS", layer: "B.Cu" },
    "Edit rejected: B.Cu already has a zone for the whole board. Change that zone.",
  ],
  [
    { ok: false, code: "PCB_TRACE_NOT_FOUND", traceId: "t" },
    "Edit rejected: the item is no longer in the design.",
  ],
  [
    { ok: false, code: "INVALID_LABEL", detail: "the name is empty" },
    "Edit rejected: the name is empty",
  ],
])("a refusal says what is wrong, not its code: %o", (result, message) => {
  expect(dispatchFailureMessage("Edit", result)).toBe(message);
});
