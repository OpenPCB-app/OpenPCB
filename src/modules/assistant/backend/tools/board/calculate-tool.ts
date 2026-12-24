import type { AiTool } from "agentkit/core";
import { DEFAULT_BOARD_THICKNESS_MM, type PcbCopperLayerId } from "../../../../../sdks/designer";
import { areaCurrentA, barrelAreaMm2, copperOutsideFit, CURRENT_LIMITS, MM_PER_OZ, resistanceOhm, solveNetwork, trackCurrentA, trackRiseC, trackWidthMm,
  type CurrentStandard, type TrackCopper } from "../../../../../shared/drc/conductor-current";
import { copperWeightOn } from "../../../../../shared/drc/fab-presets";
import { FAB_STACKUPS, lineInStackup } from "../../../../../shared/drc/fab-stackups";
import { ipc2221SpacingMm, isInternalCopperLayer } from "../../../../../shared/drc/ipc2221-spacing";
import { LINE_FORMS, lineImpedance, MAX_COVER_OF_GAP, widthForImpedance, type LineFormId, type LineGeometry } from "../../../../../shared/drc/line-impedance";
import { dividers, type ResistorSeries } from "../../../../../shared/drc/resistor-divider";
import { MAX_DECLARED_VOLTAGE_V } from "../../../../../shared/drc/voltage-term";
import { logicalPinKey } from "../../../../../shared/pcb-connectivity/net-path-graph";
import { uncoveredTraces } from "../../../../../shared/pcb-connectivity/uncovered-traces";
import { boardTool, DESIGN_ID, readBoard, refusal, success, type BoardToolDeps } from "./board-edit";
import { BoardInputError, BoardModel, listed, mm, xy } from "./board-model";
import { Groups, push, ReviewBoard, type Fields } from "./review-board";
import { copperPieces } from "./review-power";

const KINDS = ["track", "via", "net_drop", "spacing", "impedance", "divider"] as const;
type Kind = (typeof KINDS)[number];
/** So that even this many net drops fit into one result. */
const MAX_CALCULATIONS = 16;
const MAX_LOADS_SHOWN = 8;
const LARGEST_SHOWN = 3;
const PAIRS_SHOWN = 3;

interface Calculation {
  what: Kind;
  layer?: string; current_a?: number; width_mm?: number; length_mm?: number; temp_rise_c?: number; copper_oz?: number; copper_mm?: number; copper_temp_c?: number;
  drill_mm?: number; plating_mm?: number;
  net?: string; from?: string; loads_a?: Record<string, number>;
  voltage_v?: number;
  stackup?: string; height_mm?: number; far_height_mm?: number; er?: number; cover_mm?: number; gap_mm?: number; target_ohm?: number;
  high_v?: number; tap_v?: number; feedback?: boolean; series?: ResistorSeries; total_ohm?: number;
}

/** What each kind reads. Anything else is refused: a caller who gives it expects it to count. */
const FIELDS: Record<Kind, ReadonlyArray<keyof Calculation>> = {
  track: ["layer", "current_a", "width_mm", "length_mm", "temp_rise_c", "copper_oz", "copper_mm", "copper_temp_c"],
  via: ["drill_mm", "plating_mm", "length_mm", "current_a", "temp_rise_c", "copper_temp_c"],
  net_drop: ["net", "from", "loads_a", "plating_mm", "copper_temp_c"],
  spacing: ["voltage_v"],
  impedance: ["stackup", "layer", "height_mm", "far_height_mm", "er", "cover_mm", "gap_mm", "width_mm", "target_ohm", "copper_oz", "copper_mm"],
  divider: ["high_v", "tap_v", "feedback", "series", "total_ohm"],
};

/** What one calculation works with, and what it leaves for the reader. */
interface Desk {
  board: BoardModel | null;
  /** The copper of the board as conductors. Built once for a call: it fills every zone. */
  copper: () => ReviewBoard;
  /** Everything the caller did not give, as sentences. */
  assumed: string[];
  /** Formulas used in this call, by the name the results refer to. */
  formulas: Map<string, string>;
}

// ---- Rounding: three digits, and never to the unsafe side ------------------

