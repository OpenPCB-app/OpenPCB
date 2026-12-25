/**
 * Impedance of a PCB track over or between planes, from published closed forms.
 * A calculator for a person or an agent that asks. No DRC check reads it:
 * high-speed contract 15 §5.
 *
 * All forms are quasi-static and lossless: no dispersion, no conductor loss, a
 * rectangular cross-section, planes without gaps. SOURCES, read as transcribed
 * in the KiCad source at commit `a4429efdb062ab35b4b6c2e3b5d64e8c45832588`
 * (`common/transline_calculations/`), not in the papers themselves:
 *   - E. Hammerstad, O. Jensen, "Accurate Models for Microstrip Computer-Aided
 *     Design", IEEE MTT-S 1980: one track over a plane, and its thickness.
 *   - M. Kirschning, R. Jansen, "Accurate Wide-Range Design Equations for the
 *     Frequency-Dependent Characteristic of Parallel Coupled Microstrip Lines",
 *     IEEE Trans. MTT-32, 1984: the odd mode of a pair, zero thickness.
 *   - R. Jansen, IEEE Trans. MTT-26, 1978: what the thickness adds to the width
 *     of each track of a pair.
 *   - H. A. Wheeler, "Transmission-Line Properties of a Stripline Between
 *     Parallel Planes", IEEE Trans. MTT-26, 1978: one track midway between planes.
 *   - S. March, "Empirical Formulas for the Impedance and Effective Dielectric
 *     Constant of Covered Microstrip", 11th European Microwave Conf., 1981: a
 *     second plane above.
 *   - S. B. Cohn, "Shielded Coupled-Strip Transmission Line", IRE Trans. MTT-3,
 *     1955: a pair midway between planes, exact at zero thickness.
 * The cover above a microstrip, `er − (er − er_eff)·exp(−2c/h)`, is quoted from
 * D. Brooks, "Signal Integrity Issues and Printed Circuit Board Design", in the
 * open-source crate pcb-toolkit 0.1.5; the book has NOT been read.
 *
 * Two steps are not in those papers: the facing side walls of a pair count as
 * parallel plates (`2·t/s` per track, in units of ε0·er), and a track off the
 * middle is the mean of the two centred lines that each plane would give.
 * What all of it is worth is measured, not assumed: `errorPercent` is the largest
 * deviation from a field solution of the same cross-sections, see
 * docs/pcb-hardening/sources/line-impedance-reference-2026-12-24.md.
 */

export interface LineGeometry {
  /** `microstrip`: one plane, air above. `stripline`: a plane on both sides. */
  kind: "microstrip" | "stripline";
  widthMm: number;
  /** Edge to edge, for a pair that is driven differentially. */
  gapMm?: number;
  /** From the copper to its nearer plane. */
  heightMm: number;
  /** Stripline: from the copper to the other plane. */
  farHeightMm?: number;
  /** Microstrip: solder mask or laminate above the copper; counts with the permittivity below. */
  coverMm?: number;
  copperMm: number;
  er: number;
}

export type LineFormId =
  | "microstrip"
  | "covered_microstrip"
  | "stripline"
  | "microstrip_pair"
  | "covered_microstrip_pair"
  | "stripline_pair";

type Ratio = "width" | "gap" | "copper" | "cover" | "farHeight";

interface LineForm {
  name: string;
  /** Allowed values of each length divided by the height to the nearer plane. */
  range: Partial<Record<Ratio, readonly [number, number]>>;
  er: readonly [number, number];
  /** Largest deviation from the field solution inside the range, rounded up. */
  errorPercent: number;
}

/** The ranges are where the deviation was measured; every paper's own range is wider. */
export const LINE_FORMS: Readonly<Record<LineFormId, LineForm>> = {
  microstrip: {
    name: "Hammerstad and Jensen 1980",
    range: { width: [0.1, 10], copper: [0, 0.5] },
    er: [2.2, 10],
    errorPercent: 0.6,
  },
  covered_microstrip: {
    name: "Hammerstad and Jensen 1980, cover after Brooks",
    range: { width: [0.2, 10], copper: [0, 0.5], cover: [0, 2] },
    er: [3, 5],
    errorPercent: 6,
  },
  stripline: {
    name: "Wheeler 1978 near the middle; Hammerstad and Jensen 1980 with the second plane after March 1981 elsewhere",
    range: { width: [0.2, 4], copper: [0, 0.35], farHeight: [1, 8] },
    er: [1, 20],
    errorPercent: 2.8,
  },
  microstrip_pair: {
    name: "Kirschning and Jansen 1984, thickness after Jansen 1978",
    range: { width: [0.1, 8], gap: [0.1, 6], copper: [0, 0.35] },
    er: [2.2, 10],
    errorPercent: 4.2,
  },
  covered_microstrip_pair: {
    name: "Kirschning and Jansen 1984, thickness after Jansen 1978, cover after Brooks",
    range: {
      width: [0.5, 8],
      gap: [0.45, 4],
      copper: [0, 0.35],
      cover: [0, 0.3],
    },
    er: [3.4, 5],
    errorPercent: 8.5,
  },
  stripline_pair: {
    name: "Cohn 1955, thickness after Wheeler 1978 and Jansen 1978",
    range: {
      width: [0.2, 3],
      gap: [0.2, 2],
      copper: [0, 0.35],
      farHeight: [1, 8],
    },
    er: [1, 20],
    errorPercent: 3.3,
  },
};

