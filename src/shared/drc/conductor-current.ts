/**
 * What a copper conductor carries, and what it costs: current against temperature
 * rise for a track and a via barrel, DC resistance, and the voltage in a network
 * of tracks and vias.
 *
 * TWO SOURCES FOR CURRENT, never mixed:
 *   - `IPC-2221`: the formula and constants of `ipc2221-spacing.ts`, which the DRC
 *     uses. Its limits (35 A outside, 17.5 A inside, 100 °C, 400 mil) are those
 *     KiCad 8 states with it (`pcb_calculator/tracks_width_versus_current_formula.md`,
 *     commit `942661fc10e172febf9d9990de2471d4b1020618`).
 *   - `IPC-2152`: the fit dT = K·I^a·W^b·Th^c (mil, A, °C) of D. G. Brooks and
 *     J. Adam, "Trace Currents and Temperatures Revisited", 2015, Table 3-1, as
 *     transcribed in KiCad `common/track_width_calculations.cpp` (commit
 *     `a4429efdb062ab35b4b6c2e3b5d64e8c45832588`). IPC-2152 replaced those charts in
 *     2009 and publishes charts, no formula. Neither the standard nor the paper has
 *     been read, and KiCad states no range for the fit, so the limits above hold for
 *     it as well.
 * KiCad's text on the difference: IPC-2152 found that inner tracks cool about as
 * well as outer ones, so the factor of two that IPC-2221 takes off inside is gone.
 * Within the limits IPC-2221 is therefore the cautious one inside, with 0.27 to 0.86
 * of the current for 0.1 to 10 mm and 0.5 to 2 oz. Outside it is not: it allows 0.64
 * times as much for the narrowest track and 1.9 times as much for the widest.
 */
import {
  IPC2221_CURRENT,
  MIL_PER_OZ,
  requiredTraceWidthMm,
} from "./ipc2221-spacing";

export type CurrentStandard = "IPC-2221" | "IPC-2152";

export interface TrackCopper {
  copperMm: number;
  inner: boolean;
}

const MM_PER_MIL = 0.0254;
export const MM_PER_OZ = MIL_PER_OZ * MM_PER_MIL;

/** Where the current formulas apply (see the header). */
export const CURRENT_LIMITS = {
  outerA: 35,
  innerA: 17.5,
  riseC: 100,
  widthMm: 10.16,
} as const;

interface Fit {
  K: number;
  a: number;
  b: number;
  c: number;
}

const OUTER_FIT: Fit = { K: 215.3, a: 2, b: -1.15, c: -1 };
/** The inner fits belong to a nominal weight; the nearest one counts. */
const INNER_FITS: ReadonlyArray<Fit & { oz: number }> = [
  { oz: 0.5, K: 120, a: 2, b: -1.1, c: -1.52 },
  { oz: 1, K: 200, a: 1.9, b: -1.1, c: -1.52 },
  { oz: 2, K: 300, a: 2, b: -1.15, c: -1.52 },
  { oz: 3, K: 262.5, a: 1.9, b: -1.15, c: -1.52 },
];

/**
 * How far the nearest inner fit still counts, oz: beyond the first and the last
 * weight as far as between two of them, half a step.
 */
const INNER_FIT_OZ = [0.25, 3.5] as const;

/** Why `standard` has no current for this copper; null when it does. */
export function copperOutsideFit(
  standard: CurrentStandard,
  { copperMm, inner }: TrackCopper,
): string | null {
  const oz = copperMm / MM_PER_OZ;
  if (standard === "IPC-2221" || !inner) return null;
  if (oz >= INNER_FIT_OZ[0] && oz <= INNER_FIT_OZ[1]) return null;
  return `inner copper of ${Number(oz.toPrecision(2))} oz is not near the 0.5, 1, 2 and 3 oz of the fit`;
}

function fitFor({ copperMm, inner }: TrackCopper): Fit {
  if (!inner) return OUTER_FIT;
  const oz = copperMm / MM_PER_OZ;
  return INNER_FITS.reduce((best, fit) =>
    Math.abs(fit.oz - oz) < Math.abs(best.oz - oz) ? fit : best,
  );
}

/** Of any cross-section, by IPC-2221. */
export function areaCurrentA(
  areaMm2: number,
  riseC: number,
  inner: boolean,
): number {
  const { kOuter, kInner, b, c } = IPC2221_CURRENT;
  return (
    (inner ? kInner : kOuter) *
    Math.pow(riseC, b) *
    Math.pow(areaMm2 / MM_PER_MIL ** 2, c)
  );
}

export function trackCurrentA(
  standard: CurrentStandard,
  copper: TrackCopper,
  widthMm: number,
  riseC: number,
): number {
  if (standard === "IPC-2221")
    return areaCurrentA(widthMm * copper.copperMm, riseC, copper.inner);
  const { K, a, b, c } = fitFor(copper);
  return Math.pow(
    riseC /
      (K *
        Math.pow(widthMm / MM_PER_MIL, b) *
        Math.pow(copper.copperMm / MM_PER_MIL, c)),
    1 / a,
  );
}