const STEP = 1e-9;
function toStep(value: number, round: (steps: number) => number): number {
  if (value === 0) return 0;
  const step = 10 ** (Math.floor(Math.log10(Math.abs(value))) - 2);
  return Number((round(value / step) * step).toPrecision(3));
}
const short = (value: number): number => toStep(value, Math.round);
const atLeast = (value: number): number => toStep(value, (steps) => Math.ceil(steps - STEP));
const atMost = (value: number): number => toStep(value, (steps) => Math.floor(steps + STEP));

// ---- What the board says ----------------------------------------------------

const BOARD_RULE = "a rule of this board";
/** For a value that neither the caller nor the board gives. */
const byDefault = (board: BoardModel | null) => `the default of the DRC, ${board ? "the board sets none" : "no design is selected"}`;

function need(value: number | undefined, name: string, why: string): number {
  if (value === undefined) throw new BoardInputError(`Give ${name}: ${why}.`);
  return value;
}

function layerOf({ board, assumed }: Desk, name: string | undefined): PcbCopperLayerId {
  if (name === undefined) {
    assumed.push("layer: outer");
    return "F.Cu";
  }
  const spoken: Record<string, PcbCopperLayerId> = { outer: "F.Cu", inner: "In1.Cu", top: "F.Cu", bottom: "B.Cu" };
  const meant = spoken[name.trim().toLowerCase()];
  if (meant) return meant;
  if (board) return board.layer(name);
  const known = /^(F|B|In[1-9]\d?)\.Cu$/i.exec(name.trim());
  if (!known) throw new BoardInputError(`"${name}" is not a copper layer. Write F.Cu, In1.Cu, B.Cu, outer or inner.`);
  return `${known[1]![0]!.toUpperCase()}${known[1]!.slice(1).toLowerCase()}.Cu` as PcbCopperLayerId;
}

function copperOf({ board, assumed }: Desk, item: Calculation, layer: PcbCopperLayerId): number {
  if (item.copper_mm !== undefined && item.copper_oz !== undefined) throw new BoardInputError("Give copper_mm or copper_oz, not both.");
  if (item.copper_mm !== undefined) return item.copper_mm;
  if (item.copper_oz !== undefined) return item.copper_oz * MM_PER_OZ;
  if (!board) throw new BoardInputError("Give copper_oz: no design is selected whose copper weight could count.");
  const { oz, declared } = copperWeightOn(layer, board.pcb.board);
  assumed.push(`copper: ${oz} oz = ${mm(oz * MM_PER_OZ)} mm ${isInternalCopperLayer(layer) ? "inside" : "outside"}, ${declared ? BOARD_RULE : byDefault(board)}`);
  return oz * MM_PER_OZ;
}

function riseOf({ board, assumed }: Desk, item: Calculation): number {
  if (item.temp_rise_c !== undefined) return item.temp_rise_c;
  const rule = board?.pcb.board.designRules.electrical?.tempRiseC;
  assumed.push(`temp_rise_c: ${rule ?? 10}, ${rule === undefined ? byDefault(board) : BOARD_RULE}`);
  return rule ?? 10;
}

function copperTemperature({ assumed }: Desk, item: Calculation): number {
  if (item.copper_temp_c !== undefined) return item.copper_temp_c;
  assumed.push("copper_temp_c: 20; the resistance grows by 0.39 % per degree");
  return 20;
}

function platingOf({ assumed }: Desk, item: Calculation): number {
  if (item.plating_mm !== undefined) return item.plating_mm;
  assumed.push("plating_mm: 0.018, the average that JLCPCB states for its holes (capability page, read 2026-09-18); it is no minimum");
  return 0.018;
}

function thicknessOf({ board, assumed }: Desk): number {
  if (!board) throw new BoardInputError("Give length_mm, the length of the via: no design is selected whose thickness could count.");
  const thickness = board.pcb.board.boardThicknessMm ?? DEFAULT_BOARD_THICKNESS_MM;
  assumed.push(`length of a via: the board thickness, ${thickness} mm`);
  return thickness;
}

// ---- Current and resistance --------------------------------------------------

