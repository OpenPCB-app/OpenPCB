import type {
  DesignerDerivedNet,
  DesignerPlacedPart,
  ErcViolation,
} from "../../../../sdks/designer";
import { unresolvedFootprintReason } from "../../../../shared/pcb-geometry/pad-geometry";
import type { LogicalPin } from "./logical-pins";

/** Two parts called R1 cannot be told apart in the BOM or on the board. */
export function checkReferences(
  parts: readonly DesignerPlacedPart[],
): ErcViolation[] {
  const byReference = new Map<string, DesignerPlacedPart[]>();
  for (const part of parts) {
    const key = part.reference.trim().toUpperCase();
    byReference.set(key, [...(byReference.get(key) ?? []), part]);
  }
  return [...byReference.values()].flatMap((group): ErcViolation[] => {
    const anchors = group.map((part) => ({
      kind: "part" as const,
      partId: part.id,
    }));
    const reference = group[0]!.reference;
    if (!/\d/.test(reference)) {
      return [
        {
          code: "UNANNOTATED_REFERENCE",
          severity: "warning",
          message: `Part "${reference}" has no number. Give it a reference such as ${reference.replace(/[?\s]/g, "") || "U"}1`,
          anchors,
        },
      ];
    }
    if (group.length < 2) return [];
    return [
      {
        code: "DUPLICATE_REFERENCE",
        severity: "error",
        message: `${group.length} parts are called ${reference}. Rename all but one`,
        anchors,
      },
    ];
  });
}

export function checkFootprints(
  parts: readonly DesignerPlacedPart[],
): ErcViolation[] {
  return parts
    .filter((part) => unresolvedFootprintReason(part.footprint) !== null)
    .map((part) => ({
      code: "MISSING_FOOTPRINT",
      severity: "warning",
      message: `${part.reference} has no footprint with pads, so it gets no copper on the board`,
      anchors: [{ kind: "part", partId: part.id }],
    }));
}

/** Jumpers and net ties exist to join their two pins. */
const JOINS_ITS_PINS = /^(JP|NT)\d/i;

/** A resistor, LED or other two-pin part with both pins on one net does
 *  nothing: the usual sign of a stray wire or a repeated net name. */
export function checkShortedPart(
  part: DesignerPlacedPart,
  pins: readonly LogicalPin[],
  netOfPin: ReadonlyMap<string, DesignerDerivedNet>,
): ErcViolation[] {
  const [first, second] = pins;
  if (!first || !second || pins.length !== 2) return [];
  if (pins.some(({ pin }) => pin.electricalType !== "passive")) return [];
  if (JOINS_ITS_PINS.test(part.reference)) return [];
  const net = netOfPin.get(first.pin.id);
  if (!net || net !== netOfPin.get(second.pin.id)) return [];
  return [
    {
      code: "PART_SHORTED",
      severity: "warning",
      message: `Both pins of ${part.reference} are on net "${net.name}". Check the wires and net names there`,
      anchors: [
        { kind: "part", partId: part.id },
        { kind: "net", netId: net.id },
      ],
    },
  ];
}
