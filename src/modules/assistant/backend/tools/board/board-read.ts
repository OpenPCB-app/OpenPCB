import type { AiTool } from "agentkit/core";
import type { DesignerSchematicProjection, DrcReport, DrcViolation, PcbFreeHole, PcbFreePad, PcbKeepout, PcbOverlayShape, PcbOverlayText, PcbPointMm, PcbTrace, PcbZone } from "../../../../../sdks/designer";
import { RULE_CLASS_BY_CODE } from "../../../../../shared/drc/severity";
import { flattenOutline } from "../../../../../shared/pcb-geometry/outline-geometry";
import { byRelevance, checkBoard, countByRule, endpointName, footprintFindings, footprintNote, isInside, splitFindings, violationNets, violationRefs, violationRow } from "./board-checks";
import { uncheckedElectrical } from "../../../../../shared/drc/unchecked-electrical";
import { boardTool, readBoard, success, type BoardToolDeps } from "./board-edit";
import { areaBox, BoardInputError, boxesOverlap, boxOf, circleOf, mm, padSize, suggest, xy, type BoardModel, type Box } from "./board-model";
import { cutoutRow } from "./board-setup-tool";
import { AREA_SCHEMA } from "./copper-tool";

type Fields = Record<string, unknown>;
type ReadDeps = Pick<BoardToolDeps, "context">;

const SECTIONS = ["components", "pads", "nets", "unrouted", "tracks", "vias", "zones", "keepouts", "features", "rules"] as const;
type Section = (typeof SECTIONS)[number];
const DEFAULT_SECTIONS: Section[] = ["components", "unrouted"];
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
export const FRAME = "Millimetres; x to the right, y up; angles counter-clockwise, seen from the top side, also for parts on the bottom.";

export const LIST_PROPERTIES = {
  limit: { type: "integer" as const, minimum: 1, maximum: MAX_LIMIT, description: `Rows per list. Default ${DEFAULT_LIMIT}.` },
  offset: { type: "integer" as const, minimum: 0, description: "Rows to skip, to read on after a list that was not complete." },
};
const FILTER_PROPERTIES = {
  nets: { type: "array" as const, items: { type: "string" as const }, description: "Only these nets; * matches any text, e.g. USB_*." },
  refs: { type: "array" as const, items: { type: "string" as const }, description: "Only these components, e.g. U1." },
  area: { ...AREA_SCHEMA, description: "Only what touches this rectangle." },
};

interface Filter { nets: Set<string> | null; placements: Set<string> | null; layer: string | null; area: Box | null }

export function boardStateTool(deps: ReadDeps): AiTool {
  return boardTool(deps, {
    name: "designer_get_pcb_state", effect: "read",
    description: "Read the PCB: board size, layers and counts, plus the lists you ask for with `include`. components = position, rotation, side, occupied area; " +
      "pads = position, size along x and y, layers and net of every pad; nets = net class, pads, routed length, vias and open connections of each net; unrouted = missing connections with both ends; " +
      "tracks, vias, zones (filled copper areas), keepouts, features (holes, free pads with their size before rotation, texts, drawings), rules (net classes, clearances, minimums, pairs, length groups). " +
      "Filter by component, net, layer or area to keep the answer small. The ids are the ones the pcb_ tools take. Coordinates are millimetres, x right, y up.",
    properties: {
      include: { type: "array", items: { type: "string", enum: [...SECTIONS] }, description: `Default: ${DEFAULT_SECTIONS.join(", ")}.` },
      ...FILTER_PROPERTIES,
      layer: { type: "string", description: "Only this copper layer, e.g. F.Cu." },
      ...LIST_PROPERTIES,
    },
    async execute(context, args, designer) {
      const board = await readBoard(designer, args);
      const include = new Set((args.include as Section[] | undefined) ?? DEFAULT_SECTIONS);
      const schematic = include.has("components") ? await designer.getSchematicProjection(board.pcb.designId) : null;
      const data = describeBoard(board, schematic, include, filterOf(board, args), pageOf(args));
      const { components, unrouted_connections: open } = data.counts as Record<string, number>;
      return success(context, `PCB revision ${board.pcb.revision}: ${components} components, ${board.pcb.traces.length} tracks, ${open} open connections.`, data,
        { warnings: board.pcb.warnings });
    },
  });
}