const RESISTANCE = "resistance";
const CURRENT_FORMULAS: Record<CurrentStandard, string> = {
  "IPC-2221": "I = k * dT^0.44 * A^0.725, A in square mil, k = 0.048 outside and 0.024 inside. The DRC of OpenPCB uses it. The older one. On inner layers it is the cautious one, with 0.3 to 0.9 of the current of IPC-2152; on outer layers it is not: a wide track gets more than from IPC-2152 (1.5 times at 5 mm, 1 oz and 10 C).",
  "IPC-2152": "dT = K * I^a * W^b * T^c, fitted by Brooks and Adam (2015) to the charts of IPC-2152, which replaced those of IPC-2221 in 2009. There, inner tracks cool about as well as outer ones. Inside there is a fit for 0.5, 1, 2 and 3 oz and the nearest one counts; halfway between two of them the current jumps by up to a quarter. The fit states no limits, so those of IPC-2221 are taken.",
};
const LIMITS_NOTE = ` For one track in still air, up to ${CURRENT_LIMITS.outerA} A outside, ${CURRENT_LIMITS.innerA} A inside, ${CURRENT_LIMITS.riseC} C and 10 mm width; planes and neighbours that cool or heat it are not counted. A width below the smallest track of the fabricator means that the current sets no limit.`;

function useResistance(desk: Desk): void {
  desk.formulas.set(RESISTANCE, "R = 1.724e-8 ohm m * length / area for annealed copper at 20 C, DC. Plated copper can be a little worse.");
}

interface Load { currentA: number; riseC: number; widthMm: number }

/** Why the current formulas say nothing about this; null when they do. */
function beyondCurrentLimits(inner: boolean, { currentA, riseC, widthMm }: Partial<Load>): string | null {
  const maxA = inner ? CURRENT_LIMITS.innerA : CURRENT_LIMITS.outerA;
  const { riseC: maxRise, widthMm: maxWidth } = CURRENT_LIMITS;
  const beyond = currentA !== undefined && currentA > maxA ? `${short(currentA)} A is more than the ${maxA} A`
    : riseC !== undefined && riseC > maxRise ? `a rise of ${short(riseC)} C is more than the ${maxRise} C`
    : widthMm !== undefined && widthMm > maxWidth ? `a width of ${short(widthMm)} mm is more than the 10 mm` : null;
  return beyond && `No number: ${beyond} that the current formulas cover${inner ? " on inner layers" : ""}. Use a zone, several layers, or a thermal simulation.`;
}

function track(desk: Desk, item: Calculation): Fields {
  const { width_mm: widthMm, current_a: currentA, length_mm: length } = item;
  if (widthMm === undefined && currentA === undefined) throw new BoardInputError("Give width_mm for the current it carries, current_a for the width it needs, or both for the temperature rise.");
  if (widthMm !== undefined && currentA !== undefined && item.temp_rise_c !== undefined) throw new BoardInputError("Give two of width_mm, current_a and temp_rise_c. The third is the answer.");
  if (length !== undefined && widthMm === undefined) throw new BoardInputError("Give width_mm too: length_mm asks for the resistance of a known track.");
  if (item.copper_temp_c !== undefined && length === undefined) throw new BoardInputError("Give length_mm too: copper_temp_c counts for the resistance only.");
  const layer = layerOf(desk, item.layer);
  const copper: TrackCopper = { copperMm: copperOf(desk, item, layer), inner: isInternalCopperLayer(layer) };
  // With width and current given, the rise is the answer.
  const allowedC = widthMm !== undefined && currentA !== undefined ? null : riseOf(desk, item);
  const answer = (standard: CurrentStandard): { load: Load; says: Fields } => {
    if (allowedC === null) {
      const riseC = trackRiseC(standard, copper, currentA!, widthMm!);
      return { load: { currentA: currentA!, widthMm: widthMm!, riseC }, says: { temp_rise_c: atLeast(riseC) } };
    }
    if (widthMm !== undefined) {
      const carries = trackCurrentA(standard, copper, widthMm, allowedC);
      return { load: { currentA: carries, widthMm, riseC: allowedC }, says: { carries_a: atMost(carries) } };
    }
    const needs = trackWidthMm(standard, copper, currentA!, allowedC);
    return { load: { currentA: currentA!, widthMm: needs, riseC: allowedC }, says: { needs_width_mm: atLeast(needs) } };
  };
  const rows: Fields = {};
  const beyond: string[] = [];
  for (const standard of ["IPC-2221", "IPC-2152"] as const) {
    const { load, says } = answer(standard);
    const unfit = copperOutsideFit(standard, copper);
    const why = unfit ? `No number: ${unfit}.` : beyondCurrentLimits(copper.inner, load);
    if (why) beyond.push(why);
    rows[standard] = why ? { error: why } : says;
    desk.formulas.set(standard, CURRENT_FORMULAS[standard] + LIMITS_NOTE);
  }
  // The resistance holds at any width and current.
  if (beyond.length === 2 && length === undefined) throw new BoardInputError(beyond[0]!);
  return { layer: item.layer ?? "outer", ...rows, ...(length === undefined ? {} : resistanceRow(desk, resistanceOhm(length, widthMm! * copper.copperMm, copperTemperature(desk, item)), currentA)) };
}

