import { describe, expect, test } from "bun:test";
import {
  normalizeTolerance,
  parseComponentValue,
  parseMagnitude,
  passiveKindOf,
} from "../../../shared/domain/component-value";

const ohms = (text: string) => parseComponentValue(text, "resistor")?.baseValue ?? null;
const farads = (text: string) => parseComponentValue(text, "capacitor")?.baseValue ?? null;

describe("component values", () => {
  test.each([
    ["1m", 0.001],
    ["5mΩ", 0.005],
    ["5mohm", 0.005],
    ["10 mOhm", 0.01],
    ["0.005", 0.005],
    ["1M", 1e6],
    ["1Meg", 1e6],
    ["1MEG", 1e6],
    ["1MΩ", 1e6],
    ["1M\u2126", 1e6],
    ["10k", 1e4],
    ["10K", 1e4],
    ["4.7 k ohm", 4700],
    ["4,7k", 4700],
    ["4k7", 4700],
    ["2R2", 2.2],
    ["0R05", 0.05],
    ["R047", 0.047],
    ["2r2", 2.2],
    ["r047", 0.047],
    ["1M5", 1.5e6],
    ["10R", 10],
    ["0", 0],
  ])("%s is %f Ω", (text, expected) => {
    expect(ohms(text)).toBe(expected);
  });

  test.each([
    ["100n", 1e-7],
    ["0.1uF", 1e-7],
    ["0.1µF", 1e-7],
    ["0.1\u03bcF", 1e-7],
    ["100000pF", 1e-7],
    ["4n7", 4.7e-9],
    ["4µ7F", 4.7e-6],
    ["10UF", 1e-5],
    ["10mF", 0.01],
  ])("%s is %f F", (text, expected) => {
    expect(farads(text)).toBe(expected);
  });

  test("text that is no quantity of the part's kind is not read", () => {
    for (const text of ["", "DNP", "-5", "1,000", "10kB", "10k-100k", "4x10k", "2N3904", "1N4148W", "3V3", "100nF", "1 x 10k"])
      expect([text, ohms(text)]).toEqual([text, null]);
    for (const text of ["100", "104", "10k", "JST-PH-4", "1N4148W", "B4B-PH-K", "4R7"])
      expect([text, farads(text)]).toEqual([text, null]);
  });

  test("tolerance and rating stay text", () => {
    expect(parseComponentValue("100nF 50V X7R ±10%", "capacitor")).toMatchObject({
      text: "100nF 50V X7R ±10%",
      tolerance: "±10%",
      rating: "50V X7R",
    });
    expect(parseComponentValue("10k/1%/0.1W", "resistor")).toMatchObject({
      tolerance: "1%",
      rating: "0.1W",
    });
    expect(parseComponentValue("10uF +80/-20%", "capacitor")).toMatchObject({
      tolerance: null,
      rating: "+80 -20%",
    });
    expect(["±1 %", "1.0%", "1", "0,1%", "J"].map(normalizeTolerance)).toEqual([
      "1%", "1%", "1%", "0.1%", "J",
    ]);
  });

  test("only R, C and L parts carry a quantity", () => {
    expect(["R1", "C1", "L1", "RV1", "RN1", "CN1", "CR1", "LED1", "U1"].map((ref) => passiveKindOf(ref, ""))).toEqual([
      "resistor", "capacitor", "inductor", null, null, null, null, null, null,
    ]);
    expect(passiveKindOf("RS1", "Resistor")).toBe("resistor");
  });

  test("magnitudes for calculations take the unit asked for, and nothing else", () => {
    expect(["3V3", "3v3", "12VDC", "24Vdc", "5", "10mA", "5V max"].map((text) => parseMagnitude(text, "V"))).toEqual([
      3.3, 3.3, 12, 24, 5, null, null,
    ]);
    expect(["10mA", "20m", "0.02", "5V"].map((text) => parseMagnitude(text, "A"))).toEqual([0.01, 0.02, 0.02, null]);
  });
});
