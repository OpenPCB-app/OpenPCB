import type { AiJsonSchemaObject } from "agentkit/contracts";
import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, PcbKeepout, PcbKeepoutRestrictions, PcbPointMm, PcbZone, PcbZonePadConnection, PcbZoneRegion } from "../../../../../sdks/designer";
import { boardZoneId } from "../../../../../shared/pcb-areas/copper-zones";
import { zoneRegionValidity, type ZoneRegionValidity } from "../../../../../shared/pcb-areas/zone-parse";
import { ringsOverlapPositiveArea } from "../../../../../shared/pcb-geometry/area-overlap";
import { DEFAULT_THERMAL_RELIEF_GAP_MM, DEFAULT_THERMAL_SPOKE_WIDTH_MM } from "../../../../../shared/rendering/copper-fill/copper-fill-geometry";
import { boardTool, readBoard, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { areaBox, BoardInputError, circleAround, listed, type BoardModel } from "./board-model";
import { keepoutRow } from "./board-read";
import { AREA_SCHEMA } from "./copper-tool";
import { describePours } from "./pour-report";

type Pair = [number, number];
interface Outline { area?: unknown; points?: Pair[]; radius_mm?: number }
interface ZoneSettings extends Outline {
  cutouts?: Pair[][]; clearance_mm?: number; min_width_mm?: number; pad_connection?: PcbZonePadConnection; thermal_gap_mm?: number; thermal_spoke_mm?: number;
  priority?: number; island_removal?: "always" | "never" | "default"; min_island_mm2?: number; name?: string; enabled?: boolean;
}
interface NewZone extends ZoneSettings { net: string | null; layers: string[]; whole_board?: boolean }
interface ZoneChange extends ZoneSettings { id: string; net?: string | null; layer?: string; locked?: boolean }
interface NewKeepout extends Outline { layers: string[]; forbids: Array<keyof PcbKeepoutRestrictions>; name?: string; enabled?: boolean }
interface KeepoutChange extends Partial<NewKeepout> { id: string; locked?: boolean }

const POINTS: AiJsonSchemaObject = { type: "array", items: { type: "array", items: { type: "number" } } };
const TEXT: AiJsonSchemaObject = { type: "string" };
const FLAG: AiJsonSchemaObject = { type: "boolean" };
const SIZE: AiJsonSchemaObject = { type: "number", minimum: 0 };
const LAYERS: AiJsonSchemaObject = { type: "array", minItems: 1, items: TEXT };
const IDS: AiJsonSchemaObject = { type: "array", items: TEXT };
const NET: AiJsonSchemaObject = { type: ["string", "null"] };
const RESTRICTIONS = ["tracks", "vias", "pads", "copperPour", "footprints"] as const satisfies Array<keyof PcbKeepoutRestrictions>;
const FORBIDS: AiJsonSchemaObject = { type: "array", minItems: 1, items: { type: "string", enum: [...RESTRICTIONS] } };

const MAX_ROWS = 30;

const list = (required: string[], properties: Record<string, AiJsonSchemaObject>, description?: string): AiJsonSchemaObject =>
  ({ type: "array", maxItems: 50, ...(description ? { description } : {}), items: { type: "object", required, additionalProperties: false, properties } });

export function areasTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_edit_areas", effect: "write",
    description: "Add, change and delete copper zones (ground planes, power planes, copper pours) and keepouts (areas where tracks, vias, pads, copper or parts are forbidden). Many per call, one undo step; order: delete, change, add. " +
      "cutouts are holes in a zone. Outline: `area` (rectangle), `points` (polygon, [[x_mm, y_mm], …]; or the centre alone with `radius_mm`, for a circle), or whole_board: true for a plane over the full layer. " +
      "Example, ground plane on both sides: {\"zones\": [{\"net\": \"GND\", \"layers\": [\"F.Cu\", \"B.Cu\"], \"whole_board\": true, \"pad_connection\": \"thermal\"}]}. " +
      "The result gives the copper each zone really made (filled_mm2, islands), the pads and vias it joins, and those it does not reach; also for other zones that this call cuts into. A zone only joins what is on its layer: bring other pads down with vias (pcb_edit_copper), and join the zones of one net on several layers with pcb_stitch. " +
      "Zones clear other nets, holes and the board edge by the board's own rules; clearance_mm and min_width_mm can only make that stricter. " +
      "Deleting a zone or keepout waits for the user's approval, and the rest of the call waits with it; enabled: false switches one off at once. Ids come from designer_get_pcb_state (zones, keepouts).",
    properties: {
      zones: list(["net", "layers"], {
        net: { ...NET, description: "null: copper that belongs to no net." }, layers: { ...LAYERS, description: "One zone per layer, e.g. F.Cu." }, area: AREA_SCHEMA, points: POINTS, radius_mm: SIZE, whole_board: FLAG,
        cutouts: { type: "array", items: POINTS },
        clearance_mm: SIZE, min_width_mm: SIZE,
        pad_connection: { type: "string", enum: ["solid", "thermal", "thruHoleThermal", "none"], description: "Default solid. thermal: spokes, easier to solder. thruHoleThermal: on drilled pads only." },
        thermal_gap_mm: SIZE, thermal_spoke_mm: SIZE,
        priority: { type: "integer", minimum: 0, description: "Where zones of different nets overlap, the higher one gets the area; at equal priority neither. Default 0; whole-board zones rank last." },
        island_removal: { type: "string", enum: ["always", "never", "default"], description: "Pieces that touch nothing of the net. default: small ones go." }, min_island_mm2: SIZE,
        name: TEXT, enabled: FLAG,
      }),
      keepouts: list(["layers", "forbids"], { layers: LAYERS, forbids: FORBIDS, area: AREA_SCHEMA, points: POINTS, radius_mm: SIZE, name: TEXT, enabled: FLAG }),
      change_zones: list(["id"], {
        id: TEXT, net: NET, layer: TEXT, area: AREA_SCHEMA, points: POINTS, radius_mm: SIZE, cutouts: { type: "array", items: POINTS }, clearance_mm: SIZE, min_width_mm: SIZE,
        pad_connection: TEXT, thermal_gap_mm: SIZE, thermal_spoke_mm: SIZE, priority: { type: "integer" }, island_removal: TEXT, min_island_mm2: SIZE, name: TEXT, enabled: FLAG, locked: FLAG,
      }, "Give what changes. clearance_mm or min_width_mm 0: back to the board's rule."),
      change_keepouts: list(["id"], { id: TEXT, layers: LAYERS, forbids: FORBIDS, area: AREA_SCHEMA, points: POINTS, radius_mm: SIZE, name: TEXT, enabled: FLAG, locked: FLAG }),
      delete_zones: IDS, delete_keepouts: IDS,
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const { commands, notes } = planAreas(board, args);
      const problems: string[] = [];
      const result = await runBoardEdit(deps, context, designer, input, { toolName: "pcb_edit_areas", before: board, commands, notes,
        describe: (after) => {
          const { zones, keepouts } = touchedAreas(board, after, args);
          const report = describePours(after, new Set(zones.map((zone) => zone.id)));
          problems.push(...report.problems, ...keepouts.filter((item) => !ringsOverlapPositiveArea(item.pointsMm, after.region.outer)).map((item) => `Keepout ${item.name ?? item.id} lies outside the board, so it does nothing.`));
          const hideId = (row: Record<string, unknown>) => args.dry_run && !has(board.pcb.zones, row.id) && !has(board.pcb.keepouts, row.id) ? { ...row, id: undefined } : row;
          return { ...(report.zones.length ? { zones: listed(report.zones.map(hideId), MAX_ROWS) } : {}), ...(report.nets.length ? { nets: listed(report.nets, MAX_ROWS) } : {}),
            ...(keepouts.length ? { keepouts: listed(keepouts.map((item) => hideId(keepoutRow(item))), MAX_ROWS) } : {}) };
        } });
      return withProblems(result, problems);
    },
  });
}

