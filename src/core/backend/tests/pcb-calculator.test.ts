/**
 * The kernels behind the `pcb_calculate` tool, against values from other sources.
 * Where a deviation is known it is in the test, so a change of formula shows.
 */
import { describe, expect, test } from "bun:test";
import {
  areaCurrentA,
  barrelAreaMm2,
  resistanceOhm,
  solveNetwork,
  trackCurrentA,
  trackRiseC,
  trackWidthMm,
  type Resistor,
} from "../../../shared/drc/conductor-current";
import { FAB_STACKUPS, lineInStackup } from "../../../shared/drc/fab-stackups";
import { requiredTraceWidthMm } from "../../../shared/drc/ipc2221-spacing";
import {
  LINE_FORMS,
  lineImpedance,
  widthForImpedance,
  type LineGeometry,
} from "../../../shared/drc/line-impedance";
import {
  dividers,
  RESISTOR_SERIES,
} from "../../../shared/drc/resistor-divider";
import { uncoveredTraces } from "../../../shared/pcb-connectivity/uncovered-traces";
import type { PcbTrace } from "../../../sdks/designer";
import fieldSolutions from "./fixtures/line-impedance-reference.json";

const MIL = 0.0254;
/** Both open calculators take 1 oz/ft² as 1.378 mil. */
const ONE_OZ = 1.378 * MIL;

function ohm(line: LineGeometry): number {
  const result = lineImpedance(line);
  if (!result.ok) throw new Error(result.reason);
  return result.ohm;
}

describe("line impedance", () => {
  test("every form stays within its stated error of the field solution", () => {
    const worst = new Map<string, number>();
    for (const { fieldOhm, coverEr: _coverEr, ...line } of fieldSolutions) {
      const result = lineImpedance(line as LineGeometry);
      if (!result.ok) throw new Error(result.reason);
      const deviation = Math.abs(100 * (result.ohm / fieldOhm - 1));
      expect(deviation).toBeLessThanOrEqual(
        LINE_FORMS[result.form].errorPercent,
      );
      worst.set(result.form, Math.max(worst.get(result.form) ?? 0, deviation));
    }
    // The extremes of all cross-sections that were solved are in the file, so the stated error is no guess.
    expect(Object.keys(LINE_FORMS).every((form) => worst.has(form))).toBe(true);
    for (const [form, deviation] of worst) {
      expect(
        LINE_FORMS[form as keyof typeof LINE_FORMS].errorPercent - deviation,
      ).toBeLessThan(0.5);
    }
  });

  test("microstrip is the Hammerstad-Jensen model of scikit-rf 2.3.0", () => {
    // MLine(model "hammerstadjensen", disp none), run on 2026-12-24.
    const line = (
      widthMm: number,
      heightMm: number,
      copperMm: number,
      er: number,
    ) => ohm({ kind: "microstrip", widthMm, heightMm, copperMm, er });
    expect(line(0.3556, 0.2032, 0.03556, 4.4)).toBeCloseTo(50.20324348, 6);
    expect(line(0.35, 0.2104, 0.035, 4.4)).toBeCloseTo(51.71111403, 6);
    expect(line(1, 1, 0.05, 10)).toBeCloseTo(47.7281298, 6);
    // KiCad a4429efd takes Atwater's thickness instead: 50.936898, 1.5 % above. The field solution is 50.21445.
    expect(50.936898 / line(0.3556, 0.2032, 0.03556, 4.4) - 1).toBeCloseTo(
      0.0146,
      4,
    );
  });

  test("tracks midway between planes agree with Cohn's exact values at zero thickness", () => {
    const base = { kind: "stripline", copperMm: 0, er: 4.3 } as const;
    // Z0 = 30 pi / sqrt(er) * K(k') / K(k), k = tanh(pi w / 2b), evaluated with scipy. Wheeler's form is within 0.3 %.
    for (const [widthMm, exact] of [
      [0.1, 73.797268],
      [0.2, 54.419774],
      [0.5, 31.516317],
    ] as const) {
      expect(
        Math.abs(
          ohm({ ...base, widthMm, heightMm: 0.25, farHeightMm: 0.25 }) / exact -
            1,
        ),
      ).toBeLessThan(0.003);
    }
    // Odd mode, w = s = 8 mil, b = 20 mil: 48.475836 ohm. KiCad a4429efd gives 48.8614.
    expect(
      ohm({
        ...base,
        widthMm: 0.2032,
        gapMm: 0.2032,
        heightMm: 0.254,
        farHeightMm: 0.254,
      }),
    ).toBeCloseTo(2 * 48.475836, 3);
  });

  test("solves the width and refuses what the formula does not reach", () => {
    const line = {
      kind: "microstrip",
      heightMm: 0.2104,
      copperMm: 0.035,
      er: 4.4,
    } as const;
    const solved = widthForImpedance(line, 50);
    expect(solved.ok && ohm({ ...line, widthMm: solved.widthMm })).toBeCloseTo(
      50,
      4,
    );
    const pair = widthForImpedance({ ...line, gapMm: 0.2 }, 100);
    expect(
      pair.ok && ohm({ ...line, gapMm: 0.2, widthMm: pair.widthMm }),
    ).toBeCloseTo(100, 4);
    expect(widthForImpedance(line, 500)).toMatchObject({
      ok: false,
      form: "microstrip",
      reason: expect.stringMatching(/^the formula reaches .* ohm here/),
    });
    expect(lineImpedance({ ...line, widthMm: 3 })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("from 0.1 to 10 times"),
    });
    expect(lineImpedance({ ...line, widthMm: 0.3, er: 20 }).ok).toBe(false);
    // Off by 8.5 % with a mask of er 3.8 on such a laminate, and by 11.5 % where it fills the gap.
    expect(
      lineImpedance({ ...line, widthMm: 0.3, coverMm: 0.02, er: 6.5 }).ok,
    ).toBe(false);
    const coveredPair = { ...line, widthMm: 0.15, gapMm: 0.12, er: 3.5 };
    expect(lineImpedance({ ...coveredPair, coverMm: 0.03 }).ok).toBe(true);
    expect(lineImpedance({ ...coveredPair, coverMm: 0.04 })).toMatchObject({
      ok: false,
      reason: "the cover is more than 0.25 times the gap, so it fills the gap",
    });
    expect(lineImpedance({ ...line, widthMm: Number.NaN }).ok).toBe(false);
  });

  test("a stackup gives a track its planes", () => {
    const stackup = FAB_STACKUPS["JLC04161H-7628"]!;
    // The layers add up to the 1.6 mm board with its tolerance of 10 %.
    expect(
      [...stackup.copper, ...stackup.dielectric].reduce(
        (sum, { mm }) => sum + mm,
        0,
      ),
    ).toBeCloseTo(1.5862, 4);
    expect(lineInStackup(stackup, "F.Cu")).toEqual({
      line: { kind: "microstrip", heightMm: 0.2104, copperMm: 0.035, er: 4.4 },
      planes: ["In1.Cu"],
    });
    expect(lineInStackup(stackup, "In2.Cu")).toEqual({
      line: {
        kind: "stripline",
        heightMm: 0.2104,
        farHeightMm: 1.065,
        copperMm: 0.0152,
        er: 4.4,
      },
      planes: ["B.Cu", "In1.Cu"],
      farEr: 4.43,
    });
    expect(lineInStackup(stackup, "In3.Cu")).toBeNull();
  });
});

