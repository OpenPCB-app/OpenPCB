import type { AiJsonSchemaObject } from "agentkit/contracts";
import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, DesignerPcbCommitRouteCommand, DesignerPcbMoveCopperCommand, DesignerPcbProjection, DesignerPcbUpdateTraceCommand, DesignerPcbUpdateViaCommand, PcbCopperLayerId, PcbTrace, PcbVia } from "../../../../../sdks/designer";
import { projectPointToSegment } from "../../../../../shared/pcb-geometry/segment-predicates";
import { boardTool, readBoard, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { presetOf } from "./rule-checks";
import { fitTo45 } from "./track-path";
import { changedCopper } from "./changed-items";
import { clearNames } from "./printed-names";
import { areaBox, at, BoardInputError, boxesOverlap, boxOf, listed, mm, xy, type BoardModel, type Box, type BoardPad } from "./board-model";

type Point = [number, number] | string;
interface NewTrack { net?: string; layer?: string; width_mm?: number; points: Point[] }
interface NewVia { net: string; x_mm: number; y_mm: number; diameter_mm?: number; drill_mm?: number; from_layer?: string; to_layer?: string; type?: PcbVia["viaType"] }
interface TrackChange { id: string; net?: string | null; width_mm?: number; layer?: string; points?: Point[] }
interface ViaChange { id: string; net?: string | null; x_mm?: number; y_mm?: number; diameter_mm?: number; drill_mm?: number; protection?: PcbVia["protection"] }
export interface CopperFilter { ids?: string[]; nets?: string[]; layer?: string; area?: unknown; what?: "tracks" | "vias" | "both"; all?: boolean }

const NEW_NET: AiJsonSchemaObject = { type: ["string", "null"], description: "Another net; null takes the net away. Change everything that touches in one call." };
const POINT: AiJsonSchemaObject = { description: "[x_mm, y_mm], or a pad such as \"U1.3\" for its centre.", type: ["array", "string"], items: { type: "number" } };
export const AREA_SCHEMA: AiJsonSchemaObject = { type: "object", required: ["x1_mm", "y1_mm", "x2_mm", "y2_mm"], additionalProperties: false,
  properties: { x1_mm: { type: "number" }, y1_mm: { type: "number" }, x2_mm: { type: "number" }, y2_mm: { type: "number" } } };
export const COPPER_FILTER_SCHEMA: AiJsonSchemaObject = { type: "object", additionalProperties: false, properties: {
  ids: { type: "array", items: { type: "string" } }, nets: { type: "array", items: { type: "string" }, description: "Names; * matches any text." },
  layer: { type: "string" }, area: { ...AREA_SCHEMA, description: "Whatever touches this rectangle." },
  what: { type: "string", enum: ["tracks", "vias", "both"] }, all: { type: "boolean", description: "Every track and via of the board." } } };

export function copperTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_edit_copper", effect: "write",
    description: "Draw, change and remove tracks and vias at exact coordinates, all in one step. Order inside a call: remove, change, add. " +
      "Give a via and the tracks that end on it their new places in the same call. New copper is checked as a whole against the design rules; if anything is too close, nothing is stored and the result names the blocker, the place and the missing distance. " +
      "Use pcb_route to have connections routed for you; use this tool for tracks you want in an exact place, single vias to a plane, wider power tracks, and rip-up. pcb_stitch places many stitching vias. " +
      "Width, via size and clearance come from the net class unless you give them. Segments run at multiples of 45°; other angles get a bend added. A track stays on one layer: to change layer, end it at a via and start the next one there.",
    properties: {
      remove: { ...COPPER_FILTER_SCHEMA, description: "Tracks and vias to take away. Conditions combine: nets + layer means both must hold." },
      tracks: { type: "array", maxItems: 1000, items: { type: "object", required: ["points"], additionalProperties: false, properties: {
        net: { type: "string", description: "Not needed when a point is a pad." }, layer: { type: "string", description: "e.g. F.Cu. Default: the layer of the pad it starts at." },
        width_mm: { type: "number", exclusiveMinimum: 0 }, points: { type: "array", minItems: 2, items: POINT } } } },
      vias: { type: "array", maxItems: 1000, items: { type: "object", required: ["net", "x_mm", "y_mm"], additionalProperties: false, properties: {
        net: { type: "string" }, x_mm: { type: "number" }, y_mm: { type: "number" },
        diameter_mm: { type: "number", exclusiveMinimum: 0 }, drill_mm: { type: "number", exclusiveMinimum: 0 },
        from_layer: { type: "string" }, to_layer: { type: "string" }, type: { type: "string", enum: ["through", "blind", "buried", "micro"], description: "Only through vias can be exported." } } } },
      change_tracks: { type: "array", items: { type: "object", required: ["id"], additionalProperties: false, properties: {
        id: { type: "string" }, net: NEW_NET, width_mm: { type: "number", exclusiveMinimum: 0 }, layer: { type: "string" }, points: { type: "array", minItems: 2, items: POINT } } } },
      change_vias: { type: "array", items: { type: "object", required: ["id"], additionalProperties: false, properties: {
        id: { type: "string" }, net: NEW_NET, x_mm: { type: "number", description: "Moves the via; its tracks stay." }, y_mm: { type: "number" },
        diameter_mm: { type: "number", exclusiveMinimum: 0 }, drill_mm: { type: "number", exclusiveMinimum: 0 },
        protection: { type: "string", enum: ["none", "tented", "plugged", "filled", "capped"] } } } },
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const { commands, notes } = planCopper(board, args);
      const { future, drilled } = withDrilled(board, commands);
      checkTwins(future.vias, drilled);
      const names = clearNames(board, future, drilled);
      return withProblems(await runBoardEdit(deps, context, designer, input, { toolName: "pcb_edit_copper", before: board, commands: [...commands, ...names.commands], notes,
        describe: (after) => ({ ...changedCopper(board, after), ...names.report }) }), names.problems);
    },
  });
}

