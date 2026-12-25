import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, DrcReport, PcbTrace, RatsnestEndpoint } from "../../../../../sdks/designer";
import type { AutorouteBlocker, AutorouteConnectionRecord, AutorouteNeck, AutorouteRequest, AutorouteResult, AutorouteUnroutedReason, AutorouteWarning } from "../../../../../shared/pcb-routing/autoroute";
import { routeCommands } from "../../../../../shared/pcb-routing/autoroute/route-commands";
import { runAutorouteOnWorker } from "../../../../../shared/pcb-routing/autoroute/autoroute-worker-client";
import { boardTool, readBoard, refusal, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { checkBoard, checksAreQuick, describeAnchor, endpointName, violationNets, violationRow } from "./board-checks";
import { areaBox, BoardInputError, BoardModel, boxesOverlap, listed, mm, xy, type BoardPad } from "./board-model";
import { deadCopper, type DeadCopper } from "./copper-pieces";
import { AREA_SCHEMA } from "./copper-tool";
import { clearNames } from "./printed-names";

interface RouteArgs {
  nets?: string[]; connections?: Array<[string, string]>; exclude_nets?: string[];
  layers?: string[]; width_mm?: number; via_diameter_mm?: number; via_drill_mm?: number;
  through?: Array<[number, number]>; avoid?: Array<{ area: unknown; layers?: string[] }>;
  may_remove?: string[]; all_or_nothing?: boolean; time_limit_s?: number;
}

const DEFAULT_TIME_LIMIT_S = 45;
/** An MCP call ends after 120 s, and the checks before and after the search need their share. */
const MAX_TIME_LIMIT_S = 75;
const MAX_LISTED_NETS = 40;
const MAX_LISTED_FAILURES = 20;
const MAX_LISTED_NECKS = 30;
const MAX_NAMED_NETS = 8;
const MAX_BLOCKERS = 4;

const WHY: Record<AutorouteUnroutedReason | "part-not-on-board", string> = {
  "part-not-on-board": "The component is still beside the board. Place it with pcb_place first.",
  "pad-enclosed": "No track of this width can leave the pad at the required clearance, not even on a short narrower piece. Give it room (move parts, remove copper), or, where widest_that_fits_mm is given and carries the current, route this net alone with that width_mm.",
  "no-path": "Parts, holes, keepouts, the board edge or copper that must stay close every way. Move what blocks it, allow another layer, or name the blocking nets in may_remove.",
  congested: "There is a way, but only across the other new tracks. Give more room or layers, or route this connection first and the others after it.",
  "layer-not-allowed": "The pad has no copper on an allowed layer and no via fits beside it. Allow its layer.",
  "refused-by-drc": "The design rules refuse the copper; see rules.",
  "plane-cut": "The only way found would cut a zone apart or leave it too narrow, so the track was left out. Allow another layer, or make the zone larger or give its parts more vias to the plane, then call again.",
  "not-connected": "The copper fits, but does not join both pads.",
  "time-limit": "Time ran out. Route fewer nets per call, or give more time_limit_s.",
  cancelled: "The call was cancelled.",
};

export function routeTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_route", effect: "write",
    description: "Autoroute: lay the tracks and vias for many connections in one call, on all layers, moving its own earlier tracks out of the way as needed. " +
      "The result follows the design rules, is stored as one undo step, and lists for every connection it could not make the reason, what blocks it and where. " +
      "Without nets or connections it routes everything still open. Good order: critical nets first (power, USB, crystals, analog) with their own width or layers, then the rest; " +
      "place ground and power zones before the rest, so that those pads only need a short track to a via. " +
      "To improve a result, move parts and call it again for the nets that failed, with may_remove for tracks that may be laid anew. Existing tracks stay where they are unless may_remove names them. " +
      "Widths, via sizes and clearances come from the net classes: set those with pcb_set_rules. That does not change tracks which exist: to give them the new width, call this with the same nets in nets and in may_remove. " +
      "Where a fine-pitch pad has no room for the class width, the track leaves it on a short narrower piece, see narrow_at_pad. It does not keep pairs side by side or match lengths: pcb_route_pair and pcb_tune_length do.",
    properties: {
      nets: { type: "array", items: { type: "string" }, description: "Nets to connect fully; * matches any text, e.g. [\"USB_*\", \"+3V3\"]." },
      connections: { type: "array", items: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 }, description: "Single pin pairs instead of whole nets, e.g. [[\"U1.3\", \"R2.1\"]]." },
      exclude_nets: { type: "array", items: { type: "string" }, description: "Leave these open, e.g. a net you will give a zone." },
      layers: { type: "array", items: { type: "string" }, description: "Copper layers it may use. Default: all, but it cuts into an inner layer that another net's zone fills only when nothing else is left. A layer you name is free to use." },
      width_mm: { type: "number", exclusiveMinimum: 0, description: "Track width for all nets of this call, not below their rule." },
      via_diameter_mm: { type: "number", exclusiveMinimum: 0 }, via_drill_mm: { type: "number", exclusiveMinimum: 0 },
      through: { type: "array", items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, description: "Points [x_mm, y_mm] the track passes in order. Only for one connection." },
      avoid: { type: "array", items: { type: "object", required: ["area"], additionalProperties: false, properties: { area: AREA_SCHEMA, layers: { type: "array", items: { type: "string" } } } }, description: "Rectangles to stay out of, for this call only." },
      may_remove: { type: "array", items: { type: "string" }, description: "Nets whose existing tracks and vias it may take away. A net named in nets or connections too is laid anew from nothing; any other is touched only if it blocks, and is routed again. Old copper that a routed net no longer needs goes away. [\"*\"] allows all." },
      all_or_nothing: { type: "boolean", description: "Store nothing unless every connection is made. Default: keep what works." },
      time_limit_s: { type: "integer", minimum: 1, maximum: MAX_TIME_LIMIT_S, description: `Search time. Default ${DEFAULT_TIME_LIMIT_S}.` },
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const wanted = args as RouteArgs;
      const result = await runAutorouteOnWorker({ projection: board.pcb, request: routeRequest(board, wanted) }, { signal: context.signal });
      context.signal?.throwIfAborted();
      if (result.refusals.length) throw new BoardInputError(result.refusals.map(({ message, netId }) => withNames(board, netId, message.replace(/^Waypoint (\d+)/, "through[$1]"))).join(" "));
      const drcBefore = wanted.may_remove?.length && !args.skip_drc && checksAreQuick(board.pcb.designId) ? await checkBoard(designer, board.pcb.designId, board.pcb.revision) : null;
      const cleared = withoutDeadCopper(board, wanted, result, drcBefore);
      const routing = describeRouting(board, result, wanted.width_mm);
      const { routed, not_routed, already_connected: already } = routing;
      const kept = result.connections.filter(isKept);
      const incomplete = [
        ...(not_routed || !kept.length ? [`${routed} of ${routed + not_routed} connection(s) could be routed; the reasons are in failed.`] : []),
        ...(kept.length ? [`The old tracks of ${netNames(board, kept)} stay, because new ones could not be laid; the reasons are in kept_old_tracks.`] : []),
      ].join(" ");
      if ((not_routed || kept.length) && (!routed || wanted.all_or_nothing)) {
        return refusal(context, "not_routed", `Nothing was changed: ${incomplete}`, { status: "refused", design_revision: board.pcb.revision, routing });
      }
      const extra = [
        ...routing.width_changes.slice(0, 5).map((w) => `${w.net} on ${w.layer} uses ${w.width_mm} mm instead of the class width ${w.class_width_mm} mm (${w.reason}).`),
        ...worthKnowing(board, wanted, result), ...otherNets(board, wanted, result)];
      const names = clearNames(board, cleared.after, new Set(result.vias.map((via) => via.id)));
      const affected = new Set([...result.connections.map((item) => item.netId), ...cleared.netIds]);
      const outcome = await runBoardEdit(deps, context, designer, input, { toolName: "pcb_route", before: board, commands: [...commandsFor(board, result, cleared.dead), ...names.commands],
        summary: (after, drc) => [
          not_routed || kept.length ? `INCOMPLETE: ${incomplete}` : routed ? `All ${routed} connection(s) routed.` : already ? "These connections were made already." : "No connection is open.",
          ...(result.connections.length || !wanted.may_remove?.length ? [] : ["To lay tracks anew that connect already, name their nets in nets as well."]),
          ...leftovers(after, drc, affected),
          ...(cleared.dead.ids.size ? [`${cleared.dead.ids.size} old track(s) and via(s) that were no longer needed went away.`] : []),
          ...(cleared.dead.shortened.size ? [`${cleared.dead.shortened.size} old track(s) lost a loose end.`] : []),
          ...extra,
        ].join(" "),
        describe: () => ({ routing, ...names.report }) });
      return withProblems(outcome, names.problems);
    },
  });
}