/** `ohm` is one conductor; the current splits over `amount` of them. */
function resistanceRow(desk: Desk, ohm: number, current: number | undefined, amount = 1): Fields {
  useResistance(desk);
  return { resistance_mohm: short(ohm * 1e3), ...(current === undefined ? {} : { drop_mv: short(current * ohm * 1e3 / amount), power_mw: short(current ** 2 * ohm * 1e3 / amount) }) };
}

function via(desk: Desk, item: Calculation): Fields {
  const drill = need(item.drill_mm, "drill_mm", "the finished hole of the via");
  const area = barrelAreaMm2(drill, platingOf(desk, item));
  const rise = riseOf(desk, item);
  const one = areaCurrentA(area, rise, false);
  const beyond = beyondCurrentLimits(false, { currentA: one, riseC: rise });
  if (beyond) throw new BoardInputError(beyond);
  const length = item.length_mm ?? thicknessOf(desk);
  const current = item.current_a;
  const vias = current === undefined ? 1 : Math.max(1, Math.ceil(current / one - STEP));
  desk.formulas.set("via", `The barrel counts as an outer track of the same copper area, pi * plating * (drill + plating), by IPC-2221, as in the calculator of KiCad. This is an estimate: no chart of the standards is about vias. With the factor for inner layers it would carry half. Up to ${CURRENT_LIMITS.outerA} A for each and ${CURRENT_LIMITS.riseC} C. Several vias are taken to share the current evenly.`);
  const { resistance_mohm, ...together } = resistanceRow(desk, resistanceOhm(length, area, copperTemperature(desk, item)), current, vias);
  return { copper_area_mm2: short(area), each: { carries_a: atMost(one), resistance_mohm }, ...(current === undefined ? {} : { vias_needed: vias, together }) };
}

// ---- A net as it is routed ----------------------------------------------------