const has = (items: ReadonlyArray<{ id: string }>, id: unknown) => items.some((item) => item.id === id);

/** What the call added or changed, plus the zones whose copper it cuts into or gives back. */
function touchedAreas(before: BoardModel, after: BoardModel, args: Record<string, unknown>): { zones: PcbZone[]; keepouts: PcbKeepout[] } {
  const named = (what: "zones" | "keepouts") => new Set([...((args[`change_${what}`] ?? []) as Array<{ id: string }>).map((item) => item.id), ...((args[`delete_${what}`] ?? []) as string[])]);
  // A whole-board zone that is deleted and added again keeps its id.
  const zoneIds = named("zones");
  const keepoutIds = named("keepouts");
  const zones = after.pcb.zones.filter((item) => zoneIds.has(item.id) || !has(before.pcb.zones, item.id));
  const keepouts = after.pcb.keepouts.filter((item) => keepoutIds.has(item.id) || !has(before.pcb.keepouts, item.id));
  const movedZones = [...zones, ...before.pcb.zones.filter((item) => zoneIds.has(item.id))].filter((item) => item.enabled);
  const movedKeepouts = [...keepouts, ...before.pcb.keepouts.filter((item) => keepoutIds.has(item.id))].filter((item) => item.enabled && item.restrictions.copperPour);
  const overlaps = (zone: PcbZone, pointsMm: PcbPointMm[]) => zone.region.kind === "board" || ringsOverlapPositiveArea(zone.region.pointsMm, pointsMm);
  const isCut = (zone: PcbZone) => movedKeepouts.some((item) => item.layers.includes(zone.layer) && overlaps(zone, item.pointsMm)) ||
    movedZones.some((item) => item.region.kind === "polygon" && item.layer === zone.layer && item.netId !== zone.netId &&
      (zone.region.kind === "board" || item.priority >= zone.priority) && overlaps(zone, item.region.pointsMm));
  return { keepouts, zones: [...zones, ...after.pcb.zones.filter((zone) => zone.enabled && !zones.includes(zone) && isCut(zone))] };
}

