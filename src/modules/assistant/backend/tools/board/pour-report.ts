import type { DrcPairKind, PcbZone } from "../../../../../sdks/designer";
import { collectCopperZones, type CopperAreaWarning } from "../../../../../shared/pcb-areas/copper-zones";
import { zoneMinThicknessMm, zonePourNets } from "../../../../../shared/pcb-areas/pour-params";
import { computeBoardConnectivity } from "../../../../../shared/pcb-connectivity/board-connectivity";
import { padRecordKey, pourItemKey } from "../../../../../shared/pcb-connectivity/copper-items";
import { ringsOverlapPositiveArea } from "../../../../../shared/pcb-geometry/area-overlap";
import { pointInPolygon } from "../../../../../shared/pcb-geometry/pcb-clearance-geometry";
import { ringSignedArea } from "../../../../../shared/pcb-geometry/ring-utils";
import { keptIslands, resolveThermalConfig, type CopperFillIsland } from "../../../../../shared/rendering/copper-fill/copper-fill-geometry";
import { buildProjectionPours, type ProjectionPour } from "../../../../../shared/rendering/copper-fill/projection-pours";
import { circleOf, listed, mm, xy, type BoardModel, type BoardPad } from "./board-model";
import { zoneRow } from "./board-read";

type Fields = Record<string, unknown>;
type Fill = ProjectionPour & { kept: CopperFillIsland[] };

const MAX_PADS = 40;
const MAX_VIAS = 10;

interface PourReport {
  zones: Fields[];
  nets: Fields[];
  /** What makes a zone useless or incomplete, in words. */
  problems: string[];
}

/** Fills the given zones and says what copper they made and what it joins. */
export function describePours(board: BoardModel, zoneIds: ReadonlySet<string>): PourReport {
  const { pcb } = board;
  const zones = pcb.zones.filter((zone) => zoneIds.has(zone.id));
  if (!zones.length) return { zones: [], nets: [], problems: [] };
  const resolver = zonePourNets(pcb.board, pcb.netNames);
  // Filled with every island kept, so the report can say how many the board drops.
  const everyIsland = { ...pcb, padNets: pcb.padNets ?? {}, zones: pcb.zones.map((zone): PcbZone => ({ ...zone, islandRemoval: "never" })) };
  const removal = new Map(pcb.zones.map((zone) => [zone.id, zone.islandRemoval]));
  const fill = (ids: ReadonlySet<string>): Fill[] => buildProjectionPours(everyIsland, { nets: resolver, zoneIds: ids })
    .map((pour) => ({ ...pour, kept: keptIslands(pour.result.islands, { islandRemoval: removal.get(pour.zone.id) }) }));

  let fills = fill(zoneIds);
  let joins = joinsOf(board, fills);
  // Another zone of the net may close what these leave open. Filling costs time, so only then.
  const openNets = new Set([...netsOf(fills)].filter((netId) => {
    const { missing, pieces } = reachOf(board, netId, fills, joins, zoneIds);
    return missing.length > 0 || pieces > 1;
  }));
  const others = new Set(pcb.zones.filter((zone) => !zoneIds.has(zone.id) && zone.enabled && zone.netId && openNets.has(zone.netId)).map((zone) => zone.id));
  if (others.size) {
    fills = [...fills, ...fill(others)];
    joins = joinsOf(board, fills);
  }

  const { warnings } = collectCopperZones({ zones: pcb.zones, layerCount: pcb.board.layerCount, knownNetIds: new Set(Object.keys(pcb.netNames)) });
  const problems: string[] = [];
  const rows = zones.map((zone) => {
    const { row, problem } = zoneReport(board, zone, fills, joins, warnings, resolver);
    if (problem) problems.push(problem);
    return row;
  });
  const nets = [...netsOf(fills)].map((netId) => {
    const { missing, pieces } = reachOf(board, netId, fills, joins, zoneIds);
    const net = board.netName(netId);
    if (pieces > 1) problems.push(`The ${net} copper of these zones is in ${pieces} pieces that nothing joins. Connect them with vias or tracks (pcb_edit_copper).`);
    return { net, ...(pieces > 1 ? { separate_pieces: pieces } : {}), ...notReached(board, missing, netId, zones, joins) };
  });
  return { zones: rows, nets, problems };
}

interface Joins {
  /** Component of an item, by its connectivity key. */
  componentOf: ReadonlyMap<string, number>;
  /** Components of a zone's kept islands. */
  components: ReadonlyMap<string, number[]>;
}