function endpointOf(board: BoardModel, name: string): { pad: BoardPad; end: RatsnestEndpoint } {
  const pad = board.pad(name);
  if (!pad.netId) throw new BoardInputError(`Pad ${pad.name} is on no net, so there is nothing to connect it to. Connect it in the schematic first.`);
  const { anchor } = pad.record;
  return { pad, end: anchor.kind === "pad" ? { kind: "pad", placementId: anchor.placementId, padNumber: anchor.padNumber } : { kind: "freePad", freePadId: anchor.freePadId } };
}

function routeRequest(board: BoardModel, args: RouteArgs): AutorouteRequest {
  const { nets, connections: pairs } = args;
  if (nets && pairs) throw new BoardInputError("Give nets or connections, not both.");
  if (nets && !nets.length || pairs && !pairs.length) throw new BoardInputError("The list is empty. Leave nets and connections out to route everything still open.");
  const matching = (names: readonly string[]) => [...new Set(names.flatMap((name) => board.netsMatching(name)))];
  return {
    connections: nets ? { kind: "nets", netIds: matching(nets) } : pairs ? { kind: "pads", pairs: pairs.map(([a, b]) => {
      const from = endpointOf(board, a);
      const to = endpointOf(board, b);
      if (from.pad.netId !== to.pad.netId) throw new BoardInputError(`${from.pad.name} is ${from.pad.net} but ${to.pad.name} is ${to.pad.net}. That would be a short circuit.`);
      return { from: from.end, to: to.end };
    }) } : { kind: "all" },
    ...(args.exclude_nets ? { excludeNetIds: matching(args.exclude_nets) } : {}),
    ...(args.layers ? { layers: args.layers.map((name) => board.layer(name)) } : {}),
    ...(args.width_mm === undefined ? {} : { widthMm: args.width_mm }),
    ...(args.via_diameter_mm === undefined ? {} : { viaDiameterMm: args.via_diameter_mm }),
    ...(args.via_drill_mm === undefined ? {} : { viaDrillMm: args.via_drill_mm }),
    ...(args.through ? { waypointsMm: args.through.map(([x, y]) => ({ x, y })) } : {}),
    ...(args.avoid ? { avoidAreas: args.avoid.map(({ area, layers }) => {
      const box = areaBox(area)!;
      return { shape: { kind: "rect" as const, minMm: { x: box.minX, y: box.minY }, maxMm: { x: box.maxX, y: box.maxY } },
        ...(layers ? { layers: layers.map((name) => board.layer(name)) } : {}) };
    }) } : {}),
    ...(args.may_remove?.length ? { ripUp: args.may_remove.includes("*") ? "all" as const : { netIds: matching(args.may_remove) } } : {}),
    timeLimitMs: (args.time_limit_s ?? DEFAULT_TIME_LIMIT_S) * 1000,
  };
}