describe("current", () => {
  const outer = { copperMm: ONE_OZ, inner: false };
  const inner = { copperMm: ONE_OZ, inner: true };

  test("IPC-2221 shares its constants with the DRC and inverts them", () => {
    for (const copper of [outer, inner]) {
      const width = trackWidthMm("IPC-2221", copper, 2, 10);
      expect(width).toBeCloseTo(
        requiredTraceWidthMm(2, 10, 1, copper.inner),
        12,
      );
      expect(trackCurrentA("IPC-2221", copper, width, 10)).toBeCloseTo(2, 9);
      expect(trackRiseC("IPC-2221", copper, 2, width)).toBeCloseTo(10, 9);
    }
    // pcb-toolkit 0.1.5, from Saturn PCB Toolkit: 100 square mil at 10 C carry 3.73 A outside and 1.86 A inside.
    const area = 100 * MIL ** 2;
    expect(Math.abs(areaCurrentA(area, 10, false) / 3.73 - 1)).toBeLessThan(
      0.005,
    );
    expect(Math.abs(areaCurrentA(area, 10, true) / 1.86 - 1)).toBeLessThan(
      0.005,
    );
  });

  test("IPC-2152 repeats the test values of KiCad", () => {
    // KiCad qa/tests/pcb_calculator, commit 7f558e27: 20 mil at 10 C.
    const width = 20 * MIL;
    expect(trackCurrentA("IPC-2152", outer, width, 10)).toBeCloseTo(
      1.4164291025677085,
      9,
    );
    expect(trackCurrentA("IPC-2152", inner, width, 10)).toBeCloseTo(
      1.513124408404138,
      9,
    );
    expect(
      trackCurrentA(
        "IPC-2152",
        { copperMm: 2 * ONE_OZ, inner: true },
        width,
        10,
      ),
    ).toBeCloseTo(2.208736063285966, 9);
    for (const copper of [outer, inner]) {
      expect(
        trackWidthMm(
          "IPC-2152",
          copper,
          trackCurrentA("IPC-2152", copper, width, 10),
          10,
        ),
      ).toBeCloseTo(width, 9);
      expect(
        trackRiseC(
          "IPC-2152",
          copper,
          trackCurrentA("IPC-2152", copper, width, 10),
          width,
        ),
      ).toBeCloseTo(10, 9);
    }
  });

  test("IPC-2221 is the cautious one inside, not outside", () => {
    for (const widthMm of [0.1, 0.5, 2, 10])
      for (const riseC of [10, 40])
        for (const oz of [0.5, 1, 2]) {
          const copper = { copperMm: oz * ONE_OZ, inner: true };
          expect(
            trackCurrentA("IPC-2221", copper, widthMm, riseC),
          ).toBeLessThan(trackCurrentA("IPC-2152", copper, widthMm, riseC));
        }
    expect(trackCurrentA("IPC-2221", outer, 5, 10)).toBeGreaterThan(
      1.4 * trackCurrentA("IPC-2152", outer, 5, 10),
    );
  });

  test("a via barrel, as the calculator of KiCad has it", () => {
    // 0.4 mm hole, 0.035 mm plating, 1.6 mm long, 10 C: KiCad's formulas with 1.72e-8 ohm m.
    const area = barrelAreaMm2(0.4, 0.035);
    expect(area).toBeCloseTo(Math.PI * 0.435 * 0.035, 12);
    expect(areaCurrentA(area, 10, false)).toBeCloseTo(2.9993, 4);
    expect(resistanceOhm(1.6, area, 20) / ((1.72e-5 * 1.6) / area)).toBeCloseTo(
      1.724 / 1.72,
      9,
    );
    // 0.393 % per degree.
    expect(
      resistanceOhm(1.6, area, 120) / resistanceOhm(1.6, area, 20),
    ).toBeCloseTo(1.393, 9);
  });
});

