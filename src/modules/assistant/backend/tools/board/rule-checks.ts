import { DEFAULT_BOARD_THICKNESS_MM, type DrcRuleCode, type DrcSeverity, type PcbBoardSettings, type PcbCopperLayerId, type PcbDesignRules, type PcbNetClass } from "../../../../../sdks/designer";
import { resolveDiffPairsFull } from "../../../../../shared/drc/diff-pair-resolver";
import { fabPresetOn, type PcbFabPreset } from "../../../../../shared/drc/fab-presets";
import { ALL_PAIR_KINDS, boardClearanceByPairKind, POUR_KINDS } from "../../../../../shared/drc/rule-compile";
import { createRuleResolver } from "../../../../../shared/drc/rule-resolver";
import { DEFAULT_SEVERITY_BY_CODE, severityRank } from "../../../../../shared/drc/severity";
import { below, exceeds } from "../../../../../shared/pcb-geometry/tolerance";
import { BoardModel, mm } from "./board-model";

type Fields = Record<string, unknown>;
interface RuleField { block: "minimums" | "clearance" | "silkscreen" | "solderMask" | "outline"; key: string; fab?: keyof PcbFabPreset }

/** Tool argument → where the board stores it, and the fab limit it is compared with. */
export const MINIMUM_FIELDS = {
  track_width_mm: { block: "minimums", key: "traceWidthMm", fab: "minTraceWidthMm" },
  via_diameter_mm: { block: "minimums", key: "viaDiameterMm", fab: "minPadMm" },
  via_drill_mm: { block: "minimums", key: "viaDrillMm", fab: "minDrillMm" },
  drill_mm: { block: "minimums", key: "drillSizeMm", fab: "minDrillMm" },
  annular_ring_mm: { block: "minimums", key: "annularRingMm", fab: "minAnnularRingMm" },
  hole_to_hole_mm: { block: "minimums", key: "holeToHoleMm", fab: "holeToHoleViaMm" },
  clearance_floor_mm: { block: "minimums", key: "clearanceMm", fab: "minClearanceMm" },
  mask_bridge_mm: { block: "solderMask", key: "minBridgeMm", fab: "maskDamMm" },
  board_web_mm: { block: "outline", key: "minWebMm" },
} as const satisfies Record<string, RuleField>;
export const CLEARANCE_FIELDS = {
  track_to_track_mm: { block: "clearance", key: "traceToTraceMm", fab: "minClearanceMm" },
  track_to_pad_mm: { block: "clearance", key: "traceToPadMm", fab: "minClearanceMm" },
  pad_to_pad_mm: { block: "clearance", key: "padToPadMm", fab: "minClearanceMm" },
  track_to_via_mm: { block: "clearance", key: "traceToViaMm", fab: "minClearanceMm" },
  via_to_via_mm: { block: "clearance", key: "viaToViaMm", fab: "minClearanceMm" },
  zone_to_copper_mm: { block: "clearance", key: "pourToCopperMm", fab: "minClearanceMm" },
  copper_to_edge_mm: { block: "clearance", key: "copperToBoardEdgeMm", fab: "boardEdgeRoutedMm" },
  copper_to_hole_mm: { block: "clearance", key: "copperToHoleMm", fab: "minNpthToCopperMm" },
  hole_to_edge_mm: { block: "clearance", key: "holeToBoardEdgeMm" },
  silk_to_mask_mm: { block: "silkscreen", key: "silkToMaskClearanceMm", fab: "silkToMaskMm" },
  silk_to_edge_mm: { block: "silkscreen", key: "silkToBoardEdgeMm" },
} as const satisfies Record<string, RuleField>;
const GROUPS: ReadonlyArray<[string, Record<string, RuleField>]> = [["minimums", MINIMUM_FIELDS], ["clearances", CLEARANCE_FIELDS]];

function stored(rules: PcbDesignRules, { block, key }: RuleField): number | undefined {
  return (rules[block] as Record<string, number | undefined> | undefined)?.[key];
}

