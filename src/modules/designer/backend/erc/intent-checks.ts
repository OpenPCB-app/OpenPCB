import type {
  DesignerPlacedPart,
  ErcViolation,
} from "../../../../sdks/designer";
import { isPinElectricalIntent } from "../pin-electrical-intent";
import { pinLabel } from "./logical-pins";

export function checkPinElectricalIntent(
  parts: readonly DesignerPlacedPart[],
  connectedPinIds: ReadonlySet<string>,
): ErcViolation[] {
  const violations: ErcViolation[] = [];
  for (const part of parts)
    for (const pin of part.pins) {
      if (pin.electricalIntent === undefined) continue;
      if (
        !isPinElectricalIntent(pin.electricalIntent) ||
        (pin.electricalIntent === "power_source" &&
          pin.electricalType === "no_connect")
      ) {
        violations.push({
          code: "PIN_ELECTRICAL_INTENT_UNSUPPORTED",
          severity: "error",
          message: `Pin ${pinLabel(part, [pin])} has unsupported electrical intent "${pin.electricalIntent}" for type "${pin.electricalType}"`,
          anchors: [{ kind: "pin", pinId: pin.id }],
        });
      } else if (
        pin.electricalIntent === "no_connect" &&
        connectedPinIds.has(pin.id)
      ) {
        violations.push({
          code: "NO_CONNECT_INTENT_VIOLATION",
          severity: "error",
          message: `${pinLabel(part, [pin])} is marked no-connect but is connected`,
          anchors: [{ kind: "pin", pinId: pin.id }],
        });
      }
    }
  return violations;
}
