import { describe, expect, test } from "bun:test";
import {
  buildBomCsv,
  buildBomProjection,
  buildJlcBomCsv,
} from "../../../modules/designer/backend/export/bom/writer";
import type {
  BomOverride,
  DesignerPcbProjection,
  DesignerSchematicProjection,
} from "../../../sdks/designer/types";

interface Part {
  ref: string;
  value?: string;
  footprint?: string;
  symbol?: string;
  component?: string;
  side?: "F.Cu" | "B.Cu";
  props?: Record<string, unknown>;
}

function design(parts: Part[]): [DesignerPcbProjection, DesignerSchematicProjection] {
  const pcb = {
    designId: "d",
    revision: 1,
    placements: parts.map((part) => ({
      id: `placement-${part.ref}`,
      partId: part.ref,
      componentId: part.component ?? "component",
      reference: part.ref,
      layer: part.side ?? "F.Cu",
      footprint: { name: part.footprint ?? "0603" },
    })),
  };
  const schematic = {
    designId: "d",
    revision: 1,
    parts: parts.map((part) => ({
      id: part.ref,
      componentId: part.component ?? "component",
      reference: part.ref,
      value: part.value ?? "",
      symbol: { name: part.symbol ?? "" },
      footprint: { name: part.footprint ?? "0603" },
      propertiesJson: part.props ?? {},
    })),
  };
  return [
    pcb as unknown as DesignerPcbProjection,
    schematic as unknown as DesignerSchematicProjection,
  ];
}

const lines = (parts: Part[]) =>
  buildBomProjection(...design(parts)).rows.map((row) => [row.refdesList, row.value]);