describe("a network of tracks and vias", () => {
  test("splits the current between ways side by side", () => {
    // 1 ohm, then 2 ohm beside 2 + 1 ohm with a load in between.
    const drops = solveNetwork(
      [
        { u: 0, v: 1, ohm: 1 },
        { u: 1, v: 2, ohm: 2 },
        { u: 1, v: 3, ohm: 2 },
        { u: 3, v: 2, ohm: 1 },
        { u: 8, v: 9, ohm: 1 },
      ],
      0,
      new Map([
        [2, 1],
        [3, 0.5],
      ]),
    );
    // Node 1: 1.5 V. Loop: i to 2 direct, 1.5 - i by 3: 2i = 2(1.5 - i) + (1 - i), i = 0.8.
    expect(drops.get(1)).toBeCloseTo(1.5, 12);
    expect(drops.get(2)).toBeCloseTo(3.1, 12);
    expect(drops.get(3)).toBeCloseTo(2.9, 12);
    expect(drops.has(9)).toBe(false);
  });

  test("keeps the laws of Kirchhoff in a large mesh", () => {
    const size = 30;
    const mesh: Resistor[] = [];
    for (let x = 0; x < size; x += 1)
      for (let y = 0; y < size; y += 1) {
        const node = x * size + y;
        if (x + 1 < size)
          mesh.push({ u: node, v: node + size, ohm: 1 + ((node * 7) % 5) });
        if (y + 1 < size)
          mesh.push({ u: node, v: node + 1, ohm: 1 + ((node * 3) % 4) });
      }
    const loads = new Map([
      [size * size - 1, 2],
      [437, 1],
      [29, 0.25],
    ]);
    const drops = solveNetwork(mesh, 0, loads);
    const inflow = new Map<number, number>();
    for (const { u, v, ohm: r } of mesh) {
      const current = (drops.get(v)! - drops.get(u)!) / r;
      inflow.set(v, (inflow.get(v) ?? 0) + current);
      inflow.set(u, (inflow.get(u) ?? 0) - current);
    }
    for (const [node, current] of inflow)
      expect(current).toBeCloseTo(
        node === 0 ? -3.25 : (loads.get(node) ?? 0),
        9,
      );
  });
});