export function pageOf(args: Fields): { limit: number; offset: number } {
  return { limit: typeof args.limit === "number" ? args.limit : DEFAULT_LIMIT, offset: typeof args.offset === "number" ? args.offset : 0 };
}

function filterOf(board: BoardModel, args: Fields): Filter {
  const nets = args.nets as string[] | undefined;
  const refs = args.refs as string[] | undefined;
  return { nets: nets ? new Set(nets.flatMap((name) => board.netsMatching(name))) : null, placements: refs ? new Set(refs.map((ref) => board.placement(ref).id)) : null,
    layer: typeof args.layer === "string" ? board.layer(args.layer) : null, area: areaBox(args.area) };
}

/** A page of rows; when rows are missing, the count and the next offset say so. */
export function page<T>(rows: readonly T[], { limit, offset }: { limit: number; offset: number }, show: (row: T) => unknown): unknown {
  const shown = rows.slice(offset, offset + limit).map(show);
  if (offset === 0 && shown.length === rows.length) return shown;
  const next = offset + shown.length;
  return { rows: shown, total: rows.length, ...(next < rows.length ? { next_offset: next } : {}) };
}

export function describeBoard(
  board: BoardModel, schematic: DesignerSchematicProjection | null, include: ReadonlySet<Section>, filter: Filter, paging: { limit: number; offset: number },
): Fields {
  const { pcb } = board;
  const settings = pcb.board;
  const { nets, placements, layer, area } = filter;
  const onNet = (netId: string | null) => !nets || (netId !== null && nets.has(netId));
  const inArea = (box: Box | null) => !area || (box !== null && boxesOverlap(box, area));
  const points = (box: Box) => [mm(box.minX), mm(box.minY), mm(box.maxX), mm(box.maxY)];
  const padsShown = () => board.pads.filter((pad) => onNet(pad.netId) && inArea(pad.record.bounds) && (!layer || (pad.layers as string[]).includes(layer)) &&
    (!placements || (pad.record.anchor.kind === "pad" && placements.has(pad.record.anchor.placementId))));
  const values = new Map(schematic?.parts.map((part) => [part.id, part.value]));
  const sections: Record<Section, () => unknown> = {
    components: () => page(pcb.placements.filter((item) => (!placements || placements.has(item.id)) && inArea(board.extent(item)) &&
      (!nets || board.padsOf(item.id).some((pad) => onNet(pad.netId)))), paging, (item) => {
      const box = board.extent(item);
      return { ref: item.reference, value: values.get(item.partId), footprint: item.footprint.name, at_mm: xy(item.positionMm), rotation_deg: mm(item.rotationDeg),
        side: board.side(item), ...(box ? { occupies_mm: points(box), ...(boxesOverlap(box, board.box) ? {} : { off_board: true }) } : {}) };
    }),
    pads: () => page(padsShown(), paging, (pad) => ({ pad: pad.name, net: pad.net, at_mm: xy(pad.centerMm), ...padSize(pad), layers: pad.layers, ...(pad.record.drillMm ? { drill_mm: mm(pad.record.drillMm) } : {}) })),
    nets: () => netRows(board, onNet, paging),
    unrouted: () => page(pcb.ratsnest.filter((item) => onNet(item.netId) && inArea(boxOf([item.fromMm, item.toMm])) && (!placements ||
      [item.from, item.to].some((end) => end.kind === "pad" && placements.has(end.placementId)))), paging, (item) => ({ net: board.netName(item.netId),
      from: endpointName(board, item.from), to: endpointName(board, item.to), from_mm: xy(item.fromMm), to_mm: xy(item.toMm),
      distance_mm: mm(Math.hypot(item.fromMm.x - item.toMm.x, item.fromMm.y - item.toMm.y)) })),
    tracks: () => page(pcb.traces.filter((item) => onNet(item.netId) && (!layer || item.layer === layer) && inArea(trackBox(item))), paging, (item) => ({
      id: item.id, net: board.netName(item.netId), layer: item.layer, width_mm: mm(item.widthMm), points_mm: item.pointsNm.map((point) => xy({ x: point.x / 1e6, y: point.y / 1e6 })) })),
    vias: () => page(pcb.vias.filter((item) => onNet(item.netId) && inArea({ minX: item.centerMm.x - item.diameterMm / 2, minY: item.centerMm.y - item.diameterMm / 2,
      maxX: item.centerMm.x + item.diameterMm / 2, maxY: item.centerMm.y + item.diameterMm / 2 })), paging, (item) => ({ id: item.id, net: board.netName(item.netId), at_mm: xy(item.centerMm),
      diameter_mm: mm(item.diameterMm), drill_mm: mm(item.drillMm), ...(item.viaType === "through" ? {} : { type: item.viaType, layers: [item.fromLayer, item.toLayer] }), protection: item.protection })),
    zones: () => page(pcb.zones.filter((item) => onNet(item.netId) && (!layer || item.layer === layer) &&
      inArea(item.region.kind === "board" ? board.box : boxOf(item.region.pointsMm))), paging, (item) => zoneRow(board, item)),
    keepouts: () => page(pcb.keepouts.filter((item) => (!layer || (item.layers as string[]).includes(layer)) && inArea(boxOf(item.pointsMm))), paging, keepoutRow),
    features: () => ({
      holes: page(pcb.freeHoles, paging, holeRow),
      free_pads: page(pcb.freePads, paging, (item) => freePadRow(board, item)),
      texts: page(pcb.overlayTexts, paging, textRow),
      drawings: page(pcb.overlayShapes, paging, drawingRow),
    }),
    rules: () => ruleRows(board),
  };
  return {
    design_id: pcb.designId, design_revision: pcb.revision, frame: FRAME,
    board: { width_mm: mm(settings.outline.widthMm), height_mm: mm(settings.outline.heightMm), outline: settings.outline.kind, occupies_mm: points(board.box),
      ...(settings.outline.kind === "rect" ? {} : { outline_points_mm: flattenOutline(settings.outline).slice(0, 80).map(xy) }), cutouts: (settings.cutouts ?? []).map(cutoutRow),
      copper_layers: board.layers, thickness_mm: settings.boardThicknessMm ?? null, fabricator: settings.fabricator,
      mask_expansion_mm: settings.solderMaskExpansionMm, paste_expansion_mm: settings.solderPasteExpansionMm },
    counts: { components: pcb.placements.length, nets: Object.keys(pcb.netNames).length, unrouted_connections: pcb.ratsnest.length, tracks: pcb.traces.length, vias: pcb.vias.length,
      zones: pcb.zones.length, keepouts: pcb.keepouts.length, holes: pcb.freeHoles.length, free_pads: pcb.freePads.length,
      ...(pcb.unresolvedFootprints.length ? { components_without_footprint: pcb.unresolvedFootprints.map((item) => item.reference) } : {}) },
    ...Object.fromEntries(SECTIONS.filter((name) => include.has(name)).map((name) => [name, sections[name]()])),
  };
}