export type LineResult =
  | {
      ok: true;
      form: LineFormId;
      /** Z0 of one track, or the differential impedance of a pair. */
      ohm: number;
    }
  | { ok: false; form: LineFormId; reason: string };

/** Impedance of free space, ohm (CODATA). */
const ETA = 376.730313;

const RATIO_NAMES: Readonly<Record<Ratio, string>> = {
  width: "width",
  gap: "gap",
  copper: "copper thickness",
  cover: "cover",
  farHeight: "height to the far plane",
};

// ---- One track -------------------------------------------------------------

/** Zero-thickness strip of width `u` (in heights) over a plane, in air. */
function stripInAir(u: number): number {
  const f = 6 + (2 * Math.PI - 6) * Math.exp(-Math.pow(30.666 / u, 0.7528));
  return (ETA / (2 * Math.PI)) * Math.log(f / u + Math.sqrt(1 + 4 / (u * u)));
}

function stripEffectiveEr(u: number, er: number): number {
  const a =
    1 +
    Math.log((u ** 4 + (u / 52) ** 2) / (u ** 4 + 0.432)) / 49 +
    Math.log(1 + (u / 18.1) ** 3) / 18.7;
  const b = 0.564 * Math.pow((er - 0.9) / (er + 3), 0.053);
  return (er + 1) / 2 + ((er - 1) / 2) * Math.pow(1 + 10 / u, -a * b);
}

/** What the thickness `t` adds to the width of a strip, all in heights. */
function thicknessWidening(u: number, t: number, er: number): number {
  if (t === 0) return 0;
  const coth = 1 / Math.tanh(Math.sqrt(6.517 * u));
  const inAir = (t / Math.PI) * Math.log(1 + (4 * Math.E) / (t * coth * coth));
  return 0.5 * inAir * (1 + 1 / Math.cosh(Math.sqrt(er - 1)));
}

function microstrip(
  u: number,
  t: number,
  er: number,
): { ohm: number; erEff: number } {
  const wide = u + thicknessWidening(u, t, er);
  const inAir = stripInAir(u + thicknessWidening(u, t, 1));
  const erEff = stripEffectiveEr(wide, er);
  const ohm = stripInAir(wide) / Math.sqrt(erEff);
  return { ohm, erEff: (inAir / ohm) ** 2 };
}

/** Wheeler: how much wider a thin strip in the spacing `b − t` is than this one, mm. */
function centredWidening(w: number, b: number, t: number): number {
  if (t === 0) return 0;
  const x = t / b;
  const m = 2 / (1 + ((2 / 3) * x) / (1 - x));
  const fringe =
    (x / (2 - x)) ** 2 + Math.pow((0.0796 * x) / (w / b + 1.1 * x), m);
  return (b - t) * (x / (Math.PI * (1 - x))) * (1 - 0.5 * Math.log(fringe));
}

/** One track midway between planes `b` apart, in air. */
function centredTrack(w: number, b: number, t: number): number {
  const wide = (w + centredWidening(w, b, t)) / (b - t);
  const q = 8 / (Math.PI * wide);
  return (
    (ETA / (4 * Math.PI)) *
    Math.log(1 + (4 / (Math.PI * wide)) * (q + Math.sqrt(q * q + 6.27)))
  );
}

/** March: by how much a second plane at `far` heights lowers a strip in air. */
function secondPlane(u: number, far: number): number {
  const p = 270 * (1 - Math.tanh(0.28 + 1.2 * Math.sqrt(far)));
  return (
    p *
    (1 - Math.atanh((0.48 * Math.sqrt(Math.max(0, u - 1))) / (1 + far) ** 2))
  );
}

/** Two centred lines side by side, one for each plane: half of each carries the field. */
function offMiddle(
  centred: (b: number) => number,
  t: number,
  far: number,
): number {
  return 2 / (1 / centred(2 + t) + 1 / centred(2 * far + t));
}