/** The rules with the given arguments put in place; everything else as it is stored. */
export function withRules(rules: PcbDesignRules, fields: Record<string, RuleField>, values: Record<string, number | undefined>): PcbDesignRules {
  const next = structuredClone(rules) as unknown as Record<string, Record<string, number>>;
  for (const [name, { block, key }] of Object.entries(fields)) {
    if (values[name] !== undefined) next[block] = { ...next[block], [key]: values[name] };
  }
  return next as unknown as PcbDesignRules;
}

/**
 * What the fab can make, as board minimums. Holes: the via spacing, because the larger one for component
 * holes is a fab check of its own (FAB_HOLE_TO_HOLE), as is the larger ring of component holes.
 */
export function fabMinimums(preset: PcbFabPreset): Record<string, number> {
  return Object.fromEntries(Object.entries(MINIMUM_FIELDS as Record<string, RuleField>)
    .flatMap(([name, { block, fab }]) => block === "minimums" && fab ? [[name, preset[fab] as number]] : []));
}

/** The fab's limits on these copper layers, on all of them by default. Heavier copper needs more, so the heaviest layer decides. */
export function presetOf(board: PcbBoardSettings, layers: readonly PcbCopperLayerId[] = board.layerCount > 2 ? ["F.Cu", "In1.Cu"] : ["F.Cu"]): PcbFabPreset | null {
  return layers.flatMap((layer) => fabPresetOn(layer, board) ?? []).reduce<PcbFabPreset | null>((most, preset) => most && most.minTraceWidthMm >= preset.minTraceWidthMm ? most : preset, null);
}

export function ruleValues(rules: PcbDesignRules): Fields {
  return Object.fromEntries(GROUPS.flatMap(([group, fields]) => Object.entries(fields).map(([name, field]) => [`${group}.${name}`, stored(rules, field) ?? null])));
}

export interface Change { what: string; before: unknown; after: unknown }

export function changedValues(before: Fields, after: Fields, prefix = ""): Change[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((name) =>
    JSON.stringify(before[name] ?? null) === JSON.stringify(after[name] ?? null) ? [] : [{ what: `${prefix}${name}`, before: before[name] ?? null, after: after[name] ?? null }]);
}

/** `key` names the rule whatever it is called now, and `by` says how far it is off, so an edit can be judged by what it made worse. */
interface Finding { key: string; by: number; line: string }

export function newFindings(before: readonly Finding[], after: readonly Finding[]): string[] {
  const known = new Map(before.map(({ key, by }) => [key, by]));
  return after.filter(({ key, by }) => exceeds(by, known.get(key) ?? 0)).map(({ line }) => line);
}

const viaRing = (netClass: Pick<PcbNetClass, "viaDiameterMm" | "viaDrillMm">) => mm((netClass.viaDiameterMm - netClass.viaDrillMm) / 2);

/** Every rule of the board that asks for less than its fabricator can make. */
export function belowFabMinimum(board: PcbBoardSettings): Finding[] {
  const preset = presetOf(board);
  if (!preset) return [];
  const { designRules, netClasses, drcRules = [], diffPairs = [], boardThicknessMm = DEFAULT_BOARD_THICKNESS_MM } = board;
  const rows: Array<[string, string, number | undefined, number | undefined]> = [
    ...GROUPS.flatMap(([group, fields]) => Object.entries(fields).map(([name, field]): [string, string, number | undefined, number | undefined] =>
      ["", `${group}.${name}`, stored(designRules, field), field.fab && preset[field.fab] as number | undefined])),
    ...netClasses.flatMap(({ id, name, ...item }): Array<[string, string, number, number]> => [
      [`${id} width`, `class ${name} track_width_mm`, item.traceWidthMm, preset.minTraceWidthMm], [`${id} via`, `class ${name} via_diameter_mm`, item.viaDiameterMm, preset.minPadMm],
      [`${id} drill`, `class ${name} via_drill_mm`, item.viaDrillMm, preset.minDrillMm], [`${id} ring`, `class ${name} via ring`, viaRing(item), preset.minAnnularRingMm]]),
    ...drcRules.flatMap((rule): Array<[string, string, number, number | undefined]> => rule.enabled && rule.constraint.kind === "clearance"
      ? [[rule.id, `scoped rule ${rule.name}`, rule.constraint.mm, presetOf(board, rule.scopes.find((scope) => scope.kind === "layer")?.layers)?.minClearanceMm]] : []),
    ...diffPairs.map((pair): [string, string, number | undefined, number] => [pair.id, `pair ${pair.name} gap_mm`, pair.gapMm, preset.minClearanceMm]),
  ];
  return [
    ...rows.flatMap(([id, what, value, limit]) => value !== undefined && limit !== undefined && below(value, limit)
      ? [{ key: id || what, by: limit - value, line: `${what} is ${mm(value)} mm; ${preset.name} makes ${limit} mm at the least.` }] : []),
    ...netClasses.flatMap((item) => {
      const ratio = boardThicknessMm / item.viaDrillMm;
      return exceeds(ratio, preset.maxAspectRatio) ? [{ key: `${item.id} ratio`, by: ratio - preset.maxAspectRatio,
        line: `class ${item.name} via_drill_mm is ${mm(item.viaDrillMm)} mm in a ${boardThicknessMm} mm board, ${ratio.toFixed(1)}:1; ${preset.name} plates ${preset.maxAspectRatio}:1 at the most.` }] : [];
    }),
  ];
}