function trackBox(trace: PcbTrace): Box {
  const box = boxOf(trace.pointsNm.map((point) => ({ x: point.x / 1e6, y: point.y / 1e6 })));
  const reach = trace.widthMm / 2;
  return { minX: box.minX - reach, minY: box.minY - reach, maxX: box.maxX + reach, maxY: box.maxY + reach };
}

export function trackLengthMm(trace: PcbTrace): number {
  return trace.pointsNm.reduce((sum, point, index) => index ? sum + Math.hypot(point.x - trace.pointsNm[index - 1]!.x, point.y - trace.pointsNm[index - 1]!.y) / 1e6 : 0, 0);
}

export function zoneRow(board: BoardModel, zone: PcbZone): Fields {
  return { id: zone.id, name: zone.name, net: board.netName(zone.netId) ?? zone.netName, layer: zone.layer, ...(zone.region.kind === "board" ? {} : { priority: zone.priority }),
    region: zone.region.kind === "board" ? "whole board" : { ...outlineRow(zone.region.pointsMm), ...(zone.region.holesMm?.length ? { holes_mm: zone.region.holesMm.map((ring) => ring.map(xy)) } : {}) },
    pad_connection: zone.padConnection ?? "solid", ...(zone.clearanceMm ? { clearance_mm: zone.clearanceMm } : {}), ...(zone.minWidthMm ? { min_width_mm: zone.minWidthMm } : {}),
    ...(zone.thermal ? { thermal_gap_mm: zone.thermal.gapMm, thermal_spoke_mm: zone.thermal.spokeWidthMm } : {}),
    ...(zone.islandRemoval === undefined ? {} : typeof zone.islandRemoval === "string" ? { island_removal: zone.islandRemoval } : { min_island_mm2: zone.islandRemoval.minAreaMm2 }),
    ...(zone.enabled ? {} : { enabled: false }), ...(zone.lockedAt ? { locked: true } : {}), ...(zone.netName && !zone.netId ? { problem: "This net does not exist, so the zone makes no copper." } : {}) };
}