/**
 * The board with the new routes, and the old copper it no longer needs: of a net that got new tracks and
 * may_remove allows, whatever ends nowhere or stands too close to something, as long as nothing hangs on it.
 */
function withoutDeadCopper(board: BoardModel, { may_remove: mayRemove = [] }: RouteArgs, result: AutorouteResult, drcBefore: DrcReport | null) {
  const { pcb } = board;
  const tooClose = new Set((drcBefore?.violations ?? []).filter((item) => item.severity === "error" && item.ruleClass === "clearance" && !item.waived)
    .flatMap((item) => item.anchors.flatMap((anchor) => anchor.kind === "trace" || anchor.kind === "segment" ? [anchor.traceId] : anchor.kind === "via" ? [anchor.viaId] : [])));
  const gone = new Set([...result.removedTraceIds, ...result.removedViaIds]);
  const [traces, vias] = [pcb.traces.filter((item) => !gone.has(item.id)), pcb.vias.filter((item) => !gone.has(item.id))];
  const routedNets = new Set(result.connections.filter((item) => item.status === "routed").map((item) => item.netId));
  const netIds = new Set(mayRemove.flatMap((name) => name === "*" ? [...routedNets] : board.netsMatching(name)).filter((id) => routedNets.has(id)));
  const old = new Set([...traces, ...vias].filter((item) => item.netId && netIds.has(item.netId)).map((item) => item.id));
  const routed = { ...pcb, traces: [...traces, ...result.traces], vias: [...vias, ...result.vias] };
  const dead = old.size ? deadCopper(new BoardModel(routed, board.courtyards), netIds, old, tooClose) : { ids: new Set<string>(), shortened: new Map<string, PcbTrace["pointsNm"]>() };
  return { dead, netIds, after: { ...routed, traces: routed.traces.filter((item) => !dead.ids.has(item.id)), vias: routed.vias.filter((item) => !dead.ids.has(item.id)) } };
}