export function trackWidthMm(
  standard: CurrentStandard,
  copper: TrackCopper,
  currentA: number,
  riseC: number,
): number {
  if (standard === "IPC-2221")
    return requiredTraceWidthMm(
      currentA,
      riseC,
      copper.copperMm / MM_PER_OZ,
      copper.inner,
    );
  const { K, a, b, c } = fitFor(copper);
  return (
    MM_PER_MIL *
    Math.pow(
      riseC /
        (K * Math.pow(currentA, a) * Math.pow(copper.copperMm / MM_PER_MIL, c)),
      1 / b,
    )
  );
}

export function trackRiseC(
  standard: CurrentStandard,
  copper: TrackCopper,
  currentA: number,
  widthMm: number,
): number {
  const exponent =
    standard === "IPC-2221" ? 1 / IPC2221_CURRENT.b : fitFor(copper).a;
  return Math.pow(
    currentA / trackCurrentA(standard, copper, widthMm, 1),
    exponent,
  );
}

/** Copper of a barrel: `drillMm` is the finished hole, so the plating lies around it (contracts 10 §1, 13 §5). */
export function barrelAreaMm2(drillMm: number, platingMm: number): number {
  return Math.PI * platingMm * (drillMm + platingMm);
}

/**
 * Annealed copper at 20 °C, and its change per degree, as in pcb-toolkit 0.1.5
 * (`constants.rs`); KiCad calculates with 1.72e-8. The standard behind both, IACS, has
 * not been read. Plated copper is not annealed and can be a little worse.
 */
const COPPER_OHM_MM = 1.724e-5;
const COPPER_PER_C = 0.00393;

/** DC resistance of copper at `copperC`. */
export function resistanceOhm(
  lengthMm: number,
  areaMm2: number,
  copperC: number,
): number {
  return (
    (COPPER_OHM_MM * (1 + COPPER_PER_C * (copperC - 20)) * lengthMm) / areaMm2
  );
}

export interface Resistor {
  u: number;
  v: number;
  ohm: number;
}

/**
 * How far below `source` each node of a resistor network is, V, with the loads
 * drawing their currents. Nodes that no resistor joins to the source are missing;
 * a load must not be one of them. `ohm` must be positive.
 *
 * Direct elimination, the node with the fewest neighbours first: copper of a net is
 * a tree with a few loops, so the work stays close to linear in its size.
 */
export function solveNetwork(
  resistors: readonly Resistor[],
  source: number,
  loadsA: ReadonlyMap<number, number>,
): Map<number, number> {
  const links = new Map<number, Map<number, number>>();
  const join = (from: number, to: number, siemens: number) => {
    const row = links.get(from) ?? new Map<number, number>();
    links.set(from, row.set(to, (row.get(to) ?? 0) + siemens));
  };
  for (const { u, v, ohm } of resistors) {
    if (u === v) continue;
    join(u, v, 1 / ohm);
    join(v, u, 1 / ohm);
  }
  const reached = new Set([source]);
  for (const node of reached)
    for (const next of links.get(node)?.keys() ?? []) reached.add(next);

  const current = new Map(loadsA);
  const order: Array<{
    node: number;
    row: Map<number, number>;
    total: number;
  }> = [];
  const byDegree: Array<Set<number>> = [];
  const degreeOf = new Map<number, number>();
  const file = (node: number) => {
    const degree = links.get(node)!.size;
    byDegree[degreeOf.get(node) ?? degree]?.delete(node);
    degreeOf.set(node, degree);
    (byDegree[degree] ??= new Set()).add(node);
  };
  for (const node of reached) if (node !== source) file(node);
  for (let left = reached.size - 1; left > 0; left -= 1) {
    const node = byDegree
      .find((nodes) => nodes?.size)!
      .values()
      .next().value!;
    byDegree[degreeOf.get(node)!]!.delete(node);
    const row = links.get(node)!;
    const total = [...row.values()].reduce((sum, siemens) => sum + siemens, 0);
    order.push({ node, row, total });
    for (const [next, siemens] of row) {
      links.get(next)!.delete(node);
      current.set(
        next,
        (current.get(next) ?? 0) + ((current.get(node) ?? 0) * siemens) / total,
      );
      for (const [other, share] of row)
        if (other !== next) join(next, other, (siemens * share) / total);
    }
    for (const next of row.keys()) if (next !== source) file(next);
  }
  const dropV = new Map([[source, 0]]);
  for (const { node, row, total } of order.reverse()) {
    let sum = current.get(node) ?? 0;
    for (const [next, siemens] of row) sum += siemens * dropV.get(next)!;
    dropV.set(node, sum / total);
  }
  return dropV;
}