function joinsOf(board: BoardModel, fills: readonly Fill[]): Joins {
  const { pcb } = board;
  const pours = fills.flatMap(({ zone, kept }) => zone.netId === null ? [] : [{ zoneId: zone.id, layer: zone.layer, netId: zone.netId, kept }]);
  const { result } = computeBoardConnectivity({ layerCount: pcb.board.layerCount, placements: pcb.placements, padNetIds: new Map(Object.entries(pcb.padNets ?? {})),
    freePads: pcb.freePads, traces: pcb.traces, vias: pcb.vias,
    pours: pours.map(({ layer, netId, kept }) => ({ layer, netId, result: { status: "ok", islands: kept, warnings: [] } })) });
  return { componentOf: result.componentOf, components: new Map(pours.map(({ zoneId, layer, netId, kept }, pour) =>
    [zoneId, [...new Set(kept.flatMap((_, island) => result.componentOf.get(pourItemKey(layer, netId, pour, island)) ?? []))]])) };
}

function netsOf(fills: readonly Fill[]): Set<string> {
  return new Set(fills.flatMap(({ zone, kept }) => zone.netId && kept.length ? [zone.netId] : []));
}

/** Pads of the net that no copper joins to these zones, and in how many separate groups of pads the zones leave the rest. */
function reachOf(board: BoardModel, netId: string, fills: readonly Fill[], joins: Joins, zoneIds: ReadonlySet<string>): { missing: BoardPad[]; pieces: number } {
  const components = new Set(fills.filter(({ zone }) => zone.netId === netId && zoneIds.has(zone.id)).flatMap(({ zone }) => joins.components.get(zone.id) ?? []));
  const missing: BoardPad[] = [];
  const reached = new Set<number>();
  for (const pad of board.pads) {
    if (pad.netId !== netId) continue;
    const component = joins.componentOf.get(padRecordKey(pad.record));
    if (component !== undefined && components.has(component)) reached.add(component);
    else missing.push(pad);
  }
  return { missing, pieces: reached.size };
}

/** Grouped by what would help: a via for a pad on another layer, a larger outline, or a gap to clear. */
function notReached(board: BoardModel, missing: readonly BoardPad[], netId: string, zones: readonly PcbZone[], joins: Joins): Fields {
  const own = zones.filter((zone) => zone.enabled && zone.netId === netId);
  const groups: Record<string, Set<string>> = { on_other_layers: new Set(), outside_outline: new Set(), cut_off: new Set() };
  for (const pad of missing) {
    const sameLayer = own.filter((zone) => pad.layers.includes(zone.layer));
    const group = !sameLayer.length ? "on_other_layers" : sameLayer.some((zone) => covers(board, zone, pad)) ? "cut_off" : "outside_outline";
    groups[group]!.add(pad.name);
  }
  const components = new Set(own.flatMap((zone) => joins.components.get(zone.id) ?? []));
  const vias = board.pcb.vias.filter((via) => via.netId === netId && !components.has(joins.componentOf.get(`via:${via.id}`) ?? -1));
  const pads = Object.values(groups).reduce((sum, group) => sum + group.size, 0);
  if (!pads && !vias.length) return { reaches: "every pad and via of the net" };
  return { not_reached: { pads, ...Object.fromEntries(Object.entries(groups).filter(([, names]) => names.size).map(([key, names]) => [key, listed([...names], MAX_PADS)])),
    ...(vias.length ? { vias: vias.length, vias_at_mm: listed(vias.map((via) => xy(via.centerMm)), MAX_VIAS) } : {}) } };
}

function covers(board: BoardModel, zone: PcbZone, pad: BoardPad): boolean {
  return zone.region.kind === "board" || (pointInPolygon(pad.centerMm, zone.region.pointsMm) && !zone.region.holesMm?.some((ring) => pointInPolygon(pad.centerMm, ring)));
}

function outlineAreaMm2(board: BoardModel, zone: PcbZone): number {
  const [outer, holes] = zone.region.kind === "board" ? [board.region.outer, board.region.holes] : [zone.region.pointsMm, zone.region.holesMm ?? []];
  return Math.abs(ringSignedArea(outer)) - holes.reduce((sum, ring) => sum + Math.abs(ringSignedArea(ring)), 0);
}

/** Smallest and largest distance the fill keeps to other copper on its layer: net classes and voltages make them differ. */
function clearancesOf(board: BoardModel, zone: PcbZone, { resolver }: ReturnType<typeof zonePourNets>): [number, number] {
  const exposed = zone.layer === "F.Cu" || zone.layer === "B.Cu";
  const used = new Map<string, number>();
  const add = (kind: DrcPairKind, netId: string | null) => {
    const key = `${kind} ${netId}`;
    if (used.has(key) || (netId !== null && netId === zone.netId)) return;
    used.set(key, Math.max(zone.clearanceMm ?? 0, resolver.clearancePour(kind, zone.layer, zone.netId, { netId, pointMm: null, exposed }).mm));
  };
  const at = board.layers.indexOf(zone.layer);
  for (const pad of board.pads) if (pad.layers.includes(zone.layer)) add("pourToPad", pad.netId);
  for (const trace of board.pcb.traces) if (trace.layer === zone.layer) add("pourToTrace", trace.netId);
  for (const via of board.pcb.vias) if (board.layers.indexOf(via.fromLayer) <= at && at <= board.layers.indexOf(via.toLayer)) add("pourToVia", via.netId);
  if (!used.size) add("pourToPad", null);
  return [mm(Math.min(...used.values())), mm(Math.max(...used.values()))];
}