/** Rules that cannot hold together, so copper that follows one of them breaks another. */
export function contradictions(model: BoardModel): Finding[] {
  const { board, netNames } = model.pcb;
  const { minimums } = board.designRules;
  const drill = Math.max(minimums.viaDrillMm, minimums.drillSizeMm);
  const resolver = createRuleResolver(board, netNames, { validCopperLayers: model.layers });
  return [
    ...board.netClasses.flatMap((item) => {
      const name = `class ${item.name}`;
      if (item.viaDrillMm >= item.viaDiameterMm) return [{ key: `${item.id} via`, by: Infinity, line: `${name}: the via drill ${mm(item.viaDrillMm)} mm is not smaller than the via diameter ${mm(item.viaDiameterMm)} mm.` }];
      return ([["track_width_mm", item.traceWidthMm, minimums.traceWidthMm], ["via_diameter_mm", item.viaDiameterMm, minimums.viaDiameterMm],
        ["via_drill_mm", item.viaDrillMm, drill], ["via ring", viaRing(item), minimums.annularRingMm]] as const)
        .flatMap(([what, value, limit]) => below(value, limit) ? [{ key: `${item.id} ${what}`, by: limit - value,
          line: `${name}: ${what} ${mm(value)} mm is below the board minimum ${mm(limit)} mm, so every ${what === "track_width_mm" ? "track" : "via"} of this class would be a DRC error.` }] : []);
    }),
    ...resolveDiffPairsFull(board.diffPairs, netNames).pairs.flatMap((pair) => {
      const gap = pair.gapMm ?? model.netClass(pair.pNetId).diffPairGapMm;
      if (gap === undefined) return [];
      const least = model.layers.map((layer) => resolver.clearanceOutsideAreas("traceToTrace", layer, pair.pNetId, pair.nNetId))
        .reduce((one, other) => (other.mm < one.mm ? other : one));
      const reason = least.mm > least.ordinaryMm ? "the voltage between the two nets" : least.rule ? `scoped rule ${least.rule.name}` : "minimums.clearance_floor_mm";
      return below(gap, least.mm) ? [{ key: `${pair.pNetId} ${pair.nNetId}`, by: least.mm - gap,
        line: `pair ${model.netName(pair.pNetId)} / ${model.netName(pair.nNetId)}: its gap ${mm(gap)} mm is below the ${mm(least.mm)} mm that ${reason} asks for, so the coupled run would be a DRC error.` }] : [];
    }),
  ];
}

/** Smallest implicit pair limit, before either net class raises it (contract 05 §4). */
export function minimumPairClearance(rules: PcbDesignRules): number {
  const byKind = boardClearanceByPairKind(rules);
  const pairs = ALL_PAIR_KINDS.filter((kind) => !POUR_KINDS.has(kind));
  return Math.max(rules.minimums.clearanceMm ?? 0, Math.min(...pairs.map((kind) => byKind[kind])));
}