/** What still needs a look on these nets after the call; nothing when no check ran. */
function leftovers(after: BoardModel, drc: DrcReport | null, netIds: ReadonlySet<string>): string[] {
  if (!drc) return ["The design rules were not checked."];
  const active = drc.violations.filter((item) => !item.waived);
  const loose = active.filter((item) => (item.code === "TRACK_DANGLING" || item.code === "VIA_DANGLING") && [...violationNets(after, item)].some((id) => netIds.has(id)));
  const errors = active.filter((item) => item.severity === "error" && item.code !== "UNCONNECTED_NET");
  const first = errors[0] && violationRow(after, errors[0]);
  return [
    ...(first ? [`The board has ${errors.length} design rule error(s), first ${String(first.rule)}: ${(first.between as string[]).join(" and ")}${first.at_mm ? ` at ${JSON.stringify(first.at_mm)}` : ""}.`] : []),
    ...(loose.length ? [`${loose.length} track(s) or via(s) of these nets end nowhere: ${loose.slice(0, 5).map((item) => describeAnchor(after, item.anchors[0]!)).join(", ")}. Name these nets in may_remove, or remove or shorten them with pcb_edit_copper.`] : []),
  ];
}

/** Nets that nobody asked for and that got new copper, and why. */
function otherNets(board: BoardModel, { nets, connections: pairs, exclude_nets: excluded = [] }: RouteArgs, result: AutorouteResult): string[] {
  const left = new Set(excluded.flatMap((name) => board.netsMatching(name)));
  const asked = new Set(nets ? nets.flatMap((name) => board.netsMatching(name)) : pairs ? pairs.map(([pad]) => board.pad(pad).netId) : board.pcb.ratsnest.map((item) => item.netId).filter((id) => !left.has(id)));
  const removed = new Set([...result.removedTraceIds, ...result.removedViaIds]);
  const cleared = new Set([...board.pcb.traces, ...board.pcb.vias].filter((item) => removed.has(item.id)).map((item) => item.netId));
  const other = new Map<string, number>();
  for (const item of result.connections) if (item.status === "routed" && !asked.has(item.netId)) other.set(item.netId, (other.get(item.netId) ?? 0) + item.lengthMm);
  return [...other].map(([netId, length]) => `${board.netName(netId)} was not asked for but also got ${Math.round(length * 10) / 10} mm of new track: ` +
    (cleared.has(netId) ? "its old tracks were in the way and were laid anew." : "the new tracks cut its zone, so the pieces were joined again."));
}