const locked = (item: { lockedAt: string | null }) => item.lockedAt ? { locked: true } : {};

export function keepoutRow(item: PcbKeepout): Fields {
  return { id: item.id, name: item.name, layers: item.layers, forbids: Object.entries(item.restrictions).filter(([, on]) => on).map(([key]) => key), ...outlineRow(item.pointsMm),
    ...(item.enabled ? {} : { enabled: false }), ...locked(item) };
}

/** A circle as it was asked for: its centre and radius, not the many points it is stored as. */
function outlineRow(points: readonly PcbPointMm[]): Fields {
  const circle = circleOf(points);
  return circle ? { points_mm: [xy(circle.center)], radius_mm: mm(circle.radiusMm) } : { points_mm: points.map(xy) };
}

export function holeRow(item: PcbFreeHole): Fields {
  return { id: item.id, at_mm: xy(item.centerMm), drill_mm: mm(item.drillMm), ...(item.drillSlot ? { slot: item.drillSlot } : {}), ...locked(item) };
}

export function freePadRow(board: BoardModel, item: PcbFreePad): Fields {
  return { id: item.id, type: item.padType, shape: item.shape, ...(item.shape === "roundrect" && item.roundrectRatio !== undefined ? { roundrect_ratio: item.roundrectRatio } : {}), net: board.netName(item.netId),
    at_mm: xy(item.centerMm), size_mm: [mm(item.widthMm), mm(item.heightMm)], rotation_deg: mm(item.rotationDeg), layer: item.layer, ...(item.drillMm ? { drill_mm: mm(item.drillMm) } : {}),
    ...(item.solderMaskExpansionMm === null ? {} : { mask_expansion_mm: item.solderMaskExpansionMm }), ...locked(item) };
}

export function textRow(item: PcbOverlayText): Fields {
  return { id: item.id, text: item.text, layer: item.layer, at_mm: xy(item.positionMm), height_mm: mm(item.fontSizeMm), rotation_deg: mm(item.rotationDeg),
    ...(item.justify === "center" ? {} : { align: item.justify }), ...(item.mirror ? { mirrored: true } : {}), ...locked(item) };
}

export function drawingRow(item: PcbOverlayShape): Fields {
  return { id: item.id, kind: item.kind, layer: item.layer, points_mm: item.pointsMm.map(xy), stroke_mm: mm(item.strokeWidthMm), fill: item.fill, ...locked(item) };
}

const MAX_PADS_PER_NET = 60;