function loweredValues(before: PcbBoardSettings, after: PcbBoardSettings): Array<{ what: string; was: number; is: number }> {
  const now = ruleValues(after.designRules);
  const lowered = Object.entries(ruleValues(before.designRules)).flatMap(([what, was]) => {
    const is = now[what];
    return typeof was === "number" && typeof is === "number" && below(is, was) ? [{ what, was, is }] : [];
  });
  const oldClasses = new Map(before.netClasses.map((item) => [item.id, item]));
  const oldFloor = minimumPairClearance(before.designRules);
  const newFloor = minimumPairClearance(after.designRules);
  for (const item of after.netClasses) {
    const prior = oldClasses.get(item.id);
    if (!prior || !below(item.clearanceMm, prior.clearanceMm)) continue;
    const was = Math.max(oldFloor, prior.clearanceMm);
    const is = Math.max(newFloor, item.clearanceMm);
    if (below(is, was)) lowered.push({ what: `class ${item.name} effective clearance_mm`, was, is });
  }
  return lowered;
}

const effectiveSeverity = (board: PcbBoardSettings, code: DrcRuleCode): DrcSeverity | "ignore" => board.drcSeverityOverrides?.[code] ?? DEFAULT_SEVERITY_BY_CODE[code];
const rank = (severity: DrcSeverity | "ignore") => severity === "ignore" ? -1 : severityRank(severity);

/** What this edit made DRC stop catching, or catch less of. An edit that only hides errors must read like one. */
export function weakenedChecks(before: PcbBoardSettings, after: PcbBoardSettings): string[] {
  // Another fab judges every rule anew; that is no weaker check of this edit.
  const newlyBelow = before.fabricator === after.fabricator ? newFindings(belowFabMinimum(before), belowFabMinimum(after)) : [];
  const boardClearance = boardClearanceByPairKind(after.designRules);
  const fab = presetOf(before);
  return [
    ...(fab && after.fabricator === "custom" ? [`fabricator: no fab limits are checked any more; they were those of ${fab.name}.`] : []),
    ...newlyBelow,
    ...loweredValues(before, after).filter(({ what }) => !newlyBelow.some((line) => line.startsWith(`${what} is `))).map(({ what, was, is }) => `${what} is now ${mm(is)} mm (was ${mm(was)} mm), so DRC accepts less than before.`),
    ...(Object.keys(DEFAULT_SEVERITY_BY_CODE) as DrcRuleCode[]).flatMap((code) => {
      const [was, is] = [effectiveSeverity(before, code), effectiveSeverity(after, code)];
      return rank(is) < rank(was) ? [is === "ignore" ? `${code} is turned off: DRC does not report it any more (was ${was}).` : `${code} is now only ${is} (was ${was}).`] : [];
    }),
    ...(before.drcRules ?? []).flatMap((rule) => rule.enabled && !after.drcRules?.some((item) => item.id === rule.id && item.enabled) ? [`scoped rule ${rule.name} does not count any more.`] : []),
    ...(after.drcRules ?? []).flatMap((rule) => {
      if (!rule.enabled || rule.constraint.kind !== "clearance") return [];
      const { mm: value } = rule.constraint;
      const old = before.drcRules?.find((item) => item.id === rule.id);
      if (old?.enabled && old.constraint.kind === "clearance" && old.constraint.mm <= value && JSON.stringify([old.scopes, old.priority]) === JSON.stringify([rule.scopes, rule.priority])) return [];
      const named = rule.scopes.flatMap((scope) => scope.kind === "pairKind" ? scope.pairKinds : []);
      const kinds = named.length ? named : ALL_PAIR_KINDS.filter((kind) => !POUR_KINDS.has(kind));
      // A rule also overrules the class of the other net, so every class counts, whatever the rule names.
      const asked = [...kinds.map((kind): [string, number] => [kind, boardClearance[kind]]), ...after.netClasses.map((item): [string, number] => [`class ${item.name}`, item.clearanceMm])].filter(([, limit]) => below(value, limit));
      return asked.length ? [`scoped rule ${rule.name} lets clearance go down to ${mm(value)} mm where the board asks for up to ${mm(Math.max(...asked.map(([, limit]) => limit)))} mm (${asked.map(([what]) => what).join(", ")}).`] : [];
    }),
  ];
}