function planAreas(board: BoardModel, args: Record<string, unknown>): { commands: DesignerBatchableCommand[]; notes: string[] } {
  const { zones, keepouts } = board.pcb;
  const commands: DesignerBatchableCommand[] = [];
  const named = new Set<string>();
  for (const id of (args.delete_zones ?? []) as string[]) {
    commands.push({ type: "pcb_delete_zone", zoneId: deletable(existing(board, "zone", zones, id, named), "zone") });
  }
  for (const id of (args.delete_keepouts ?? []) as string[]) {
    commands.push({ type: "pcb_delete_keepout", keepoutId: deletable(existing(board, "keepout", keepouts, id, named), "keepout") });
  }
  const deleted = new Set(named);

  for (const change of (args.change_zones ?? []) as ZoneChange[]) {
    const zone = existing(board, "zone", zones, change.id, named);
    const label = `zone ${zone.id}`;
    const whole = zone.region.kind === "board";
    if (whole && (change.layer || change.area || change.points || change.cutouts || change.priority !== undefined)) {
      throw new BoardInputError(`${label} covers its whole layer, so its layer, outline and priority are fixed. Use keepouts to leave parts of it free, or add a polygon zone.`);
    }
    const outline = outlineOf(change, label);
    const cutouts = change.cutouts?.map(toPoints);
    const region = outline || cutouts ? zoneRegion(outline ?? (zone.region as Extract<PcbZoneRegion, { kind: "polygon" }>).pointsMm,
      cutouts ?? (zone.region as Extract<PcbZoneRegion, { kind: "polygon" }>).holesMm, label) : null;
    const next = { ...settingsOf(change, label, zone), ...(change.net === undefined ? {} : { net: netOf(board, change.net, whole, label) }),
      ...(change.layer === undefined ? {} : { layer: board.layer(change.layer) }), ...(region ? { region } : {}) };
    commands.push(...withLock(zone, change.locked, label, Object.keys(next).length > 0, (locked) => ({ type: "pcb_update_zone", zoneId: zone.id, ...(locked === undefined ? next : { locked }) })));
  }
  for (const change of (args.change_keepouts ?? []) as KeepoutChange[]) {
    const keepout = existing(board, "keepout", keepouts, change.id, named);
    const label = `keepout ${keepout.id}`;
    const pointsMm = outlineOf(change, label);
    if (pointsMm) zoneRegion(pointsMm, undefined, label);
    const next = { ...(change.layers ? { layers: change.layers.map((layer) => board.layer(layer)) } : {}), ...(pointsMm ? { pointsMm } : {}),
      ...(change.forbids ? { restrictions: restrictionsOf(change.forbids) } : {}), ...(change.name === undefined ? {} : { name: change.name || null }), ...(change.enabled === undefined ? {} : { enabled: change.enabled }) };
    commands.push(...withLock(keepout, change.locked, label, Object.keys(next).length > 0, (locked) => ({ type: "pcb_update_keepout", keepoutId: keepout.id, ...(locked === undefined ? next : { locked }) })));
  }

  const wholeLayers = new Map(zones.filter((zone) => zone.region.kind === "board" && !deleted.has(zone.id)).map((zone) => [zone.id, zone as PcbZone | null]));
  for (const [index, zone] of ((args.zones ?? []) as NewZone[]).entries()) {
    const label = `zones[${index}]`;
    const outline = outlineOf(zone, label);
    if (Boolean(outline) === Boolean(zone.whole_board)) throw new BoardInputError(`${label} needs exactly one outline: area, points or whole_board: true.`);
    if (zone.whole_board && (zone.cutouts || zone.priority !== undefined)) {
      throw new BoardInputError(`${label} covers the whole board, so it takes no cutouts and no priority: other zones always win over it. Use a keepout that forbids copperPour to leave an area free.`);
    }
    const common = { net: netOf(board, zone.net, zone.whole_board === true, label), ...settingsOf(zone, label, null),
      region: outline ? zoneRegion(outline, zone.cutouts?.map(toPoints), label) : { kind: "board" as const } };
    for (const layer of new Set(zone.layers.map((name) => board.layer(name)))) {
      if (zone.whole_board) {
        const id = boardZoneId(layer);
        const known = wholeLayers.get(id);
        if (known) throw new BoardInputError(`${layer} already has a whole-board zone, ${id} (${board.netName(known.netId) ?? "no net"}${known.enabled ? "" : ", switched off"}). A layer can have one: change it with change_zones.`);
        if (known === null) throw new BoardInputError(`${label} asks for a second whole-board zone on ${layer}. A layer can have one.`);
        wholeLayers.set(id, null);
      }
      commands.push({ type: "pcb_add_zone", layer, ...common });
    }
  }
  for (const [index, keepout] of ((args.keepouts ?? []) as NewKeepout[]).entries()) {
    const label = `keepouts[${index}]`;
    const pointsMm = outlineOf(keepout, label);
    if (!pointsMm) throw new BoardInputError(`${label} needs an outline: area or points.`);
    zoneRegion(pointsMm, undefined, label);
    commands.push({ type: "pcb_add_keepout", layers: keepout.layers.map((layer) => board.layer(layer)), pointsMm, restrictions: restrictionsOf(keepout.forbids),
      ...(keepout.name ? { name: keepout.name } : {}), ...(keepout.enabled === undefined ? {} : { enabled: keepout.enabled }) });
  }
  return { commands, notes: deleted.size ? ["Deleting a zone or keepout needs the user's approval in OpenPCB. This call is applied or refused as a whole, so nothing of it is on the board until then. To switch an area off at once, use enabled: false."] : [] };
}