describe("BOM lines", () => {
  test("parts without a value are listed by component and never share a line", () => {
    const parts = [
      { ref: "Q1", component: "nmos", symbol: "NMOS Transistor", footprint: "SOT-23" },
      { ref: "Q2", component: "npn", symbol: "NPN Transistor", footprint: "SOT-23" },
      { ref: "Q3", component: "pnp", symbol: "PNP Transistor", footprint: "SOT-23" },
      { ref: "Q4", component: "nmos", symbol: "NMOS Transistor", footprint: "SOT-23" },
    ];
    expect(lines(parts)).toEqual([
      ["Q1,Q4", "NMOS Transistor"],
      ["Q2", "NPN Transistor"],
      ["Q3", "PNP Transistor"],
    ]);
    const { rows } = buildBomProjection(...design(parts));
    expect(rows[1]!.warnings).toContain("Q2: missing value, listed as NPN Transistor");
    expect(buildJlcBomCsv(rows)).toContain('NMOS Transistor,"Q1,Q4",SOT-23,,2');
  });

  test("two components that share a symbol stay apart; one part number joins them", () => {
    const opamp = (ref: string, component: string, mpn?: string) => ({
      ref, component, symbol: "Dual op-amp", footprint: "SOIC-8",
      props: mpn ? { manufacturerPartNumber: mpn } : {},
    });
    expect(lines([opamp("U1", "lm358"), opamp("U2", "tl072")])).toHaveLength(2);
    expect(lines([opamp("U1", "lm358", "LM358DR"), opamp("U2", "lm358-copy", "LM358DR")])).toHaveLength(1);
  });

  test("board-only parts of different components stay apart", () => {
    const [pcb] = design([
      { ref: "Q1", component: "nmos" },
      { ref: "Q2", component: "pnp" },
      { ref: "Q3", component: "pnp" },
    ]);
    expect(buildBomProjection(pcb, null).rows.map((row) => row.refdesList)).toEqual(["Q1", "Q2,Q3"]);
  });

  test("one value written differently is one line", () => {
    expect(
      lines([
        { ref: "C1", value: "10µF" },
        { ref: "C2", value: "10uF" },
        { ref: "C3", value: "100nF" },
        { ref: "C4", value: "0.1uF" },
        { ref: "C5", value: "100n" },
        { ref: "R1", value: "4.7k" },
        { ref: "R2", value: "4k7" },
        { ref: "R3", value: "4700Ω" },
      ]),
    ).toEqual([
      ["C1,C2", "10µF"],
      ["C3,C4,C5", "100nF"],
      ["R1,R2,R3", "4.7k"],
    ]);
  });

  test("different values, ratings and kinds never merge", () => {
    const apart = [
      { ref: "C1", value: "100nF 50V" },
      { ref: "C2", value: "100nF 16V" },
      { ref: "C3", value: "100nF" },
      { ref: "R1", value: "5mΩ" },
      { ref: "R2", value: "5MΩ" },
      { ref: "R3", value: "10k log" },
      { ref: "R4", value: "10k lin" },
      { ref: "U1", value: "4k7" },
      { ref: "U2", value: "4.7k" },
    ];
    expect(lines(apart)).toHaveLength(apart.length);
  });

  test("a bare number on parts of an unknown kind goes by the symbol", () => {
    const part = (ref: string, value: string, symbol: string) => ({ ref, value, symbol, component: ref });
    expect(
      lines([
        part("Cp1", "100u", "C"),
        part("Cs1", "100u", "C"),
        part("Lp1", "100u", "L"),
        part("D1", "1N4148", "D"),
        part("D2", "1N4148", "D_Small"),
      ]),
    ).toEqual([["Cp1,Cs1", "100u"], ["D1,D2", "1N4148"], ["Lp1", "100u"]]);
  });

  const resistor = (ref: string, tolerance: string, props: Record<string, unknown> = {}) => ({
    ref,
    value: "10kΩ",
    props: { valueStructured: { kind: "resistor", tolerance }, ...props },
  });

  test("a different tolerance is a different line and is printed", () => {
    expect(
      lines([
        resistor("R1", "0.1%"),
        resistor("R2", "5%"),
        resistor("R3", "±5 %"),
        { ref: "R4", value: "10k 5%" },
        { ref: "R5", value: "10kΩ" },
      ]),
    ).toEqual([
      ["R1", "10kΩ 0.1%"],
      ["R2,R3,R4", "10kΩ 5%"],
      ["R5", "10kΩ"],
    ]);
  });

  test("an equal part number is one line whatever tolerance was noted", () => {
    const mpn = { manufacturerPartNumber: "RC0603FR-0710KL" };
    expect(lines([resistor("R1", "1%", mpn), resistor("R2", "", mpn)])).toHaveLength(1);
  });

  test("the cost adds up each part's own price", () => {
    const priced = (unitPrice: number, currency = "USD") => ({ unitPrice, currency });
    const cost = (parts: Part[]) => buildBomProjection(...design(parts)).summary.estimatedCost;
    expect(cost([resistor("R1", "0.1%", priced(0.01)), resistor("R2", "5%", priced(0.5))])).toBeCloseTo(0.51);
    expect(cost([resistor("R1", "1%", priced(0.5)), resistor("R2", "1%", priced(0.01))])).toBeCloseTo(0.51);
    // The editor prices one part of a line, so the price counts for all of them.
    expect(cost([resistor("R1", "1%", priced(0.5)), resistor("R2", "1%")])).toBe(1);
    expect(cost([resistor("R1", "1%"), resistor("R2", "1%", priced(0.5))])).toBeNull();
    // The part edited is the first reference, wherever it stands in the schematic.
    expect(cost([resistor("R10", "1%"), resistor("R2", "1%", priced(0.5))])).toBe(1);
    expect(cost([resistor("R1", "1%", priced(0.5)), resistor("R2", "1%", priced(0.5, "EUR"))])).toBeNull();
  });

  test("a line with parts on both sides says mixed, and each part keeps its own side", () => {
    const parts: Part[] = [
      { ref: "R1", value: "10k" },
      { ref: "R2", value: "10k", side: "B.Cu" },
      { ref: "R10", value: "10k" },
    ];
    const row = buildBomProjection(...design(parts)).rows[0]!;
    expect(row.assemblySide).toBe("mixed");
    expect(row.refs.map((ref) => ref.differs)).toEqual([
      { assemblySide: "top" }, { assemblySide: "bottom" }, { assemblySide: "top" },
    ]);
    expect(buildBomCsv(...design(parts))).toContain('10k,"R1,R2,R10",0603,,,,3,no,mixed,,,');

    const override = { partId: "R2", refdes: "R2", assemblySide: "top", dnp: false } as BomOverride;
    const same = buildBomProjection(...design(parts), [override]).rows[0]!;
    expect(same.assemblySide).toBe("top");
    expect(same.refs.map((ref) => ref.differs)).toEqual([undefined, undefined, undefined]);
  });
});