const mm2 = (value: number) => Math.round(value * 100) / 100;
const areaOf = (islands: readonly CopperFillIsland[]) => mm2(islands.reduce((sum, island) => sum + island.areaMm2, 0));

function zoneReport(board: BoardModel, zone: PcbZone, fills: readonly Fill[], joins: Joins, warnings: readonly CopperAreaWarning[], nets: ReturnType<typeof zonePourNets>): { row: Fields; problem: string | null } {
  const { pcb } = board;
  const net = board.netName(zone.netId);
  const fill = fills.find((item) => item.zone.id === zone.id);
  const label = `Zone ${zone.name ?? net ?? "without a net"} on ${zone.layer}`;
  const minWidth = zoneMinThicknessMm(zone, pcb.board.designRules);
  const [closest, widest] = clearancesOf(board, zone, nets);
  const spokes = resolveThermalConfig({ padConnection: zone.padConnection ?? "solid", thermalReliefGapMm: zone.thermal?.gapMm, thermalSpokeWidthMm: zone.thermal?.spokeWidthMm }, minWidth);
  const facts = zoneRow(board, zone);
  if (zone.region.kind === "polygon" && zone.region.pointsMm.length > 12 && !circleOf(zone.region.pointsMm)) facts.region = `${zone.region.pointsMm.length} points`;
  const row: Fields = { ...facts, outline_mm2: mm2(outlineAreaMm2(board, zone)), filled_mm2: 0, clearance_used_mm: closest === widest ? closest : [closest, widest], min_width_used_mm: mm(minWidth),
    ...(spokes ? { thermal_used_mm: { gap: mm(spokes.gapMm), spoke: mm(spokes.spokeWidthMm) } } : {}) };
  if (!zone.enabled) return { row, problem: `${label} is switched off, so it makes no copper.` };
  if (!fill) return { row, problem: `${label} makes no copper: ${warnings.find((item) => item.id === zone.id)?.detail ?? "it is not a valid zone."}` };
  if (fill.result.status === "failed") return { row, problem: `${label} makes no copper: the fill failed (${fill.result.reason}). Files for the factory cannot be made with this zone in the board.` };

  const { kept } = fill;
  const removed = fill.result.islands.filter((island) => !kept.includes(island));
  Object.assign(row, { filled_mm2: areaOf(kept), islands: kept.length, ...(removed.length ? { islands_removed: removed.length, removed_mm2: areaOf(removed) } : {}) });
  if (zone.region.kind === "polygon" && !ringsOverlapPositiveArea(zone.region.pointsMm, board.region.outer)) return { row, problem: `${label} makes no copper: its outline lies outside the board.` };
  if (!fill.result.islands.length) {
    return { row, problem: `${label} makes no copper: nothing of its ${row.outline_mm2} mm² is left after the board edge (${pcb.board.designRules.clearance.copperToBoardEdgeMm} mm), the clearance to other copper (${closest === widest ? closest : `${closest} to ${widest}`} mm), keepouts, overlapping zones of other nets with the same or a higher priority, and the minimum width (${mm(minWidth)} mm).` };
  }
  if (!kept.length) {
    return { row, problem: `${label} makes no copper: all ${removed.length} island(s) (${areaOf(removed)} mm²) were removed because no pad, via or track of ${net ?? "its net"} touches them. Put one inside the outline, or set island_removal to "never".` };
  }
  if (zone.netId === null) return { row, problem: null };

  const members = new Set(kept.flatMap((island) => island.memberKeys));
  const pads = [...new Set(board.pads.filter((pad) => members.has(padRecordKey(pad.record))).map((pad) => pad.name))];
  const count = (kind: string) => [...members].filter((key) => key.startsWith(kind)).length;
  row.connects = { pads: pads.length, pad_names: listed(pads, MAX_PADS), vias: count("via:"), tracks: count("trace:") };
  const reached = new Set(board.pads.filter((pad) => pad.netId === zone.netId).map((pad) => joins.componentOf.get(padRecordKey(pad.record))));
  const dead = (joins.components.get(zone.id) ?? []).filter((component) => !reached.has(component)).length;
  if (dead && dead === joins.components.get(zone.id)!.length) return { row, problem: `${label} fills ${row.filled_mm2} mm² but reaches no pad of ${net}, so it connects nothing. ${zone.padConnection === "none" ? "Its pad_connection is \"none\", so pads inside it are not joined." : "Join it with vias or tracks (pcb_edit_copper)."}` };
  return { row, problem: dead ? `${dead} part(s) of ${label} reach no pad of ${net}: floating copper.` : null };
}