function netDrop(desk: Desk, item: Calculation): Fields {
  const { board } = desk;
  if (!board) throw new BoardInputError("net_drop needs a design. Call designer_list_designs and pass designId.");
  const loads = Object.entries(item.loads_a ?? {});
  if (!item.net || !item.from || !loads.length) throw new BoardInputError('Give net, from (the pad that feeds it) and loads_a, e.g. {"U1.3": 0.5}.');
  const netId = board.netId(item.net);
  const net = board.netName(netId)!;
  const pads = [item.from, ...loads.map(([name]) => name)].map((name) => {
    const pad = board.pad(name);
    if (pad.netId !== netId) throw new BoardInputError(`${pad.name} is ${pad.net ? `on ${pad.net}` : "on no net"}, not on ${net}.`);
    return pad;
  });
  const temperature = copperTemperature(desk, item);
  const graph = desk.copper().graph(netId);
  const barrel = graph.vias.length ? { platingMm: platingOf(desk, item), lengthMm: thicknessOf(desk) } : null;
  if (barrel && board.layers.length > 2) desk.assumed.push("copper layers at even distances, for vias that end inside");
  const drills = new Map(board.pcb.vias.map(({ id, drillMm }) => [id, drillMm]));
  const viaOf = new Map(graph.vias.map((copper) => [copper.key, copper]));
  const pieces = copperPieces(graph, () => 1);
  /** Copper of 0 ohm is one node. */
  const merged = new Groups<number>();
  for (const piece of pieces) if (piece.kind === "zone") merged.join(piece.u, piece.v);
  const parts = pieces.filter((piece) => piece.kind !== "zone").map((piece) => {
    const ohm = piece.kind === "track" ? resistanceOhm(piece.lengthMm, piece.widthMm! * copperWeightOn(piece.layer!, board.pcb.board).oz * MM_PER_OZ, temperature)
      : resistanceOhm(barrel!.lengthMm / (board.layers.length - 1), barrelAreaMm2(drills.get(viaOf.get(piece.viaKey!)!.id)!, barrel!.platingMm), temperature);
    return { piece, u: merged.find(piece.u), v: merged.find(piece.v), ohm };
  });
  const weights = new Map<string, PcbCopperLayerId[]>();
  for (const layer of board.layers.filter((item) => parts.some(({ piece }) => piece.layer === item))) {
    const { oz, declared } = copperWeightOn(layer, board.pcb.board);
    push(weights, `${oz} oz (${declared ? BOARD_RULE : byDefault(board)})`, layer);
  }
  desk.assumed.push(...[...weights].map(([weight, layers]) => `copper: ${weight} on ${layers.join(", ")}`));
  const [source, ...targets] = pads.map((pad) => merged.find(graph.terminalNode.get(logicalPinKey(pad.record.anchor))!));
  const drawn = new Map<number, number>();
  loads.forEach(([, current], index) => drawn.set(targets[index]!, (drawn.get(targets[index]!) ?? 0) + current));
  const dropV = solveNetwork(parts, source!, drawn);
  const apart = pads.slice(1).filter((_, index) => !dropV.has(targets[index]!)).map((pad) => pad.name);
  if (apart.length) throw new BoardInputError(`No copper joins ${pads[0]!.name} to ${listed(apart, MAX_LOADS_SHOWN).join(", ")} yet. Route ${net} first.`);

  const rows = loads.map(([, current], index) => ({ pad: pads[index + 1]!.name, current_a: current, drop_mv: short(dropV.get(targets[index]!)! * 1e3) })).sort((a, b) => b.drop_mv - a.drop_mv);
  const carrying = parts.filter(({ u }) => dropV.has(u)).map((part) => {
    const drop = Math.abs(dropV.get(part.u)! - dropV.get(part.v)!);
    return { ...part, drop, current: drop / part.ohm };
  });
  const largest = [...carrying].filter(({ drop }) => drop > 0).sort((a, b) => b.drop - a.drop).slice(0, LARGEST_SHOWN).map(({ piece, drop, current }) => ({
    ...(piece.kind === "via" ? { via_at_mm: xy(viaOf.get(piece.viaKey!)!.center) } : { track_at_mm: xy(piece.at!), layer: piece.layer, width_mm: mm(piece.widthMm!), length_mm: mm(piece.lengthMm) }),
    current_a: short(current), drop_mv: short(drop * 1e3) }));
  const throughZone = pieces.some((piece) => piece.kind === "zone");
  useResistance(desk);
  desk.formulas.set("net_drop", "Tracks and via barrels of the net as resistors, solved as one network, so tracks side by side share the current. A track inside another one adds no copper; tracks that only partly cover each other count in full, so the real drop can be larger there. Copper inside pads and vias counts as 0 ohm, and so does the way between pads of one part with the same number. Only this net: the way back through ground has a drop of its own.");
  return { net, from: pads[0]!.name, loads: listed(rows, MAX_LOADS_SHOWN), power_mw: short(carrying.reduce((sum, { drop, current }) => sum + drop * current, 0) * 1e3), largest_drops: largest,
    ...(throughZone ? { zones: "This net has a zone. Zones count as 0 ohm here, so the real drop can be larger." } : {}) };
}

// ---- Impedance -----------------------------------------------------------------

function rangeText(form: LineFormId): string {
  const { range, er, name, errorPercent } = LINE_FORMS[form];
  const ratios = Object.entries(range).map(([ratio, [min, max]]) => `${ratio === "farHeight" ? "far_height" : ratio}/height ${min} to ${max}`);
  return `${name}. Valid here for ${ratios.join(", ")}, ${form === "covered_microstrip_pair" ? `cover up to ${MAX_COVER_OF_GAP} times the gap, ` : ""}er ${er.join(" to ")}: within ${errorPercent} % of a field solution of the same cross-sections. Without loss and dispersion. Tolerances of the board come on top.`;
}

