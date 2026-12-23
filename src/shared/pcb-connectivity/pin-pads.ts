// Which footprint pads a schematic pin lands on. The ONE rule for pairing pins
// with pads: net correlation, the footprint refresh check and the net-identity
// migration all read it, so they can never disagree about a part.

import type { LibraryPinMapEntry } from "../../sdks/library";

export type PinPadMap =
  | readonly Pick<LibraryPinMapEntry, "pinNumber" | "padNumber">[]
  | null
  | undefined;

/**
 * Returns a lookup from pin number to its pad numbers (trimmed, in map order).
 *
 * One pin can own several pads: a SOT-223 regulator joins its output lead and
 * its tab, so pin 2 maps to pads 2 and 4 and both must carry the output net.
 *
 * A pin the map does not list falls back to the pad with the same number,
 * because stored maps can be partial (a two-pin default is written for packages
 * that ship without one). The fallback never takes a pad the map gives to
 * another pin: in a swapped map (1 to 2 only) pad 2 belongs to pin 1.
 */
export function pinPadResolver(
  pinMap: PinPadMap,
): (pinNumber: string) => readonly string[] {
  const padsByPin = new Map<string, string[]>();
  const mappedPads = new Set<string>();
  for (const entry of pinMap ?? []) {
    const pin = entry.pinNumber.trim();
    const pad = entry.padNumber.trim();
    if (pin === "" || pad === "") continue;
    const pads = padsByPin.get(pin) ?? [];
    if (!pads.includes(pad)) pads.push(pad);
    padsByPin.set(pin, pads);
    mappedPads.add(pad);
  }
  return (pinNumber) => {
    const pin = pinNumber.trim();
    if (pin === "") return [];
    return padsByPin.get(pin) ?? (mappedPads.has(pin) ? [] : [pin]);
  };
}