/** The board with the vias these commands add, move or drill wider, for print that they would drill away. */
function withDrilled(board: BoardModel, commands: readonly DesignerBatchableCommand[]): { future: DesignerPcbProjection; drilled: Set<string> } {
  const { pcb } = board;
  const removed = new Set(commands.flatMap((command) => command.type === "pcb_delete_via" ? [command.viaId] : []));
  const centers = new Map(commands.flatMap((command) => command.type === "pcb_move_copper" ? command.vias.map((via) => [via.viaId, via.centerMm] as const) : []));
  const drills = new Map(commands.flatMap((command) => command.type === "pcb_update_via" && command.drillMm !== undefined ? [[command.viaId, command.drillMm] as const] : []));
  const old = pcb.vias.filter((via) => !removed.has(via.id));
  const kept = old.map((via) => ({ ...via, centerMm: centers.get(via.id) ?? via.centerMm, drillMm: drills.get(via.id) ?? via.drillMm }));
  const changed = kept.filter((via, index) => via.centerMm !== old[index]!.centerMm || via.drillMm !== old[index]!.drillMm);
  const added = commands.flatMap((command) => command.type === "pcb_commit_route" ? command.vias : []).map((via, index): PcbVia => {
    const netClass = board.netClass(via.netId);
    return { id: `new ${index}`, netId: via.netId, netClassId: netClass.id, centerMm: via.centerMm, diameterMm: via.diameterMmOverride ?? netClass.viaDiameterMm, drillMm: via.drillMmOverride ?? netClass.viaDrillMm,
      fromLayer: via.fromLayer ?? board.layers[0]!, toLayer: via.toLayer ?? board.layers.at(-1)!, viaType: via.viaType ?? "through", protection: "tented", provenance: "route" };
  });
  return { drilled: new Set([...changed, ...added].map((via) => via.id)), future: { ...pcb, vias: [...kept, ...added] } };
}