/** Up to here the mean of two centred lines is the closer of the two forms. */
const NEAR_MIDDLE = 1.5;

function stripline(u: number, t: number, far: number): number {
  if (far <= NEAR_MIDDLE)
    return offMiddle((b) => centredTrack(u, b, t), t, far);
  const wide = u + thicknessWidening(u, t, 1);
  return stripInAir(wide) - secondPlane(wide, far);
}

// ---- Pairs, odd mode: half of the differential impedance --------------------

/** A pair shares the field between its tracks, so each track widens by less than a single one. */
function pairWidening(
  single: number,
  t: number,
  g: number,
  er: number,
): number {
  return t === 0
    ? 0
    : single * (1 - 0.5 * Math.exp((-0.69 * single * g * er) / (2 * t)));
}

/** Kirschning and Jansen, static: zero-thickness pair of width `u` and gap `g` over a plane. */
function thinPairOdd(u: number, g: number, er: number): number {
  const single = stripEffectiveEr(u, er);
  const bo = (0.747 * er) / (0.15 + er);
  const co = bo - (bo - 0.207) * Math.exp(-0.414 * u);
  const dO = 0.593 + 0.694 * Math.exp(-0.562 * u);
  const ao = 0.7287 * (single - (er + 1) / 2) * (1 - Math.exp(-0.179 * u));
  const erEff =
    ((er + 1) / 2 + ao - single) * Math.exp(-co * Math.pow(g, dO)) + single;

  const q1 = 0.8695 * Math.pow(u, 0.194);
  const q2 = 1 + 0.7519 * g + 0.189 * Math.pow(g, 2.31);
  const q3 =
    0.1975 +
    Math.pow(16.6 + Math.pow(8.4 / g, 6), -0.387) +
    Math.log(g ** 10 / (1 + (g / 3.4) ** 10)) / 241;
  const q4 =
    (2 * q1) /
    q2 /
    (Math.exp(-g) * Math.pow(u, q3) + (2 - Math.exp(-g)) * Math.pow(u, -q3));
  const q5 =
    1.794 + 1.14 * Math.log(1 + 0.638 / (g + 0.517 * Math.pow(g, 2.43)));
  const q6 =
    0.2305 +
    Math.log(g ** 10 / (1 + (g / 5.8) ** 10)) / 281.3 +
    Math.log(1 + 0.598 * Math.pow(g, 1.154)) / 5.1;
  const q7 = (10 + 190 * g * g) / (1 + 82.3 * g ** 3);
  const q8 = Math.exp(-6.5 - 0.95 * Math.log(g) - (g / 0.15) ** 5);
  const q9 = Math.log(q7) * (q8 + 1 / 16.5);
  const q10 =
    (q2 * q4 - q5 * Math.exp(Math.log(u) * q6 * Math.pow(u, -q9))) / q2;
  const inAir = stripInAir(u);
  return inAir / Math.sqrt(erEff) / (1 - (inAir * q10) / ETA);
}

function microstripPairOdd(
  u: number,
  g: number,
  t: number,
  er: number,
): { ohm: number; erEff: number } {
  const thin = (permittivity: number) =>
    thinPairOdd(
      u +
        pairWidening(thicknessWidening(u, t, permittivity), t, g, permittivity),
      g,
      permittivity,
    );
  const walls = (2 * t) / g;
  const air = ETA / thin(1);
  const filled = (ETA / thin(er)) ** 2 / air;
  return {
    ohm: ETA / Math.sqrt((filled + walls) * (air + walls)),
    erEff: (filled + walls) / (air + walls),
  };
}

/** K(k′)/K(k) of the complete elliptic integrals, by the arithmetic-geometric mean. */
function ellipticRatio(k: number): number {
  const mean = (y: number) => {
    let [a, b] = [1, y];
    while (Math.abs(a - b) > 1e-15 * a)
      [a, b] = [(a + b) / 2, Math.sqrt(a * b)];
    return a;
  };
  return mean(Math.sqrt((1 - k) * (1 + k))) / mean(k);
}

/** A pair midway between planes `b` apart, in air. */
function centredPairOdd(w: number, g: number, b: number, t: number): number {
  const spacing = b - t;
  const wide =
    w + pairWidening(centredWidening(w, b, t), t, (2 * g) / spacing, 1);
  const k =
    Math.tanh((Math.PI * wide) / (2 * spacing)) /
    Math.tanh((Math.PI * (wide + g)) / (2 * spacing));
  return ETA / (4 / ellipticRatio(k) + (2 * t) / g);
}

// ---- The calculator ----------------------------------------------------------