/** The commands of the run, and what `withoutDeadCopper` takes away or shortens besides. */
function commandsFor(board: BoardModel, result: AutorouteResult, { ids: dead, shortened }: DeadCopper): DesignerBatchableCommand[] {
  return [
    ...board.pcb.traces.filter((item) => dead.has(item.id)).map((item): DesignerBatchableCommand => ({ type: "pcb_delete_trace", traceId: item.id })),
    ...board.pcb.vias.filter((item) => dead.has(item.id)).map((item): DesignerBatchableCommand => ({ type: "pcb_delete_via", viaId: item.id })),
    ...routeCommands(board.pcb, result),
    ...(shortened.size ? [{ type: "pcb_move_copper" as const, traces: [...shortened].map(([traceId, pointsNm]) => ({ traceId, pointsNm })), vias: [], legality: "report" as const }] : []),
  ];
}

function withNames(board: BoardModel, netId: string | undefined, message: string): string {
  return `${(netId ? message.replaceAll(netId, board.netName(netId) ?? netId) : message).replace(/\.$/, "")}.`;
}

/** New track that runs from pad to pad: only then can its length be compared with the straight line. */
function joinsBothPads(board: BoardModel, item: AutorouteConnectionRecord, tracks: ReadonlyMap<string, PcbTrace>): boolean {
  const ends = item.traceIds.flatMap((id) => { const trace = tracks.get(id)!; return [trace.pointsNm[0]!, trace.pointsNm.at(-1)!].map(({ x, y }) => ({ x: x / 1e6, y: y / 1e6, layer: trace.layer })); });
  const reached = (end: RatsnestEndpoint) => {
    const pads = board.pads.filter(({ record: { anchor } }) => end.kind === "pad" ? anchor.kind === "pad" && anchor.placementId === end.placementId && anchor.padNumber === end.padNumber : anchor.kind === "freePad" && anchor.freePadId === end.freePadId);
    return ends.some(({ x, y, layer }) => pads.some((pad) => pad.layers.includes(layer) && boxesOverlap(pad.record.bounds, { minX: x, minY: y, maxX: x, maxY: y }, 1e-6)));
  };
  return item.lengthMm >= item.directMm && reached(item.from) && reached(item.to);
}

/** Asked to be laid anew, but the new tracks could not be made, so the old ones stay. */
const isKept = (item: AutorouteConnectionRecord): boolean => item.status === "already-connected" && item.reason !== undefined;

const netNames = (board: BoardModel, items: ReadonlyArray<{ netId: string }>): string =>
  listed([...new Set(items.map((item) => board.netName(item.netId)))], MAX_NAMED_NETS).join(", ");

/** What a route is worth a second look for, although no rule forbids it. */
function worthKnowing(board: BoardModel, { layers }: RouteArgs, { connections, necks }: AutorouteResult): string[] {
  const starved = necks.filter((neck) => neck.currentWidthMm !== undefined);
  const crossing = connections.filter((item) => item.crossedPlanes);
  return [
    ...(necks.length ? [`${necks.length} track(s) leave a pad narrower than the rest, because the pads beside it leave no room; see narrow_at_pad.`] : []),
    ...(starved.length ? [`At such a pad the track of ${netNames(board, starved)} is narrower than the current of the net needs by IPC-2221. Use more pads for that current, or a zone.`] : []),
    ...(crossing.length ? [`New track of ${netNames(board, crossing)} runs through an inner plane of another net${layers ? "" : ", because no other way was found"}; see cut_planes.${layers ? "" : " To keep the plane whole, make room on the other layers and route again."}`] : []),
  ];
}