function netRows(board: BoardModel, onNet: (netId: string | null) => boolean, paging: { limit: number; offset: number }): unknown {
  const { pcb } = board;
  const pads = new Map<string, Set<string>>();
  for (const pad of board.pads) if (pad.netId) pads.set(pad.netId, (pads.get(pad.netId) ?? new Set()).add(pad.name));
  const count = (rows: ReadonlyArray<{ netId: string | null }>, netId: string) => rows.filter((row) => row.netId === netId).length;
  return page(Object.keys(pcb.netNames).filter(onNet), paging, (netId) => {
    const names = [...(pads.get(netId) ?? [])];
    const traces = pcb.traces.filter((trace) => trace.netId === netId);
    return { net: pcb.netNames[netId], class: board.netClass(netId).name, pads: names.slice(0, MAX_PADS_PER_NET), ...(names.length > MAX_PADS_PER_NET ? { more_pads: names.length - MAX_PADS_PER_NET } : {}),
      open_connections: count(pcb.ratsnest, netId), track_length_mm: mm(traces.reduce((sum, trace) => sum + trackLengthMm(trace), 0)), vias: count(pcb.vias, netId),
      ...(pcb.zones.some((zone) => zone.netId === netId) ? { zones: count(pcb.zones, netId) } : {}) };
  });
}

export function ruleRows(board: BoardModel): Fields {
  const { designRules, netClasses, perNetClassAssignments = {}, diffPairs = [], lengthMatchGroups = [], drcRules = [], drcSeverityOverrides = {} } = board.pcb.board;
  const { clearance, minimums, ...more } = designRules;
  const names = (ids: readonly string[]) => ids.map((id) => board.netName(id) ?? id);
  return {
    clearance_mm: clearance, minimum_mm: minimums, ...more,
    net_classes: netClasses.map((item, index) => ({ name: item.name, ...(index === 0 ? { default: true } : {}), track_width_mm: item.traceWidthMm, clearance_mm: item.clearanceMm,
      via_diameter_mm: item.viaDiameterMm, via_drill_mm: item.viaDrillMm, ...(item.diffPairGapMm === undefined ? {} : { pair_gap_mm: item.diffPairGapMm }),
      ...(item.currentA === undefined ? {} : { current_a: item.currentA }), ...(item.voltageV === undefined ? {} : { voltage_v: item.voltageV }),
      ...(item.voltageMinV === undefined ? {} : { voltage_range_v: [item.voltageMinV, item.voltageMaxV] }),
      assigned_nets: names(Object.keys(perNetClassAssignments).filter((id) => perNetClassAssignments[id] === item.id)) })),
    ...(diffPairs.length ? { diff_pairs: diffPairs.map(({ id: _id, pNetId, nNetId, ...pair }) => ({ ...pair, p: board.netName(pNetId), n: board.netName(nNetId) })) } : {}),
    ...(lengthMatchGroups.length ? { length_groups: lengthMatchGroups.map((group) => ({ name: group.name, nets: names(group.netIds), target: group.target, tolerance_mm: group.toleranceMm })) } : {}),
    ...(drcRules.length ? { scoped_rules: drcRules } : {}), ...(Object.keys(drcSeverityOverrides).length ? { changed_severities: drcSeverityOverrides } : {}),
  };
}