function impedance(desk: Desk, item: Calculation): Fields {
  const { assumed } = desk;
  if ((item.width_mm === undefined) === (item.target_ohm === undefined)) throw new BoardInputError("Give width_mm for the impedance, or target_ohm for the width.");
  let line: Omit<LineGeometry, "widthMm" | "gapMm" | "coverMm">;
  let layer: PcbCopperLayerId | undefined;
  if (item.stackup !== undefined) {
    const own = (["height_mm", "far_height_mm", "er", "copper_mm", "copper_oz"] as const).filter((key) => item[key] !== undefined);
    if (own.length) throw new BoardInputError(`The stackup gives ${own.join(", ")}. Leave out either those or stackup.`);
    const stackup = FAB_STACKUPS[item.stackup]!;
    layer = layerOf({ ...desk, board: null }, item.layer);
    const found = lineInStackup(stackup, layer);
    if (!found) throw new BoardInputError(`${item.stackup} has no layer ${layer}. It has ${stackup.copper.map((copper) => copper.layer).join(", ")}.`);
    line = found.line;
    desk.formulas.set(item.stackup, stackup.source);
    assumed.push(`${found.planes.join(" and ")} ${found.planes.length > 1 ? "are planes" : "is a plane"} without gaps along the track`);
    if (found.farEr !== undefined) assumed.push(`er ${line.er} on both sides; the stackup has ${found.farEr} towards the far plane`);
  } else {
    const why = `take it from the stackup of your fabricator, or name one: ${Object.keys(FAB_STACKUPS).join(", ")}`;
    const heightMm = need(item.height_mm, "height_mm", `from the copper to its nearest plane; ${why}`);
    const er = need(item.er, "er", `the relative permittivity of the laminate; ${why}`);
    const heights = item.far_height_mm === undefined ? [heightMm] : [heightMm, item.far_height_mm].sort((a, b) => a - b);
    const kind = heights.length > 1 ? "stripline" as const : "microstrip" as const;
    const copperLayer = item.layer === undefined ? kind === "stripline" ? "In1.Cu" : "F.Cu" : layerOf(desk, item.layer);
    const inner = isInternalCopperLayer(copperLayer);
    if (kind === "stripline" && !inner) throw new BoardInputError(`${item.layer} is an outer layer, so its tracks have a plane on one side only. Leave out far_height_mm, or name an inner layer.`);
    if (kind === "microstrip" && inner && item.cover_mm === undefined) throw new BoardInputError(`${item.layer} is an inner layer, so there is laminate on both sides of its tracks. Give far_height_mm for the plane on the other side, or cover_mm for the laminate there when it has no plane.`);
    line = { kind, heightMm: heights[0]!, ...(heights.length > 1 ? { farHeightMm: heights[1]! } : {}), er, copperMm: copperOf(desk, item, copperLayer) };
    assumed.push(kind === "stripline" ? "planes without gaps above and below the track" : "a plane without gaps under the track, and air above it");
  }
  if (line.kind === "stripline" && item.cover_mm !== undefined) throw new BoardInputError("A track between two planes has no cover. Leave out cover_mm.");
  if (line.kind === "microstrip") {
    if (item.cover_mm === undefined) assumed.push("no solder mask; a mask lowers the impedance, often by 3 to 10 %, and by up to 20 % for a pair with a narrow gap. Give cover_mm to count it");
    else assumed.push(`the cover counts with the er of the laminate, ${line.er}`);
  }
  const geometry = { ...line, ...(item.gap_mm === undefined ? {} : { gapMm: item.gap_mm }), ...(item.cover_mm === undefined ? {} : { coverMm: item.cover_mm }) };
  const solved = item.target_ohm === undefined ? null : widthForImpedance(geometry, item.target_ohm);
  const widthMm = item.width_mm ?? (solved!.ok ? Number(solved!.widthMm.toFixed(3)) : 0);
  const result = solved && !solved.ok ? solved : lineImpedance({ ...geometry, widthMm });
  if (!result.ok) {
    throw new BoardInputError(`No number: ${result.reason}. ${line.kind === "microstrip" && item.cover_mm !== undefined ? "Without cover_mm more shapes are covered, but the result is then too high under a mask. " : ""}` +
      "Change the shape, or ask the impedance calculator of the fabricator or a field solver.");
  }
  desk.formulas.set(result.form, rangeText(result.form));
  return { ...(layer ? { layer } : {}), line: line.kind, width_mm: widthMm, ...(item.gap_mm === undefined ? { ohm: short(result.ohm) } : { gap_mm: item.gap_mm, differential_ohm: short(result.ohm) }),
    height_mm: line.heightMm, ...(line.farHeightMm === undefined ? {} : { far_height_mm: line.farHeightMm }), er: line.er, copper_mm: mm(line.copperMm), formula: result.form, formula_error_percent: LINE_FORMS[result.form].errorPercent };
}