/** Two vias in one place are one via made twice. Where their layers differ, they are a stack. */
function checkTwins(vias: readonly PcbVia[], drilled: ReadonlySet<string>): void {
  for (const [index, via] of vias.entries()) {
    const twin = vias.slice(index + 1).find((other) => (drilled.has(via.id) || drilled.has(other.id)) && other.fromLayer === via.fromLayer && other.toLayer === via.toLayer &&
      Math.hypot(other.centerMm.x - via.centerMm.x, other.centerMm.y - via.centerMm.y) < 0.001);
    if (twin) throw new BoardInputError(`Two vias would stand at ${at(via.centerMm)}${drilled.has(via.id) ? "" : `; the one there now is ${via.id}`}. Leave one out.`);
  }
}

export function planCopper(board: BoardModel, args: Record<string, unknown>): { commands: DesignerBatchableCommand[]; notes: string[] } {
  const commands: DesignerBatchableCommand[] = [];
  const notes: string[] = [];
  const fitted = (points: Array<{ x: number; y: number }>, label: string) => {
    const path = fitTo45(points);
    if (JSON.stringify(path) !== JSON.stringify(points)) notes.push(`${label}: tracks run at multiples of 45°, so the path became ${JSON.stringify(path.map(({ x, y }) => [x / 1e6, y / 1e6]))}.`);
    return path;
  };
  if (args.remove) commands.push(...removeCopper(board, args.remove as CopperFilter));
  const named = new Set(commands.flatMap((command) => command.type === "pcb_delete_trace" ? [command.traceId] : command.type === "pcb_delete_via" ? [command.viaId] : []));
  const once = (id: string) => {
    if (named.has(id)) throw new BoardInputError(`${id} is named twice in this call. Remove it, or give all its new values in one entry.`);
    named.add(id);
  };
  const netPatch = (net?: string | null) => net === undefined ? {} : { netId: net === null ? null : board.netId(net) };
  const moved: Pick<DesignerPcbMoveCopperCommand, "traces" | "vias"> = { traces: [], vias: [] };
  const values: Array<DesignerPcbUpdateTraceCommand | DesignerPcbUpdateViaCommand> = [];
  for (const { id, net, width_mm: widthMm, layer, points } of (args.change_tracks ?? []) as TrackChange[]) {
    const { id: traceId } = traceOf(board, id);
    once(id);
    if (points) moved.traces.push({ traceId, pointsNm: fitted(pointsOf(board, points).map(({ at }) => at), `track ${id}`) });
    if (net !== undefined || widthMm !== undefined || layer !== undefined) values.push({ type: "pcb_update_trace", traceId, ...netPatch(net),
      ...(widthMm === undefined ? {} : { widthMm }), ...(layer === undefined ? {} : { layer: board.layer(layer) }) });
  }
  for (const { id, net, x_mm: x, y_mm: y, diameter_mm: diameterMm, drill_mm: drillMm, protection } of (args.change_vias ?? []) as ViaChange[]) {
    if (!board.pcb.vias.some((item) => item.id === id)) throw new BoardInputError(`No via ${id} on this board.`);
    once(id);
    if ((x === undefined) !== (y === undefined)) throw new BoardInputError(`via ${id}: x_mm and y_mm belong together.`);
    if (x !== undefined) moved.vias.push({ viaId: id, centerMm: { x, y: y! } });
    if (net !== undefined || diameterMm !== undefined || drillMm !== undefined || protection !== undefined) values.push({ type: "pcb_update_via", viaId: id, ...netPatch(net),
      ...(diameterMm === undefined ? {} : { diameterMm }), ...(drillMm === undefined ? {} : { drillMm }), ...(protection === undefined ? {} : { protection }) });
  }
  // Without a gap between them, the batch judges these once, in their end state: half a change, such as the
  // new layer on the old path, may well be in the way.
  if (moved.traces.length || moved.vias.length) commands.push({ type: "pcb_move_copper", ...moved });
  commands.push(...values);
  const newTraces = ((args.tracks ?? []) as NewTrack[]).map((track, index) => {
    const trace = newTrace(board, track, index);
    return { ...trace, pointsNm: fitted(trace.pointsNm, `tracks[${index}]`) };
  });
  const newVias = ((args.vias ?? []) as NewVia[]).map((via) => newVia(board, via));
  if (newTraces.length || newVias.length) commands.push({ type: "pcb_commit_route", traces: newTraces, vias: newVias });
  return { commands, notes };
}