function formOf({ kind, gapMm, coverMm }: LineGeometry): LineFormId {
  const pair = gapMm !== undefined;
  if (kind === "stripline") return pair ? "stripline_pair" : "stripline";
  if (coverMm) return pair ? "covered_microstrip_pair" : "covered_microstrip";
  return pair ? "microstrip_pair" : "microstrip";
}

const short = (value: number): number => Number(value.toPrecision(3));
/** Ratios of decimal lengths miss a bound by a rounding step. */
const EDGE = 1e-9;
/** A thicker cover fills the gap of a pair. The formula does not know that and was up to 12 % off. */
export const MAX_COVER_OF_GAP = 0.25;

function outside(line: LineGeometry, form: LineFormId): string | null {
  const { range, er } = LINE_FORMS[form];
  const lengths: Record<Ratio, number | undefined> = {
    width: line.widthMm,
    gap: line.gapMm,
    copper: line.copperMm,
    cover: line.coverMm,
    farHeight: line.farHeightMm,
  };
  for (const [ratio, bounds] of Object.entries(range) as Array<
    [Ratio, readonly [number, number]]
  >) {
    const value = lengths[ratio]! / line.heightMm;
    const [min, max] = bounds;
    if (!(value >= min * (1 - EDGE) && value <= max * (1 + EDGE))) {
      return `the ${RATIO_NAMES[ratio]} is ${short(value)} times the height of ${line.heightMm} mm, and the formula was checked from ${min} to ${max} times`;
    }
  }
  if (!(line.er >= er[0] && line.er <= er[1]))
    return `the relative permittivity ${line.er} is outside ${er[0]} to ${er[1]}, where the formula was checked`;
  if (line.copperMm > line.widthMm * (1 + EDGE))
    return "the copper is thicker than the track is wide";
  if (line.gapMm !== undefined && line.copperMm > line.gapMm * (1 + EDGE))
    return "the copper is thicker than the gap is wide";
  if (
    line.gapMm !== undefined &&
    (line.coverMm ?? 0) > line.gapMm * MAX_COVER_OF_GAP * (1 + EDGE)
  )
    return `the cover is more than ${MAX_COVER_OF_GAP} times the gap, so it fills the gap`;
  return null;
}

/** Z0 of a track or the differential impedance of a pair, or why no formula here answers it. */
export function lineImpedance(line: LineGeometry): LineResult {
  const form = formOf(line);
  const reason = outside(line, form);
  if (reason) return { ok: false, form, reason };
  const { heightMm: h, er } = line;
  const u = line.widthMm / h;
  const t = line.copperMm / h;
  const g = line.gapMm === undefined ? null : line.gapMm / h;
  if (line.kind === "stripline") {
    const far = line.farHeightMm! / h;
    const inAir =
      g === null
        ? stripline(u, t, far)
        : 2 * offMiddle((b) => centredPairOdd(u, g, b, t), t, far);
    return { ok: true, form, ohm: inAir / Math.sqrt(er) };
  }
  const { ohm, erEff } =
    g === null ? microstrip(u, t, er) : microstripPairOdd(u, g, t, er);
  const covered = er - (er - erEff) * Math.exp((-2 * (line.coverMm ?? 0)) / h);
  return {
    ok: true,
    form,
    ohm: (g === null ? 1 : 2) * ohm * Math.sqrt(erEff / covered),
  };
}

/** The width that gives `targetOhm`: impedance falls steadily as a track gets wider. */
export function widthForImpedance(
  line: Omit<LineGeometry, "widthMm">,
  targetOhm: number,
): (LineResult & { ok: true; widthMm: number }) | (LineResult & { ok: false }) {
  const at = (widthMm: number) => lineImpedance({ ...line, widthMm });
  const form = formOf({ ...line, widthMm: 0 });
  const [min, max] = LINE_FORMS[form].range.width!;
  let low = Math.max(min * line.heightMm, line.copperMm);
  let high = max * line.heightMm;
  const [narrow, wide] = [at(low), at(high)];
  if (!narrow.ok) return narrow;
  if (!wide.ok) return wide;
  if (targetOhm > narrow.ohm || targetOhm < wide.ohm) {
    return {
      ok: false,
      form,
      reason: `the formula reaches ${short(wide.ohm)} to ${short(narrow.ohm)} ohm here, with a width of ${short(high)} to ${short(low)} mm`,
    };
  }
  while (high - low > 1e-7) {
    const middle = (low + high) / 2;
    const result = at(middle);
    if (result.ok && result.ohm > targetOhm) low = middle;
    else high = middle;
  }
  return { ok: true, form, ohm: targetOhm, widthMm: (low + high) / 2 };
}