// ---- The rest -------------------------------------------------------------------

function spacing(desk: Desk, item: Calculation): Fields {
  const voltage = need(item.voltage_v, "voltage_v", "DC or peak, between the two conductors");
  desk.formulas.set("spacing", "IPC-2221B, table 6-1, columns B2, B4 and B1. Bare copper up to 3050 m above the sea. Pads and other openings of the solder mask are bare. Insulation that protects people (IEC 60664-1) can need more and is not calculated here.");
  const coated = desk.board?.pcb.board.designRules.electrical?.outerConductors === "coated";
  return { voltage_v: voltage, spacing_mm: { outer_bare: mm(ipc2221SpacingMm(voltage, "B2")), outer_coated: mm(ipc2221SpacingMm(voltage, "B4")), inner: mm(ipc2221SpacingMm(voltage, "B1")) },
    ...(desk.board ? { drc_of_this_board: coated ? "takes outer copper under the solder mask as coated" : "takes all outer copper as bare" } : {}) };
}

function divider(desk: Desk, item: Calculation): Fields {
  const why = "the voltage across both resistors (the output of a regulator), and the one across the lower resistor (its reference)";
  const high = need(item.high_v, "high_v and tap_v", why);
  const tap = need(item.tap_v, "high_v and tap_v", why);
  if (tap >= high) throw new BoardInputError(`tap_v must be lower than high_v, not ${tap} V of ${high} V.`);
  const series = item.series ?? "E96";
  const total = item.total_ohm ?? 100_000;
  if (item.series === undefined) desk.assumed.push("series: E96");
  if (item.total_ohm === undefined) desk.assumed.push("total_ohm: 100000 for both together; a data sheet may ask for less");
  desk.assumed.push("no current flows out of the tap");
  const feedback = item.feedback ?? false;
  desk.formulas.set("divider", "tap_v = high_v * bottom / (top + bottom). error_percent is what the values of the series cost; the tolerance of the resistors comes on top.");
  const found = dividers(high, tap, total, series, feedback, PAIRS_SHOWN);
  if (!found.length) throw new BoardInputError(`No pair of ${series} resistors from ${short(total / 2)} to ${short(total * 2)} ohm together gives this. Change total_ohm.`);
  return { series, pairs: found.map(({ topOhm, bottomOhm, errorPercent }) => ({ top_ohm: topOhm, bottom_ohm: bottomOhm, [feedback ? "output_v" : "tap_v"]: Number(((feedback ? high : tap) * (1 + errorPercent / 100)).toPrecision(5)), error_percent: Number(errorPercent.toFixed(3)) })) };
}

const CALCULATE: Record<Kind, (desk: Desk, item: Calculation) => Fields> = { track, via, net_drop: netDrop, spacing, impedance, divider };

/** Far beyond any board on both sides, and within what the formulas can calculate without an overflow. */
const RANGE = { minimum: 1e-9, maximum: 1e9 };
const positive = (description: string) => ({ type: "number" as const, ...RANGE, description });