function existing<T extends PcbZone | PcbKeepout>(board: BoardModel, what: string, items: readonly T[], id: string, named: Set<string>): T {
  const item = items.find((candidate) => candidate.id === id);
  if (!item) {
    const known = items.slice(0, 12).map((candidate) => `${candidate.id} (${"layer" in candidate ? `${board.netName(candidate.netId) ?? "no net"}, ${candidate.layer}` : candidate.layers.join(", ")})`);
    throw new BoardInputError(`No ${what} ${id} on this board. ${known.length ? `It has: ${known.join("; ")}${items.length > known.length ? "; …" : ""}.` : `It has no ${what}s.`}`);
  }
  if (named.has(id)) throw new BoardInputError(`${what} ${id} is named twice in this call. Put all its changes in one entry, or only delete it.`);
  named.add(id);
  return item;
}

function deletable(item: PcbZone | PcbKeepout, what: string): string {
  if (item.lockedAt) throw new BoardInputError(`${what} ${item.id} is locked. Unlock it first, in a call of its own: change_${what}s with locked: false.`);
  return item.id;
}

/** The designer takes locking apart from other changes: unlock comes before them, lock after. */
function withLock(item: PcbZone | PcbKeepout, locked: boolean | undefined, label: string, changes: boolean, command: (locked?: boolean) => DesignerBatchableCommand): DesignerBatchableCommand[] {
  if (item.lockedAt && locked !== false && changes) throw new BoardInputError(`${label} is locked. Add locked: false to the change to unlock it.`);
  if (!changes && locked === undefined) throw new BoardInputError(`${label}: say what to change.`);
  return [...(item.lockedAt && locked === false ? [command(false)] : []), ...(changes ? [command()] : []), ...(!item.lockedAt && locked ? [command(true)] : [])];
}

function toPoints(points: readonly Pair[]): PcbPointMm[] {
  return points.map((point) => {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) throw new BoardInputError(`${JSON.stringify(point)} is not a point. Write [x_mm, y_mm].`);
    return { x: point[0], y: point[1] };
  });
}

function outlineOf(outline: Outline, label: string): PcbPointMm[] | null {
  if (outline.area && outline.points) throw new BoardInputError(`${label} has both area and points. Give one of them.`);
  if (outline.radius_mm !== undefined) {
    if (outline.points?.length !== 1 || !outline.radius_mm) throw new BoardInputError(`${label}: a circle needs one point, its centre, and a radius_mm above 0.`);
    return circleAround(toPoints(outline.points)[0]!, outline.radius_mm);
  }
  if (outline.points) return toPoints(outline.points);
  const box = areaBox(outline.area);
  return box && [{ x: box.minX, y: box.minY }, { x: box.maxX, y: box.minY }, { x: box.maxX, y: box.maxY }, { x: box.minX, y: box.maxY }];
}

