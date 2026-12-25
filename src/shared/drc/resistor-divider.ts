/**
 * The two resistors of a divider or a feedback network from a standard series.
 * IEC 60063: E24 is a list, E96 is 10^(i/96) rounded to three digits. Both agree
 * with KiCad `pcb_calculator/eseries.cpp` (commit
 * `a4429efdb062ab35b4b6c2e3b5d64e8c45832588`).
 */
export type ResistorSeries = "E24" | "E96";

export const RESISTOR_SERIES: Readonly<
  Record<ResistorSeries, readonly number[]>
> = {
  E24: [
    100, 110, 120, 130, 150, 160, 180, 200, 220, 240, 270, 300, 330, 360, 390,
    430, 470, 510, 560, 620, 680, 750, 820, 910,
  ],
  E96: Array.from({ length: 96 }, (_, index) =>
    Math.round(100 * 10 ** (index / 96)),
  ),
};

export interface Divider {
  topOhm: number;
  bottomOhm: number;
  /** Of the voltage across the bottom resistor, or of the output that a feedback network sets. */
  errorPercent: number;
}

/** The series values from `low` to `high` ohm, rising. */
function valuesBetween(
  series: ResistorSeries,
  low: number,
  high: number,
): number[] {
  const values: number[] = [];
  if (!(low > 0) || !Number.isFinite(high)) return values;
  for (
    let decade = Math.floor(Math.log10(low)) - 2;
    10 ** (decade + 2) <= high;
    decade += 1
  ) {
    for (const digits of RESISTOR_SERIES[series]) {
      const value = Number((digits * 10 ** decade).toPrecision(3));
      if (value >= low && value <= high) values.push(value);
    }
  }
  return values;
}

/**
 * Pairs for `highV` across both resistors and `tapV` across the lower one, the most
 * exact first, with a sum from half to twice `totalOhm`.
 * `feedback`: `tapV` is the reference and the error is that of the output `highV`.
 */
export function dividers(
  highV: number,
  tapV: number,
  totalOhm: number,
  series: ResistorSeries,
  feedback: boolean,
  amount: number,
): Divider[] {
  const share = tapV / highV;
  const found: Divider[] = [];
  for (const bottomOhm of valuesBetween(
    series,
    (totalOhm * share) / 2.2,
    totalOhm * share * 2.2,
  )) {
    const ideal = bottomOhm * (1 / share - 1);
    const near = valuesBetween(series, ideal / 1.2, ideal * 1.2);
    for (const topOhm of near) {
      const sum = topOhm + bottomOhm;
      if (sum < totalOhm / 2 || sum > totalOhm * 2) continue;
      const got = bottomOhm / sum;
      found.push({
        topOhm,
        bottomOhm,
        errorPercent: 100 * ((feedback ? share / got : got / share) - 1),
      });
    }
  }
  const away = ({ topOhm, bottomOhm }: Divider) =>
    Math.abs(Math.log((topOhm + bottomOhm) / totalOhm));
  return found
    .sort(
      (a, b) =>
        Math.abs(a.errorPercent) - Math.abs(b.errorPercent) ||
        away(a) - away(b),
    )
    .slice(0, amount);
}