function traceOf(board: BoardModel, id: string): PcbTrace {
  const trace = board.pcb.traces.find((item) => item.id === id);
  if (!trace) throw new BoardInputError(`No track ${id} on this board.`);
  return trace;
}

function pointsOf(board: BoardModel, points: readonly Point[]): Array<{ at: { x: number; y: number }; pad: BoardPad | null }> {
  return points.map((point) => {
    if (typeof point === "string") {
      const pad = board.pad(point);
      return { at: { x: Math.round(pad.centerMm.x * 1e6), y: Math.round(pad.centerMm.y * 1e6) }, pad };
    }
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) throw new BoardInputError(`${JSON.stringify(point)} is not a point. Write [x_mm, y_mm] or a pad such as "U1.3".`);
    return { at: { x: Math.round(point[0] * 1e6), y: Math.round(point[1] * 1e6) }, pad: null };
  });
}

function newTrace(board: BoardModel, track: NewTrack, index: number): DesignerPcbCommitRouteCommand["traces"][number] {
  const points = pointsOf(board, track.points);
  const pads = points.flatMap(({ pad }) => pad ? [pad] : []);
  const label = `tracks[${index}]`;
  const netId = track.net ? board.netId(track.net) : pads[0]?.netId;
  if (!netId) throw new BoardInputError(`${label} needs a net: ${pads[0] ? `pad ${pads[0].name} has none` : "no point of it is a pad"}.`);
  const foreign = pads.find((pad) => pad.netId !== netId);
  if (foreign) throw new BoardInputError(`${label} is ${board.netName(netId)} but ${foreign.name} is ${foreign.net ?? "not connected"}. That would be a short circuit.`);
  const layer: PcbCopperLayerId | undefined = track.layer ? board.layer(track.layer) : pads[0]?.layers[0];
  if (!layer) throw new BoardInputError(`${label} needs a layer.`);
  const unreachable = pads.find((pad) => !pad.layers.includes(layer));
  if (unreachable) throw new BoardInputError(`${label} runs on ${layer} but pad ${unreachable.name} is on ${unreachable.layers.join(", ")}. Use that layer up to a via.`);
  const netClass = board.netClass(netId);
  return { layer, pointsNm: points.map(({ at }) => at), widthMm: track.width_mm ?? netClass.traceWidthMm, netId, netClassId: netClass.id, segmentMode: "manhattan-45" };
}

function newVia(board: BoardModel, via: NewVia): DesignerPcbCommitRouteCommand["vias"][number] {
  const netId = board.netId(via.net);
  const preset = presetOf(board.pcb.board);
  if (via.type && via.type !== "through") {
    const limit = preset && !preset.viaTypes.has(via.type) ? `${preset.name} does not offer ${via.type} vias. ` : "";
    throw new BoardInputError(`${limit}OpenPCB exports through drills only. Use a through via from F.Cu to B.Cu.`);
  }
  if ((via.from_layer && board.layer(via.from_layer) !== "F.Cu") ||
      (via.to_layer && board.layer(via.to_layer) !== "B.Cu")) {
    throw new BoardInputError("A through via must run from F.Cu to B.Cu.");
  }
  return { centerMm: { x: via.x_mm, y: via.y_mm }, netId, netClassId: board.netClass(netId).id,
    ...(via.diameter_mm === undefined ? {} : { diameterMmOverride: via.diameter_mm }), ...(via.drill_mm === undefined ? {} : { drillMmOverride: via.drill_mm }),
    ...(via.from_layer ? { fromLayer: board.layer(via.from_layer) } : {}), ...(via.to_layer ? { toLayer: board.layer(via.to_layer) } : {}),
    ...(via.type ? { viaType: via.type } : {}) };
}

