import { describe, expect, test } from "bun:test";
import type { DesignerPin } from "../../../sdks/designer";
import { matchPins, type PinIdentity } from "../../../shared/domain/pin-match";
import { ercPin } from "./helpers/erc-fixtures";

type Spec = [number: string, name: string, type?: string];

/** Old pins as "number:name", each on the net given, new ones likewise; the result as "old>new". */
function match(was: Array<[...Spec, net: string | null]>, is: Spec[], asked?: Record<string, string>) {
  const old = was.map(([number, name, type, net]) => ({ pin: { ...ercPin(`old:${number}`, type ?? "passive", 0), number, name } as DesignerPin, net: net ?? null }));
  const next: PinIdentity[] = is.map(([number, name, electricalType = "passive"]) => ({ number, name, electricalType }));
  const result = matchPins(old.map(({ pin }) => pin), next, (id) => old.find(({ pin }) => pin.id === id)!.net, asked);
  return {
    pairs: old.flatMap(({ pin }) => { const found = result.matches.get(pin.id); return found ? [`${pin.number}>${found.pin.number} ${found.by}`] : []; }),
    missing: result.missing.map((pin) => pin.number), problem: result.problem,
  };
}

describe("matchPins", () => {
  test("a common name beats the number: a regulator in another package", () => {
    const sot23: Array<[...Spec, string | null]> = [["1", "IN", "power_in", "VIN"], ["2", "GND", "power_in", "GND"], ["3", "OUT", "power_out", "+3V3"]];
    expect(match(sot23, [["1", "GND", "power_in"], ["2", "OUT", "power_out"], ["3", "in", "power_in"]]))
      .toEqual({ pairs: ["1>3 name", "2>1 name", "3>2 name"], missing: [], problem: null });
  });

  test("names that only repeat the number leave it to the number", () => {
    expect(match([["1", "~", "passive", "A"], ["2", "Pin_2", "passive", "B"]], [["2", "2"], ["1", "1"]]).pairs).toEqual(["1>1 number", "2>2 number"]);
    expect(match([["3", "VDD", "power_in", "3V3"]], [["3", "VCC", "power_in"]]).pairs).toEqual(["3>3 number"]);
  });

  test("supply pins of one net may share a pin, pins of two nets may not", () => {
    const grounds: Array<[...Spec, string | null]> = [["1", "GND", "power_in", "GND"], ["2", "GND", "power_in", "GND"], ["3", "SIG", "input", "SIG"]];
    expect(match(grounds, [["2", "GND", "power_in"], ["3", "SIG"]])).toEqual({ pairs: ["1>2 name", "2>2 name", "3>3 name"], missing: [], problem: null });
    expect(match([["1", "GND", "power_in", "GND"], ["2", "GND", "power_in", "AGND"]], [["1", "GND", "power_in"], ["2", "VIN", "power_in"]]).missing).toEqual(["2"]);
  });

  test("a number does not put a pin on one that a name has taken, not even on the same net", () => {
    expect(match([["1", "IN", "power_in", "VIN"], ["3", "EN", "input", "VIN"]], [["3", "IN", "power_in"], ["4", "SHDN", "input"]])).toEqual({ pairs: ["1>3 name"], missing: ["3"], problem: null });
  });

  test("two inputs of one name are not interchangeable", () => {
    expect(match([["1", "+", "input", "A"]], [["3", "+", "input"], ["5", "+", "input"]])).toEqual({ pairs: [], missing: ["1"], problem: null });
    expect(match([["3", "+", "input", "A"], ["5", "+", "input", "B"]], [["5", "+", "input"], ["3", "+", "input"]]).pairs).toEqual(["3>3 name", "5>5 name"]);
  });

  test("only a connected pin can be missing, and a request settles it", () => {
    const was: Array<[...Spec, string | null]> = [["1", "EN", "input", "VIN"], ["2", "BYP", "passive", null]];
    const is: Spec[] = [["4", "SHDN", "input"], ["5", "OUT"]];
    expect(match(was, is)).toEqual({ pairs: [], missing: ["1"], problem: null });
    expect(match(was, is, { EN: "SHDN" })).toEqual({ pairs: ["1>4 request"], missing: [], problem: null });
    expect(match(was, is, { "9": "4" }).problem).toContain("no single pin 9; its pins: 1 (EN), 2 (BYP)");
    expect(match(was, is, { "1": "7" }).problem).toContain("no single pin 7; its pins: 4 (SHDN), 5 (OUT)");
    expect(match([["1", "A", "input", "X"], ["2", "B", "input", "Y"]], is, { "1": "4", "2": "4" }).problem).toContain("different nets");
  });
});