function describeRouting(board: BoardModel, { connections, necks, statistics, traces, warnings }: AutorouteResult, override?: number) {
  const neckIds = new Set(necks.map((neck) => neck.traceId));
  const changes = new Map<string, { net: string; layer: string; width_mm: number; class_width_mm: number; reason: string }>();
  for (const trace of traces) {
    const cls = board.netClass(trace.netId);
    if (!trace.netId || trace.widthMm === cls.traceWidthMm || neckIds.has(trace.id)) continue;
    changes.set(JSON.stringify([trace.netId, trace.layer, trace.widthMm]), {
      net: board.netName(trace.netId)!, layer: trace.layer, width_mm: trace.widthMm, class_width_mm: cls.traceWidthMm,
      reason: override !== undefined ? "requested width" : cls.currentA ? "layer minimum including IPC-2221 current sizing" : "layer minimum",
    });
  }
  const tracks = new Map(traces.map((trace) => [trace.id, trace]));
  const made = connections.filter((item) => item.status === "routed");
  const failed = connections.filter((item) => item.status === "unrouted");
  const byNet = new Map<string, AutorouteConnectionRecord[]>();
  for (const item of made) byNet.set(item.netId, [...(byNet.get(item.netId) ?? []), item]);
  const nets = [...byNet].map(([netId, items]) => {
    const sum = (key: "lengthMm" | "directMm" | "viaCount") => items.reduce((total, item) => total + item[key], 0);
    // A track that ends in a zone or on an older track of its net is shorter than the way from pad to pad.
    const isComparable = items.every((item) => joinsBothPads(board, item, tracks));
    return { net: board.netName(netId), connections: items.length, length_mm: Math.round(sum("lengthMm") * 10) / 10,
      ...(isComparable ? { direct_mm: Math.round(sum("directMm") * 10) / 10 } : {}), vias: sum("viaCount"), layers: board.layers.filter((layer) => items.some((item) => item.layers.includes(layer))) };
  }).sort((a, b) => b.length_mm - (b.direct_mm ?? b.length_mm) - (a.length_mm - (a.direct_mm ?? a.length_mm)));
  const kept = connections.filter(isKept);
  const already = connections.length - made.length - failed.length - kept.length;
  const [failedRows, keptRows] = [failed, kept].map((items) => items.map((item) => failure(board, item))) as [Failure[], Failure[]];
  const reasons = [...new Set([...failedRows, ...keptRows].flatMap((item) => item.reason ?? []))];
  const crossed = made.flatMap((item) => (item.crossedPlanes ?? []).map((plane) => ({ net: board.netName(item.netId), plane: board.netName(plane.netId), layer: plane.layer, length_mm: mm(plane.lengthMm) })));
  return {
    width_changes: [...changes.values()],
    routed: made.length, not_routed: failed.length, ...(already ? { already_connected: already } : {}),
    ...(failed.length ? { failed: failedRows.slice(0, MAX_LISTED_FAILURES) } : {}),
    ...(kept.length ? { kept_old_tracks: listed(keptRows, MAX_LISTED_FAILURES) } : {}),
    ...(reasons.length ? { advice: Object.fromEntries(reasons.map((reason) => [reason, WHY[reason]])) } : {}),
    ...(failed.length > MAX_LISTED_FAILURES ? { more_failed: failed.slice(MAX_LISTED_FAILURES).map((item) => `${endpointName(board, item.from)}-${endpointName(board, item.to)}`).slice(0, 100) } : {}),
    ...(warnings.length ? { below_class: warnings.map((warning) => belowClass(board, warning)) } : {}),
    ...(necks.length ? { narrow_at_pad: listed(necks.map((neck) => narrowAtPad(board, neck)), MAX_LISTED_NECKS) } : {}),
    ...(crossed.length ? { cut_planes: listed(crossed, MAX_LISTED_NETS) } : {}),
    // The longest detours come first: those are the ones worth a second look.
    ...(nets.length ? { nets: nets.slice(0, MAX_LISTED_NETS) } : {}),
    ...(nets.length > MAX_LISTED_NETS ? { more_nets: nets.length - MAX_LISTED_NETS } : {}),
    search: { seconds: Math.round(statistics.elapsedMs / 100) / 10, stopped_by: statistics.stoppedBy, own_tracks_relaid: statistics.ripUps },
  };
}

