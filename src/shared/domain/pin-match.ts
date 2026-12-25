import type { DesignerPin } from "../../sdks/designer/types";

/** Enough of a pin to say which one it is: a library pin or a placed one. */
export interface PinIdentity {
  number: string | null;
  name: string;
  electricalType: string;
}

export interface PinMatches<New> {
  /** Old pin id to the pin that takes over, and what that was decided by. */
  matches: Map<string, { pin: New; by: "request" | "name" | "number" }>;
  /** Connected pins nothing takes over from. */
  missing: DesignerPin[];
  /** A request that names a pin neither side has, or that two pins share; null when fine. */
  problem: string | null;
}

export function pinLabel({ number, name }: Pick<PinIdentity, "number" | "name">): string {
  return number && name && name !== number ? `${number} (${name})` : number ?? name;
}

const fold = (text: string | null) => (text ?? "").trim().toLowerCase();

/** "1", "~" and "Pin_1" only repeat the number. */
function telling(pin: PinIdentity): boolean {
  const name = fold(pin.name);
  return name !== "" && name !== "~" && name !== fold(pin.number) && name !== `pin_${fold(pin.number)}`;
}

function find<Pin extends PinIdentity>(pins: readonly Pin[], wanted: string): Pin | null {
  const key = fold(wanted);
  const byNumber = pins.find((pin) => fold(pin.number) === key);
  if (byNumber) return byNumber;
  const named = pins.filter((pin) => fold(pin.name) === key);
  return named.length === 1 ? named[0]! : null;
}

/**
 * Which pin of a new component takes over from each pin of a placed one.
 *
 * A name says what a pin does and a number only where it sits, so a name both
 * components know wins: pin 2 is GND in one regulator package and OUT in the
 * next. Without a common name the number decides, if that pin is still free.
 * Pins of one name and net may end up on one pin (three GND pins, then one);
 * pins of different nets never do.
 */
export function matchPins<New extends PinIdentity>(
  was: readonly DesignerPin[],
  is: readonly New[],
  netOf: (pinId: string) => string | null,
  asked: Readonly<Record<string, string>> = {},
): PinMatches<New> {
  const matches: PinMatches<New>["matches"] = new Map();
  const takenBy = new Map<New, DesignerPin>();
  const fits = (from: DesignerPin, to: New) => {
    const holder = takenBy.get(to);
    return !holder || (netOf(from.id) !== null && netOf(from.id) === netOf(holder.id));
  };
  const take = (from: DesignerPin, pin: New, by: "request" | "name" | "number") => {
    if (!takenBy.has(pin)) takenBy.set(pin, from);
    matches.set(from.id, { pin, by });
  };
  const failed = (problem: string) => ({ matches, missing: [], problem });

  for (const [fromName, toName] of Object.entries(asked)) {
    const from = find(was, fromName);
    if (!from) return failed(`the placed component has no single pin ${fromName}; its pins: ${was.map(pinLabel).join(", ")}`);
    const to = find(is, toName);
    if (!to) return failed(`the new component has no single pin ${toName}; its pins: ${is.map(pinLabel).join(", ")}`);
    if (!fits(from, to)) return failed(`pins ${pinLabel(takenBy.get(to)!)} and ${pinLabel(from)} are on different nets and cannot both become ${pinLabel(to)}`);
    take(from, to, "request");
  }

  const sameName = (pin: DesignerPin) => telling(pin) ? is.filter((item) => telling(item) && fold(item.name) === fold(pin.name)) : [];
  const sameNumber = (pin: PinIdentity) => (item: PinIdentity) => pin.number !== null && fold(item.number) === fold(pin.number);
  // Pins that did not change at all first, so that no other pin takes their place; then the connected ones.
  for (const pin of was) {
    const same = matches.has(pin.id) ? undefined : sameName(pin).find(sameNumber(pin));
    if (same && !takenBy.has(same)) take(pin, same, "name");
  }
  for (const pin of [...was].sort((a, b) => Number(netOf(a.id) === null) - Number(netOf(b.id) === null))) {
    if (matches.has(pin.id)) continue;
    const named = sameName(pin);
    // Two inputs named "+" are not interchangeable; several supply pins of one name are.
    const choices = named.length === 1 || named.every((item) => item.electricalType.startsWith("power"))
      ? named : [];
    const to = named.length
      ? choices.find((item) => !takenBy.has(item)) ?? choices.find((item) => fits(pin, item))
      : is.find((item) => sameNumber(pin)(item) && !takenBy.has(item));
    if (to) take(pin, to, named.length ? "name" : "number");
  }
  return { matches, missing: was.filter((pin) => netOf(pin.id) !== null && !matches.has(pin.id)), problem: null };
}