describe("copper that was laid more than once", () => {
  const trace = (
    id: string,
    widthMm: number,
    points: Array<[number, number]>,
    over: Partial<PcbTrace> = {},
  ): PcbTrace => ({
    id,
    netId: "n",
    netClassId: "default",
    layer: "F.Cu",
    widthMm,
    pointsNm: points.map(([x, y]) => ({ x: x * 1e6, y: y * 1e6 })),
    segmentMode: "manhattan-45",
    ...over,
  });
  const left = (...traces: PcbTrace[]) =>
    uncoveredTraces(traces).map(({ id, pointsNm }) => [
      id,
      ...pointsNm.map(({ x, y }) => [x / 1e6, y / 1e6]),
    ]);

  test("counts once", () => {
    const main = trace("a", 0.5, [
      [0, 0],
      [10, 0],
      [10, 5],
    ]);
    const once = ["a", [0, 0], [10, 0], [10, 5]];
    expect(left(main, { ...main, id: "b" })).toEqual([once]);
    // Backwards, narrower, listed first.
    expect(
      left(
        trace("b", 0.2, [
          [10, 5],
          [10, 0],
          [0, 0],
        ]),
        main,
      ),
    ).toEqual([once]);
    // What leaves the other track stays, and so does what comes back to it.
    expect(
      left(
        main,
        trace("b", 0.5, [
          [-3, 0],
          [6, 0],
          [8, 2],
        ]),
      ),
    ).toEqual([
      once,
      ["b#0", [-3, 0], [expect.closeTo(0, 5), 0]],
      ["b#1", [expect.closeTo(6, 5), expect.closeTo(0, 5)], [8, 2]],
    ]);
    // A track that turns back on itself.
    expect(
      left(
        trace("c", 0.5, [
          [0, 0],
          [10, 0],
          [4, 0],
        ]),
      ),
    ).toEqual([["c#0", [0, 0], [10, 0]]]);
  });

  test("leaves joints, crossings, neighbours and other nets alone", () => {
    const main = trace("a", 0.5, [
      [0, 0],
      [10, 0],
    ]);
    const others = [
      trace("cross", 0.5, [
        [5, -5],
        [5, 5],
      ]),
      trace("joint", 0.4, [
        [2, 0],
        [2, 5],
      ]),
      trace("beside", 0.5, [
        [0, 0.2],
        [10, 0.2],
      ]),
      trace(
        "below",
        0.5,
        [
          [0, 0],
          [10, 0],
        ],
        { layer: "B.Cu" },
      ),
      trace(
        "foreign",
        0.5,
        [
          [0, 0],
          [10, 0],
        ],
        { netId: "m" },
      ),
    ];
    expect(uncoveredTraces([main, ...others])).toEqual([main, ...others]);
  });
});

describe("resistors for a divider", () => {
  test("E96 is the list of the standard, irregular nowhere", () => {
    // Every second value of the E192 table in KiCad pcb_calculator/eseries.cpp, commit a4429efd.
    expect(RESISTOR_SERIES.E96.join(" ")).toBe(
      "100 102 105 107 110 113 115 118 121 124 127 130 133 137 140 143 147 150 154 158 162 165 169 174 178 182 187 191 196 200 205 210 215 221 226 232 237 243 249 255 261 267 274 280 287 294 301 309 316 324 332 340 348 357 365 374 383 392 402 412 422 432 442 453 464 475 487 499 511 523 536 549 562 576 590 604 619 634 649 665 681 698 715 732 750 768 787 806 825 845 866 887 909 931 953 976",
    );
  });

  test("finds the best pair, by trying all of them", () => {
    for (const series of ["E24", "E96"] as const)
      for (const [high, tap, total] of [
        [3.3, 0.8, 100e3],
        [12, 2.5, 20e3],
        [5, 4.9, 47e3],
      ] as const) {
        const [best] = dividers(high, tap, total, series, true, 1);
        let least = Infinity;
        const values = [-2, -1, 0, 1, 2, 3, 4].flatMap((decade) =>
          RESISTOR_SERIES[series].map((digits) => digits * 10 ** decade),
        );
        for (const top of values)
          for (const bottom of values) {
            if (top + bottom >= total / 2 && top + bottom <= total * 2)
              least = Math.min(
                least,
                Math.abs((tap * (top + bottom)) / bottom / high - 1),
              );
          }
        expect(Math.abs(best!.errorPercent)).toBeCloseTo(100 * least, 9);
        expect(tap * (1 + best!.topOhm / best!.bottomOhm)).toBeCloseTo(
          high * (1 + best!.errorPercent / 100),
          9,
        );
      }
  });

  test("ends for values no resistor has", () => {
    expect(dividers(10, 9, 1e308, "E24", false, 1)).toEqual([]);
    expect(dividers(1e300, 1e-300, 1e4, "E24", false, 1)).toEqual([]);
  });

  test("the error of a divider is that of the tap", () => {
    const [best] = dividers(5, 2.5, 20e3, "E24", false, 1);
    expect(best).toEqual({
      topOhm: 10_000,
      bottomOhm: 10_000,
      errorPercent: 0,
    });
  });
});