const REGION_PROBLEMS: Record<Exclude<ZoneRegionValidity, "ok">, string> = {
  tooFewPoints: "the outline needs at least three different points", nonFinite: "a coordinate is not a number", selfIntersecting: "the outline crosses itself", zeroArea: "the outline encloses no area",
  hole_ring_invalid: "a cutout is not a simple outline with an area", hole_outside_outer: "a cutout is not inside the outline", hole_touches_outer: "a cutout touches the outline",
  holes_overlap: "two cutouts overlap", holes_nested: "a cutout lies inside another",
};

function zoneRegion(pointsMm: PcbPointMm[], holesMm: PcbPointMm[][] | undefined, label: string): PcbZoneRegion {
  const region: PcbZoneRegion = { kind: "polygon", pointsMm, ...(holesMm?.length ? { holesMm } : {}) };
  const validity = zoneRegionValidity(region);
  if (validity !== "ok") throw new BoardInputError(`${label}: ${REGION_PROBLEMS[validity]}.`);
  return region;
}

function netOf(board: BoardModel, net: string | null, whole: boolean, label: string): { netId: string | null; netName: string | null } {
  if (net === null) {
    if (whole) throw new BoardInputError(`${label} covers the whole board and needs a net: without one it makes no copper.`);
    return { netId: null, netName: null };
  }
  const netId = board.netId(net);
  return { netId, netName: board.netName(netId) };
}

type Settings = Pick<Extract<DesignerBatchableCommand, { type: "pcb_add_zone" }>, "name" | "enabled" | "priority" | "padConnection" | "clearanceMm" | "minWidthMm" | "thermal" | "islandRemoval">;

function settingsOf(args: ZoneSettings, label: string, zone: PcbZone | null): Settings {
  const { pad_connection: padConnection, island_removal: removal, min_island_mm2: minIsland, thermal_gap_mm: gap, thermal_spoke_mm: spoke } = args;
  if (padConnection !== undefined && !["solid", "thermal", "thruHoleThermal", "none"].includes(padConnection)) throw new BoardInputError(`${label}: pad_connection is solid, thermal, thruHoleThermal or none, not ${padConnection}.`);
  if (removal !== undefined && !["always", "never", "default"].includes(removal)) throw new BoardInputError(`${label}: island_removal is always, never or default, not ${removal}.`);
  if (removal !== undefined && minIsland !== undefined) throw new BoardInputError(`${label}: give island_removal or min_island_mm2, not both.`);
  if (gap === 0 || spoke === 0) throw new BoardInputError(`${label}: thermal_gap_mm and thermal_spoke_mm must be larger than 0. For no spokes use pad_connection "none" or "solid".`);
  const connection = padConnection ?? zone?.padConnection ?? "solid";
  if ((gap ?? spoke) !== undefined && (connection === "solid" || connection === "none")) throw new BoardInputError(`${label}: thermal_gap_mm and thermal_spoke_mm need pad_connection "thermal" or "thruHoleThermal"; it is "${connection}".`);
  return {
    ...(args.name === undefined ? {} : { name: args.name || null }), ...(args.enabled === undefined ? {} : { enabled: args.enabled }), ...(args.priority === undefined ? {} : { priority: args.priority }),
    ...(padConnection === undefined ? {} : { padConnection }),
    ...(args.clearance_mm === undefined ? {} : { clearanceMm: args.clearance_mm || null }), ...(args.min_width_mm === undefined ? {} : { minWidthMm: args.min_width_mm || null }),
    ...((gap ?? spoke) === undefined ? {} : { thermal: { gapMm: gap ?? zone?.thermal?.gapMm ?? DEFAULT_THERMAL_RELIEF_GAP_MM, spokeWidthMm: spoke ?? zone?.thermal?.spokeWidthMm ?? DEFAULT_THERMAL_SPOKE_WIDTH_MM } }),
    ...(minIsland !== undefined ? { islandRemoval: { minAreaMm2: minIsland } } : removal === undefined || (removal === "default" && !zone) ? {} : { islandRemoval: removal === "default" ? null : removal }),
  } as Settings;
}

function restrictionsOf(forbids: ReadonlyArray<keyof PcbKeepoutRestrictions>): PcbKeepoutRestrictions {
  return Object.fromEntries(RESTRICTIONS.map((key) => [key, forbids.includes(key)])) as unknown as PcbKeepoutRestrictions;
}