/** Every track and via that meets all conditions given. */
export function selectCopper(board: BoardModel, filter: CopperFilter): { traces: PcbTrace[]; vias: PcbVia[] } {
  const { ids, nets, layer, what = "both", all } = filter;
  const area = areaBox(filter.area);
  if (!ids && !nets && !layer && !area && !all) throw new BoardInputError("Say what to select: ids, nets, layer or area; or all: true for every track and via.");
  const wantedIds = ids && new Set(ids);
  const wantedNets = nets && new Set(nets.flatMap((name) => board.netsMatching(name)));
  const onLayer = layer ? board.layer(layer) : null;
  const traces = what === "vias" ? [] : board.pcb.traces.filter((trace) => (!wantedIds || wantedIds.has(trace.id)) && (!wantedNets || (trace.netId !== null && wantedNets.has(trace.netId))) &&
    (!onLayer || trace.layer === onLayer) && (!area || touchesArea(trace, area)));
  // A via belongs to every layer it passes, so asking for one layer means tracks, unless vias are named.
  const vias = what === "tracks" || (onLayer && what !== "vias") ? [] : board.pcb.vias.filter((via) => (!wantedIds || wantedIds.has(via.id)) && (!wantedNets || (via.netId !== null && wantedNets.has(via.netId))) &&
    (!area || boxesOverlap(around(via.centerMm, via.diameterMm / 2), area)));
  if (wantedIds) {
    const found = new Set([...traces, ...vias].map((item) => item.id));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length) throw new BoardInputError(`Not found among the selected tracks and vias: ${missing.slice(0, 10).join(", ")}.`);
  }
  return { traces, vias };
}

function around(at: { x: number; y: number }, reach: number): Box {
  return { minX: at.x - reach, minY: at.y - reach, maxX: at.x + reach, maxY: at.y + reach };
}

function touchesArea(trace: PcbTrace, area: Box): boolean {
  const points = trace.pointsNm.map((point) => ({ x: point.x / 1e6, y: point.y / 1e6 }));
  const reach = trace.widthMm / 2;
  return points.some((start, index) => {
    const end = points[index + 1] ?? start;
    if (!boxesOverlap(boxOf([start, end]), area, reach)) return false;
    const isInside = (point: { x: number; y: number }) => boxesOverlap(around(point, 0), area, reach);
    if (isInside(start) || isInside(end)) return true;
    const corners = [{ x: area.minX, y: area.minY }, { x: area.maxX, y: area.minY }, { x: area.maxX, y: area.maxY }, { x: area.minX, y: area.maxY }];
    const side = (point: { x: number; y: number }) => Math.sign((end.x - start.x) * (point.y - start.y) - (end.y - start.y) * (point.x - start.x));
    // The boxes meet, so a segment misses the rectangle only when all corners lie on one side of it.
    return new Set(corners.map(side)).size > 1 || corners.some((corner) => projectPointToSegment(corner, start, end).distance < reach);
  });
}

function removeCopper(board: BoardModel, filter: CopperFilter): DesignerBatchableCommand[] {
  const { traces, vias } = selectCopper(board, filter);
  if (!traces.length && !vias.length) throw new BoardInputError("No track or via matches what you asked to remove.");
  return [...traces.map((item) => ({ type: "pcb_delete_trace", traceId: item.id }) as const), ...vias.map((item) => ({ type: "pcb_delete_via", viaId: item.id }) as const)];
}