export function drcTool(deps: ReadDeps): AiTool {
  return boardTool(deps, {
    name: "designer_run_drc", effect: "read",
    description: "Run the design rule check (DRC) on the PCB: clearances, shorts, open connections, widths, vias, holes, zones, courtyards, silkscreen, solder mask, current and voltage limits. " +
      "Each violation names the rule, both objects, position, layer, and measured and required distance. Errors first. This is the authoritative check: run it after layout changes and before you call a board done. " +
      "Warnings inside one library footprint, such as its thin print or narrow solder mask, stand apart in inside_footprints: no change of the layout ends them. clean is true only when nothing at all was found. " +
      "The counts always cover the whole board; the filters only choose what is listed. Without a filter, a few warnings of each rule are listed: pass rules to see them all.",
    properties: {
      rules: { type: "array", items: { type: "string" }, description: "Only these rule codes, e.g. UNCONNECTED_NET." },
      severity: { type: "string", enum: ["error", "warning", "info"], description: "Only this severity." },
      ...FILTER_PROPERTIES, ...LIST_PROPERTIES,
    },
    async execute(context, args, designer) {
      const board = await readBoard(designer, args);
      const unknown = ((args.rules ?? []) as string[]).find((code) => !(code in RULE_CLASS_BY_CODE));
      if (unknown) throw new BoardInputError(`There is no rule ${unknown}.${suggest(unknown, Object.keys(RULE_CLASS_BY_CODE), "The rules are")}`);
      const report = await checkBoard(designer, board.pcb.designId);
      if (!report) throw new BoardInputError(`Design '${board.pcb.designId}' not found.`);
      const { nets, placements, area } = filterOf(board, args);
      const refs = placements && new Set([...placements].map((id) => board.ref(id).toLowerCase()));
      const rules = args.rules ? new Set(args.rules as string[]) : null;
      const has = <T>(wanted: ReadonlySet<T>, found: ReadonlySet<T>) => [...wanted].some((item) => found.has(item));
      const chosen = byRelevance(report.violations).filter((item) => (!rules || rules.has(item.code)) && (!args.severity || item.severity === args.severity) &&
        (!nets || has(nets, violationNets(board, item))) && (!refs || has(refs, violationRefs(board, item))) && (!area || isInside(item, area)));
      const { layout: listed, footprints } = splitFindings(chosen);
      const active = report.violations.filter((item) => !item.waived);
      const all = splitFindings(active);
      const unchecked = uncheckedElectrical(board.pcb.board.netClasses);
      const samples = nets || refs || rules || area || args.severity ? listed : sampleMinor(listed);
      return success(context, drcSummary(report, all.footprints.length), {
        design_id: report.designId, design_revision: report.revision, clean: active.length === 0,
        counts: { ...report.summary, waived: report.violations.length - active.length, inside_footprints: all.footprints.length }, by_rule: countByRule(all.layout),
        ...ignoredChecks(report), violations: page(samples, pageOf(args), (item) => violationRow(board, item)),
        ...(samples.length < listed.length ? { not_listed: countByRule(listed.filter((item) => !samples.includes(item))) } : {}),
        ...(footprints.length ? { inside_footprints: { note: footprintNote(footprints), rows: footprintFindings(board, footprints) } } : {}),
        ...(report.evidence?.limitations.length ? { not_fully_checked: [...new Set(report.evidence.limitations.map((item) => item.message))].slice(0, 10) } : {}),
      }, { warnings: unchecked ? [unchecked] : [] });
    },
  });
}

const LISTED_PER_MINOR_RULE = 3;

/** All errors, but only a few of each kind of warning: 40 rows about silkscreen would hide the rest and cost as much as the board. */
function sampleMinor(violations: readonly DrcViolation[]): DrcViolation[] {
  const seen = new Map<string, number>();
  return violations.filter((item) => {
    if (item.severity === "error" && !item.waived) return true;
    const count = (seen.get(item.code) ?? 0) + 1;
    seen.set(item.code, count);
    return count <= LISTED_PER_MINOR_RULE;
  });
}

function ignoredChecks(report: DrcReport): Fields {
  const { ignoredRuleClasses = [], ignoredRuleCodes = [] } = report.evidence ?? {};
  return ignoredRuleClasses.length + ignoredRuleCodes.length ? { ignored_checks: [...ignoredRuleClasses, ...ignoredRuleCodes] } : {};
}

function drcSummary(report: DrcReport, insideFootprints: number): string {
  const waived = report.violations.filter((item) => item.waived).length;
  const { errors, warnings, infos } = report.summary;
  const counts = `DRC: ${report.violations.length - waived} active violation(s) (${errors} error(s), ${warnings} warning(s), ${infos} info), ${waived} waived.` +
    (errors ? "" : " No errors.") + (insideFootprints ? ` ${insideFootprints} of them lie inside library footprints, where no change of the layout ends them.` : "");
  const classes = report.evidence?.ignoredRuleClasses ?? [];
  const codes = report.evidence?.ignoredRuleCodes ?? [];
  if (classes.length + codes.length === 0) return counts;
  const ignored = [classes.length ? `rule classes ${classes.join(", ")}` : "", codes.length ? `rule codes ${codes.join(", ")}` : ""];
  return `${counts} INCOMPLETE: the design ignores ${ignored.filter(Boolean).join(" and ")}. ` +
    "Violations of these are not reported, so this result does not show that the board is free of them.";
}