const SIZES: Record<AutorouteWarning["code"], string> = {
  "width-below-class": "track is narrower than the class", "width-below-current": "track is narrower than its current needs, by class",
  "via-diameter-below-class": "via is smaller than the class", "via-drill-below-class": "via drill is smaller than the class",
};

/** This call asked for less than the net class has: allowed, and to be told to the user. */
function belowClass(board: BoardModel, { code, netClassId, netIds, requestedMm, nominalMm }: AutorouteWarning): string {
  const name = board.pcb.board.netClasses.find((item) => item.id === netClassId)?.name ?? netClassId;
  return `${netIds.map((id) => board.netName(id)).join(", ")}: this ${SIZES[code]} "${name}": ${requestedMm} mm instead of ${mm(nominalMm)} mm.`;
}

function narrowAtPad(board: BoardModel, neck: AutorouteNeck) {
  return { net: board.netName(neck.netId), pad: padName(board, neck.padId), layer: neck.layer, at_mm: xy(neck.positionMm), width_mm: mm(neck.widthMm), length_mm: mm(neck.lengthMm), then_mm: mm(neck.fullWidthMm),
    ...(neck.currentWidthMm === undefined ? {} : { current_needs_mm: mm(neck.currentWidthMm) }) };
}

/** Parts of a new schematic wait beside the board until someone places them. */
function isBesideBoard(board: BoardModel, end: RatsnestEndpoint): boolean {
  const placement = end.kind === "pad" && board.pcb.placements.find((item) => item.id === end.placementId);
  const box = placement && board.extent(placement);
  return Boolean(box && !boxesOverlap(box, board.box));
}

type Failure = ReturnType<typeof failure>;

function failure(board: BoardModel, item: AutorouteConnectionRecord) {
  const reason = [item.from, item.to].some((end) => isBesideBoard(board, end)) ? "part-not-on-board" as const : item.reason;
  return {
    net: board.netName(item.netId), from: endpointName(board, item.from), to: endpointName(board, item.to), direct_mm: mm(item.directMm),
    reason,
    ...(item.violationCodes?.length ? { rules: item.violationCodes } : {}),
    ...(item.blockers?.length ? { blocked_by: item.blockers.slice(0, MAX_BLOCKERS).map((blocker) => ({ what: blockerName(board, blocker), at_mm: xy(blocker.positionMm), ...(blocker.layer ? { layer: blocker.layer } : {}) })) } : {}),
    ...(item.reachedMm ? { got_as_far_as_mm: xy(item.reachedMm), on: item.reachedMm.layer } : {}),
    ...(item.waypointIndex === undefined ? {} : { stuck_before: `through[${item.waypointIndex}]` }),
    ...(item.exit && item.exit.widestMm < item.exit.widthMm ? { track_width_mm: mm(item.exit.widthMm), widest_that_fits_mm: mm(item.exit.widestMm), clearance_mm: mm(item.exit.clearanceMm) } : {}),
  };
}

export function blockerName(board: BoardModel, { kind, id, netId }: Pick<AutorouteBlocker, "kind" | "id" | "netId">): string {
  switch (kind) {
    case "trace": return describeAnchor(board, { kind: "trace", traceId: id });
    case "via": return describeAnchor(board, { kind: "via", viaId: id });
    case "keepout": return `keepout ${id}`;
    case "board-edge": return "board edge";
    case "avoid-area": return "an avoid area of this call";
    case "zone": return `the ${board.netName(netId) ?? "copper"} zone ${id}`;
    case "new-route": return `new track of ${board.netName(netId ?? id)}`;
    case "hole": return `hole ${padName(board, id)}`;
    case "pad": return `pad ${padName(board, id)}${netId ? ` (${board.netName(netId)})` : ""}`;
  }
}

function padName(board: BoardModel, id: string): string {
  const cut = id.indexOf("|");
  return cut < 0 ? id : `${board.ref(id.slice(0, cut))}.${id.slice(cut + 1)}`;
}