export function calculateTool(deps: Pick<BoardToolDeps, "context">): AiTool {
  return boardTool(deps, {
    name: "pcb_calculate", effect: "read",
    description: `Calculate instead of guessing: up to ${MAX_CALCULATIONS} calculations in one call, each {what, ...}. Nothing is changed.\n` +
      "track: width_mm gives the current it carries, current_a the width it needs, both the temperature rise; with length_mm also resistance, drop and power.\n" +
      "via: current of a barrel, its resistance, and how many vias current_a needs.\n" +
      "net_drop: voltage drop and power of a net as it is routed on this board, from one pad to its loads.\n" +
      "spacing: distance for voltage_v by IPC-2221B.\n" +
      "impedance: a track over a plane or between planes, a differential pair with gap_mm; from width_mm, or the width for target_ohm.\n" +
      "divider: standard resistors for a divider or a regulator's feedback.\n" +
      "Every result names its formula and lists what was assumed; outside the range of a formula you get the reason instead of a number.",
    common: DESIGN_ID,
    properties: {
      calculations: { type: "array", minItems: 1, maxItems: MAX_CALCULATIONS, items: { type: "object", required: ["what"], additionalProperties: false, properties: {
        what: { type: "string", enum: [...KINDS] },
        layer: { type: "string", description: "F.Cu, In1.Cu, …, or outer or inner. Sets the copper weight." },
        current_a: positive("track, via."),
        width_mm: positive("track, impedance."),
        length_mm: positive("track; for a via its length, default the board thickness."),
        temp_rise_c: positive("Allowed rise. Default: rule of the board, else 10."),
        copper_oz: positive("Default: weight of that layer on this board."),
        copper_mm: positive("Instead of copper_oz."),
        copper_temp_c: { type: "number", minimum: -55, maximum: 200, description: "For the resistance. Default 20." },
        drill_mm: positive("via: finished hole."),
        plating_mm: positive("Copper on the wall of a via. Default 0.018."),
        net: { type: "string", description: "net_drop." },
        from: { type: "string", description: "net_drop: the pad that feeds the net, e.g. J1.1." },
        loads_a: { type: "object", additionalProperties: { type: "number", ...RANGE }, description: "net_drop: current each pad draws, e.g. {\"U1.3\": 0.5}." },
        voltage_v: { type: "number", minimum: 0, maximum: MAX_DECLARED_VOLTAGE_V, description: "spacing: DC or peak." },
        stackup: { type: "string", enum: Object.keys(FAB_STACKUPS), description: "impedance: heights, er and copper of this JLCPCB stackup (4 layers, 1.6 mm), with layer. Instead of the next three." },
        height_mm: positive("impedance: copper to the nearest plane."),
        far_height_mm: positive("impedance: copper to the plane on the other side, for a track between planes."),
        er: { type: "number", minimum: 1, description: "impedance: relative permittivity of the laminate, from the fabricator." },
        cover_mm: positive("impedance: solder mask, or laminate, above an outer track."),
        gap_mm: positive("impedance: edge to edge in a differential pair."),
        target_ohm: positive("impedance: solve for the width. Differential when gap_mm is given."),
        high_v: positive("divider: across both resistors; a regulator's output."),
        tap_v: positive("divider: across the lower resistor; a regulator's reference."),
        feedback: { type: "boolean", description: "divider: tap_v is a reference, so the error is that of high_v." },
        series: { type: "string", enum: ["E24", "E96"], description: "Default E96." },
        total_ohm: positive("divider: wanted sum, met within a factor of 2. Default 100000."),
      } } },
    },
    required: ["calculations"],
    async execute(context, args, designer) {
      const items = args.calculations as Calculation[];
      const board = typeof args.designId === "string" ? await readBoard(designer, args) : null;
      const formulas = new Map<string, string>();
      let conductors: ReviewBoard | null = null;
      const copper = () => conductors ??= new ReviewBoard(new BoardModel({ ...board!.pcb, traces: uncoveredTraces(board!.pcb.traces) }, board!.courtyards), null, { currentsA: new Map(), temperatureRiseC: null, limits: {} });
      const failed: Array<{ which: string; why: string }> = [];
      const results = items.map((item, index) => {
        const desk: Desk = { board, copper, assumed: [], formulas };
        const row = { n: index + 1, what: item.what };
        try {
          const foreign = Object.keys(item).filter((key) => key !== "what" && !FIELDS[item.what].includes(key as keyof Calculation));
          if (foreign.length) throw new BoardInputError(`${item.what} does not use ${foreign.join(", ")}. It takes ${FIELDS[item.what].join(", ")}.`);
          const answer = CALCULATE[item.what](desk, item);
          return { ...row, ...answer, ...(desk.assumed.length ? { assumed: desk.assumed } : {}) };
        } catch (error) {
          if (!(error instanceof BoardInputError)) throw error;
          failed.push({ which: `${index + 1} (${item.what})`, why: error.message });
          return { ...row, error: error.message };
        }
      });
      const first = failed[0] && `Calculation ${failed[0].which}: ${failed[0].why}`;
      if (failed.length === items.length) return refusal(context, "invalid_arguments", items.length === 1 ? failed[0]!.why : `None of the ${items.length} was calculated. ${first}`, { results });
      return success(context, `${items.length - failed.length} of ${items.length} calculated.${first ? ` ${first}` : ""}`, { results, formulas: Object.fromEntries(formulas) });
    },
  });
}
