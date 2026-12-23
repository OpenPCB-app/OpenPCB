import type {
  DesignerSchematicProjection,
  ErcViolation,
} from "../../../../sdks/designer";

const ELECTRICAL_TYPES = new Set([
  "input",
  "output",
  "bidirectional",
  "tri_state",
  "passive",
  "free",
  "unspecified",
  "power_in",
  "power_out",
  "open_collector",
  "open_emitter",
  "no_connect",
]);

/**
 * A part placed before units were laid out side by side: pins of different units
 * coincide, and coinciding pins are one net. Stacked pins of ONE unit are normal
 * (paralleled supply pins), and so are pins shared by every unit (unit 0).
 */
function unitsShareAPosition(
  part: DesignerSchematicProjection["parts"][number],
): boolean {
  const unitAt = new Map<string, number>();
  return part.pins.some((pin) => {
    if (pin.unit <= 0) return false;
    const key = `${pin.worldPositionNm.x}:${pin.worldPositionNm.y}`;
    const other = unitAt.get(key);
    unitAt.set(key, pin.unit);
    return other !== undefined && other !== pin.unit;
  });
}

export function checkElectricalMetadata(
  projection: DesignerSchematicProjection,
): ErcViolation[] {
  const violations: ErcViolation[] = [];
  for (const part of projection.parts) {
    if (unitsShareAPosition(part)) {
      violations.push({
        code: "MULTI_UNIT_SYMBOL_UNSUPPORTED",
        severity: "error",
        message: `The units of ${part.reference} lie on top of each other, so their pins are joined. Delete ${part.reference} and place it again`,
        anchors: [{ kind: "part", partId: part.id }],
      });
    }
    for (const pin of part.pins) {
      if (ELECTRICAL_TYPES.has(pin.electricalType)) continue;
      violations.push({
        code: "PIN_ELECTRICAL_TYPE_UNKNOWN",
        severity: "warning",
        message: `Pin ${part.reference}.${pin.number ?? pin.name} has unsupported electrical type "${pin.electricalType}"`,
        anchors: [{ kind: "pin", pinId: pin.id }],
      });
    }
  }
  return violations;
}
