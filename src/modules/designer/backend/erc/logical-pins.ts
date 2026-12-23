import type {
  DesignerPin,
  DesignerPlacedPart,
} from "../../../../sdks/designer";

/**
 * One connection point of a part as a reader of the schematic sees it. Symbols
 * may draw several pins of the same name on the same spot (paralleled supply
 * pins of a regulator); those are one point, so they neither connect nor fight
 * each other.
 */
export interface LogicalPin {
  part: DesignerPlacedPart;
  /** The pin whose type the rules use; the others only repeat it. */
  pin: DesignerPin;
  /** Every pin on the spot, `pin` included. */
  pins: DesignerPin[];
  /** "U1.3", or "U1.1/2" for stacked pins. */
  label: string;
}

export function pinLabel(
  part: DesignerPlacedPart,
  pins: readonly DesignerPin[],
): string {
  return `${part.reference}.${pins.map((pin) => pin.number ?? pin.name).join("/")}`;
}

/**
 * Group a part's pins. Pins on one spot belong together only when unit and name
 * agree and their types do too, where "passive" agrees with any type: that is
 * how libraries hide the repeats. Different functions that happen to share a
 * spot stay separate, so a rule can report them.
 */
export function logicalPinsOf(part: DesignerPlacedPart): LogicalPin[] {
  const stacks = new Map<string, DesignerPin[]>();
  for (const pin of part.pins) {
    const key = [
      pin.unit,
      pin.worldPositionNm.x,
      pin.worldPositionNm.y,
      pin.name,
    ].join(":");
    const stack = stacks.get(key);
    if (stack) stack.push(pin);
    else stacks.set(key, [pin]);
  }
  return [...stacks.values()].flatMap((stack) => {
    const active = stack.filter((pin) => pin.electricalType !== "passive");
    const agree = active.every(
      (pin) => pin.electricalType === active[0]!.electricalType,
    );
    const groups = agree ? [stack] : stack.map((pin) => [pin]);
    return groups.map((pins) => ({
      part,
      pin: pins.find((pin) => pin.electricalType !== "passive") ?? pins[0]!,
      pins,
      label: pinLabel(part, pins),
    }));
  });
}

export function pinAnchors(
  pins: readonly LogicalPin[],
): Array<{ kind: "pin"; pinId: string }> {
  return pins.flatMap((entry) =>
    entry.pins.map((pin) => ({ kind: "pin" as const, pinId: pin.id })),
  );
}
