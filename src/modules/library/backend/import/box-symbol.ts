import { BODY_STROKE_MM, KLC_TEXT_SIZE_MM, PIN_NAME_GAP_MM } from "../../../../shared/rendering";
import type { SymbolRenderSource } from "../../../../shared/rendering/types";
import type { LibraryComponentPinInput, LibrarySymbolSide } from "../../../../sdks/library";

/** Pin pitch and shortest pin of the KiCad library convention (KLC S4.1), which the schematic grid follows. */
const PITCH_MM = 2.54;
/** Width of a letter in units of its height, as the preview builder estimates it. */
const GLYPH_ASPECT = 0.62;

const OUTPUTS = new Set(["output", "power_out", "tri_state", "open_collector", "open_emitter"]);
const INPUTS = new Set(["input", "power_in"]);
const SIDES: readonly LibrarySymbolSide[] = ["left", "right", "top", "bottom"];

type Slot = LibraryComponentPinInput | null;

/** Inputs go left and outputs right; the others fill the left half first, in the order given. */
function sideOf(pins: readonly LibraryComponentPinInput[]): Map<LibraryComponentPinInput, LibrarySymbolSide> {
  const sides = new Map<LibraryComponentPinInput, LibrarySymbolSide>();
  for (const pin of pins) {
    const side = pin.side ?? (INPUTS.has(pin.electricalType) ? "left" : OUTPUTS.has(pin.electricalType) ? "right" : null);
    if (side) sides.set(pin, side);
  }
  let left = [...sides.values()].filter((side) => side === "left").length;
  for (const pin of pins) {
    if (sides.has(pin)) continue;
    sides.set(pin, left < pins.length / 2 ? "left" : "right");
    if (sides.get(pin) === "left") left += 1;
  }
  return sides;
}

/** One empty place between two groups of pins. */
function withGaps(pins: readonly LibraryComponentPinInput[]): Slot[] {
  return pins.flatMap((pin, index) => (index > 0 && pin.group !== pins[index - 1]!.group ? [null, pin] : [pin]));
}

const onGrid = (mm: number) => Math.ceil(mm / PITCH_MM) * PITCH_MM;

/** The usual rectangle with pins around it, as a person draws an IC in the symbol editor. */
export function boxSymbol(name: string, referencePrefix: string, pins: readonly LibraryComponentPinInput[]): SymbolRenderSource {
  const sides = sideOf(pins);
  const slots = Object.fromEntries(SIDES.map((side) => [side, withGaps(pins.filter((pin) => sides.get(pin) === side))])) as Record<LibrarySymbolSide, Slot[]>;
  /** Room the names of a side take, measured inwards from the outline. */
  const names = (side: LibrarySymbolSide) => slots[side].length
    ? Math.max(...slots[side].map((pin) => pin?.name.length ?? 0)) * KLC_TEXT_SIZE_MM * GLYPH_ASPECT + PIN_NAME_GAP_MM : 0;
  const reach = (count: number) => Math.floor(count / 2) * PITCH_MM;
  const halfWidth = Math.max(2 * PITCH_MM, onGrid((names("left") + names("right") + KLC_TEXT_SIZE_MM) / 2),
    ...(["top", "bottom"] as const).map((side) => reach(slots[side].length) + PITCH_MM));
  const rows = Math.max(slots.left.length, slots.right.length);
  const top = reach(rows) + PITCH_MM + onGrid(names("top"));
  const bottom = reach(rows) - rows * PITCH_MM - onGrid(names("bottom"));
  // Every number has room beside its pin, "A1B12" too.
  const length = Math.max(PITCH_MM, onGrid(Math.max(...pins.map((pin) => pin.number.length)) * KLC_TEXT_SIZE_MM * GLYPH_ASPECT));
  const place: Record<LibrarySymbolSide, (index: number) => { x: number; y: number; rotationDeg: number }> = {
    left: (index) => ({ x: -halfWidth - length, y: reach(rows) - index * PITCH_MM, rotationDeg: 0 }),
    right: (index) => ({ x: halfWidth + length, y: reach(rows) - index * PITCH_MM, rotationDeg: 180 }),
    top: (index) => ({ x: index * PITCH_MM - reach(slots.top.length), y: top + length, rotationDeg: 270 }),
    bottom: (index) => ({ x: index * PITCH_MM - reach(slots.bottom.length), y: bottom - length, rotationDeg: 90 }),
  };
  const mm = (value: number) => Math.round(value * 100) / 100 + 0;
  return {
    name, unitCount: 1, referenceText: `${referencePrefix}?`, valueText: name, warnings: [],
    graphics: [{ unit: 1, graphic: { kind: "rect", x: mm(-halfWidth), y: mm(bottom), width: mm(2 * halfWidth), height: mm(top - bottom), fill: "none", strokeWidthMm: BODY_STROKE_MM } }],
    pins: pins.map((pin) => {
      const side = sides.get(pin)!;
      const { x, y, rotationDeg } = place[side](slots[side].indexOf(pin));
      return { id: `pin-${pin.number}`, name: pin.name, number: pin.number, electricalType: pin.electricalType, positionMm: { x: mm(x), y: mm(y) }, lengthMm: length, rotationDeg, unit: 1, hidden: false };
    }),
  };
}
