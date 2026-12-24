import type { AiJsonSchemaObject } from "agentkit/contracts";
import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, DesignerPcbProjection, PcbFreeHole, PcbFreePad, PcbOverlayLayer, PcbOverlayShape, PcbOverlayText, PcbPointMm } from "../../../../../sdks/designer";
import { FAB_PRESETS } from "../../../../../shared/drc/fab-presets";
import { zoneRingValidity } from "../../../../../shared/pcb-areas/zone-parse";
import { boardCopperRecords } from "../../../../../shared/pcb-connectivity/board-connectivity";
import { freePadItemKey, toCopperItems, type CopperItem } from "../../../../../shared/pcb-connectivity/copper-items";
import { copperTouch } from "../../../../../shared/pcb-connectivity/touch";
import { ringsOverlapPositiveArea } from "../../../../../shared/pcb-geometry/area-overlap";
import { polylineInsideRegion, regionBoundaryDistancePoint, regionBoundaryDistancePolyline, regionContainsPoint } from "../../../../../shared/pcb-geometry/board-region";
import { below } from "../../../../../shared/pcb-geometry/tolerance";
import { overlayShapePolyline } from "../../../../../shared/rendering/pcb/artwork/overlay-shapes";
import { buildSilkArtwork, DEFAULT_OVERLAY_STROKE_MM } from "../../../../../shared/rendering/pcb/artwork/silk-artwork";
import { hasGlyph } from "../../../../../shared/rendering/pcb/artwork/stroke-font";
import { freeHoleDrill } from "../../../../../shared/rendering/pcb/pcb-drills";
import { boardTool, readBoard, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { at, BoardInputError, boxOf, circleAround, circleOf, listed, mm, xy, type BoardModel, type Box } from "./board-model";
import { drawingRow, freePadRow, holeRow, textRow } from "./board-read";
import { clearNames, overHoleProblem, printOverHoles } from "./printed-names";
import { byReference } from "./schematic-model";

type Fields = Record<string, unknown>;
type Pair = [number, number];
interface NewHole { x_mm: number; y_mm: number; drill_mm: number; head_mm?: number }
interface PadFields { type?: "smd" | "conn" | "std"; shape?: PcbFreePad["shape"]; width_mm?: number; height_mm?: number; drill_mm?: number; net?: string | null; roundrect_ratio?: number; mask_expansion_mm?: number }
interface TextFields { text?: string; height_mm?: number; align?: PcbOverlayText["justify"]; mirror?: boolean }
interface DrawingFields { points?: Pair[]; radius_mm?: number; stroke_mm?: number; fill?: boolean }
interface Placed { x_mm?: number; y_mm?: number; rotation_deg?: number; layer?: string }
type NewPad = PadFields & Placed & { x_mm: number; y_mm: number; type: NonNullable<PadFields["type"]>; shape: PcbFreePad["shape"]; width_mm: number };
type NewText = TextFields & Placed & { x_mm: number; y_mm: number; text: string };
type NewDrawing = DrawingFields & { kind: PcbOverlayShape["kind"]; points: Pair[]; layer?: string };
type Change = Placed & PadFields & TextFields & DrawingFields & { id: string; locked?: boolean };

const NUMBER: AiJsonSchemaObject = { type: "number" };
const SIZE: AiJsonSchemaObject = { type: "number", exclusiveMinimum: 0 };
const HEAD: AiJsonSchemaObject = { ...SIZE, description: "Diameter of the screw head or washer: a keepout for copper and parts of this size comes with the hole, on both outer layers." };
const TEXT: AiJsonSchemaObject = { type: "string" };
const FLAG: AiJsonSchemaObject = { type: "boolean" };
const AT = { x_mm: NUMBER, y_mm: NUMBER };
const POINTS: AiJsonSchemaObject = { type: "array", minItems: 1, items: { type: "array", items: NUMBER } };
const SHAPE: AiJsonSchemaObject = { type: "string", enum: ["circle", "rect", "oval", "roundrect"] };
const RATIO: AiJsonSchemaObject = { type: "number", minimum: 0, maximum: 0.5, description: "roundrect only." };
const ALIGN: AiJsonSchemaObject = { type: "string", enum: ["left", "center", "right"] };
const NET: AiJsonSchemaObject = { type: ["string", "null"] };
const list = (required: string[], properties: Record<string, AiJsonSchemaObject>, description?: string): AiJsonSchemaObject =>
  ({ type: "array", maxItems: 200, ...(description ? { description } : {}), items: { type: "object", required, additionalProperties: false, properties } });

/** The editor's own default for new text. */
const DEFAULT_TEXT_HEIGHT_MM = 1;
const MAX_ROWS = 30;
const MAX_POINTS = 8;

export function featuresTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_edit_features", effect: "write",
    description: "Add, change and delete what is on the board without being a part: mounting and tooling holes, free pads (test points, fiducials, plated or grounded mounting holes), and silkscreen or fab-layer texts and drawings. Many per call, one undo step; order: delete, change, add. " +
      "Example, four M3 mounting holes and a label: {\"corner_holes\": {\"inset_mm\": 4, \"drill_mm\": 3.2, \"head_mm\": 6}, \"texts\": [{\"text\": \"REV A\", \"x_mm\": 0, \"y_mm\": 12}]}. " +
      "Holes are not plated. For a plated one that joins a net use a pad of type std. head_mm keeps copper and parts away from the screw head and names what stands there now; that room moves and goes with its hole. A name printed where a new hole comes is moved. " +
      "Only silkscreen texts and drawings are printed; fab and courtyard layers are notes in OpenPCB. The board outline is not changed here. Slots and castellated pads are not supported. " +
      "The result gives the distance from each hole to the board edge, and the space, line width and factory limits of each text. " +
      "Deleting waits for the user's approval, and the rest of the call waits with it. Ids come from designer_get_pcb_state (features).",
    properties: {
      holes: list(["x_mm", "y_mm", "drill_mm"], { ...AT, drill_mm: SIZE, head_mm: HEAD }),
      corner_holes: { type: "object", required: ["inset_mm", "drill_mm"], additionalProperties: false, description: "One hole in each of the four board corners.",
        properties: { inset_mm: { ...SIZE, description: "From both board edges to the hole centre." }, drill_mm: SIZE, head_mm: SIZE } },
      pads: list(["x_mm", "y_mm", "type", "shape", "width_mm"], { ...AT,
        type: { type: "string", enum: ["smd", "conn", "std"], description: "smd: with solder paste. conn: bare copper without paste, for test points and fiducials. std: plated hole through all layers, needs drill_mm." },
        shape: SHAPE, width_mm: SIZE, height_mm: { ...SIZE, description: "Default: width_mm." }, drill_mm: SIZE, layer: { ...TEXT, description: "Default F.Cu." }, net: { ...NET, description: "Default: none." },
        rotation_deg: NUMBER, roundrect_ratio: RATIO, mask_expansion_mm: { ...NUMBER, description: "Mask opening beyond the copper, per side. Default: the board's." } }),
      texts: list(["text", "x_mm", "y_mm"], { text: TEXT, ...AT, layer: { ...TEXT, description: "F.SilkS (default), B.SilkS, F.Fab, B.Fab, F.CrtYd, B.CrtYd." }, height_mm: { ...SIZE, description: "Capital letter height. Default 1." },
        rotation_deg: NUMBER, align: ALIGN, mirror: { ...FLAG, description: "Default: true on bottom layers, so it reads from below." } }),
      drawings: list(["kind", "points"], { kind: { type: "string", enum: ["line", "polyline", "rect", "circle", "polygon"] },
        points: { ...POINTS, description: "[[x_mm, y_mm], …]. rect: two opposite corners. circle: the centre." }, radius_mm: { ...SIZE, description: "circle only." }, layer: TEXT, stroke_mm: { ...SIZE, description: `Default ${DEFAULT_OVERLAY_STROKE_MM}.` }, fill: FLAG }),
      change: list(["id"], { id: TEXT, ...AT, rotation_deg: NUMBER, layer: TEXT, drill_mm: SIZE, type: TEXT, shape: SHAPE, width_mm: SIZE, height_mm: SIZE, net: NET, roundrect_ratio: RATIO, mask_expansion_mm: NUMBER,
        text: TEXT, align: ALIGN, mirror: FLAG, points: POINTS, radius_mm: SIZE, stroke_mm: SIZE, fill: FLAG, locked: FLAG }, "Any of these by id; give what changes."),
      delete: { type: "array", items: TEXT, description: "Ids." },
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const { commands, notes, heads } = planFeatures(board, args);
      const { future, drilled } = withHoles(board, commands, heads);
      const names = clearNames(board, future, drilled);
      const problems: string[] = [];
      const result = await runBoardEdit(deps, context, designer, input, { toolName: "pcb_edit_features", before: board, commands: [...commands, ...names.commands], notes,
        describe: (after) => {
          const report = describeFeatures(board, after, new Set(((args.change ?? []) as Change[]).map((item) => plainId(item.id))), args.dry_run === true, heads);
          problems.push(...report.problems);
          return { ...report.data, ...names.report };
        } });
      return withProblems(result, problems);
    },
  });
}

const plainId = (id: string) => id.startsWith("pad:") ? id.slice(4) : id;

const HEAD_NAME = "screw head";

/** Room for a screw head around a new or moved hole. */
interface Head { at: PcbPointMm; diameterMm: number }

/** The keepout that came with this hole for its screw head. */
export function headRoomOf({ pcb }: BoardModel, { centerMm }: PcbFreeHole): { id: string; diameterMm: number } | null {
  for (const { id, name, lockedAt, pointsMm } of pcb.keepouts) {
    const circle = name === HEAD_NAME && !lockedAt ? circleOf(pointsMm) : null;
    if (circle && Math.hypot(circle.center.x - centerMm.x, circle.center.y - centerMm.y) < 0.001) return { id, diameterMm: mm(circle.radiusMm * 2) };
  }
  return null;
}

function planFeatures(board: BoardModel, args: Fields): { commands: DesignerBatchableCommand[]; notes: string[]; heads: Head[] } {
  const commands: DesignerBatchableCommand[] = [];
  const heads: Head[] = [];
  const named = new Set<string>();
  const deleted = ((args.delete ?? []) as string[]).map(plainId);
  for (const id of deleted) {
    const found = featureOf(board, id, named);
    if (found.item.lockedAt) throw new BoardInputError(`${found.label} is locked. Unlock it first, in a call of its own: change with locked: false.`);
    commands.push(found.kind === "hole" ? { type: "pcb_delete_free_hole", freeHoleId: id } : found.kind === "pad" ? { type: "pcb_delete_free_pad", freePadId: id }
      : found.kind === "text" ? { type: "pcb_delete_overlay_text", overlayTextId: id } : { type: "pcb_delete_overlay_shape", overlayShapeId: id });
    const room = found.kind === "hole" ? headRoomOf(board, found.item) : null;
    if (room) commands.push({ type: "pcb_delete_keepout", keepoutId: room.id });
  }
  for (const change of (args.change ?? []) as Change[]) {
    const found = featureOf(board, plainId(change.id), named);
    commands.push(...planChange(board, change, found));
    if (found.kind !== "hole" || (change.x_mm === undefined && change.y_mm === undefined)) continue;
    const room = headRoomOf(board, found.item);
    if (!room) continue;
    const to = { x: change.x_mm ?? found.item.centerMm.x, y: change.y_mm ?? found.item.centerMm.y };
    heads.push({ at: to, diameterMm: room.diameterMm });
    commands.push({ type: "pcb_update_keepout", keepoutId: room.id, pointsMm: circleAround(to, room.diameterMm / 2) });
  }

  for (const { x_mm: x, y_mm: y, drill_mm: drillMm, head_mm: diameterMm } of [...((args.holes ?? []) as NewHole[]), ...cornerHoles(board, args.corner_holes as CornerHoles | undefined)]) {
    commands.push({ type: "pcb_add_free_hole", centerMm: { x, y }, drillMm });
    if (diameterMm === undefined) continue;
    if (diameterMm <= drillMm) throw new BoardInputError(`The hole at [${x}, ${y}]: a head of ${diameterMm} mm falls through a hole of ${drillMm} mm. head_mm is the diameter of the screw head or washer.`);
    heads.push({ at: { x, y }, diameterMm });
    commands.push({ type: "pcb_add_keepout", name: HEAD_NAME, layers: [board.layers[0]!, board.layers.at(-1)!], pointsMm: circleAround({ x, y }, diameterMm / 2), restrictions: { tracks: true, vias: true, pads: true, copperPour: true, footprints: true } });
  }
  checkHoles(board, commands);
  for (const [index, pad] of ((args.pads ?? []) as NewPad[]).entries()) {
    const height = pad.height_mm ?? pad.width_mm;
    const layer = board.layer(pad.layer ?? "top");
    checkPad(board, `pads[${index}]`, { padType: pad.type, shape: pad.shape, widthMm: pad.width_mm, heightMm: height, drillMm: pad.drill_mm ?? null, layer, roundrectRatio: pad.roundrect_ratio, solderMaskExpansionMm: pad.mask_expansion_mm ?? null });
    commands.push({ type: "pcb_add_free_pad", centerMm: { x: pad.x_mm, y: pad.y_mm }, rotationDeg: pad.rotation_deg ?? 0, padType: pad.type, shape: pad.shape, widthMm: pad.width_mm, heightMm: height,
      ...(pad.roundrect_ratio === undefined ? {} : { roundrectRatio: pad.roundrect_ratio }), ...(pad.drill_mm === undefined ? {} : { drillMm: pad.drill_mm }), layer,
      netId: pad.net === undefined || pad.net === null ? null : board.netId(pad.net), ...(pad.mask_expansion_mm === undefined ? {} : { solderMaskExpansionMm: pad.mask_expansion_mm }) });
  }
  for (const [index, text] of ((args.texts ?? []) as NewText[]).entries()) {
    const layer = drawingLayer(text.layer ?? "F.SilkS");
    checkText(`texts[${index}]`, text.text, layer);
    commands.push({ type: "pcb_add_overlay_text", layer, positionMm: { x: text.x_mm, y: text.y_mm }, text: text.text, fontSizeMm: text.height_mm ?? DEFAULT_TEXT_HEIGHT_MM, rotationDeg: text.rotation_deg ?? 0,
      mirror: text.mirror ?? isBottom(layer), justify: text.align ?? "center" });
  }
  for (const [index, drawing] of ((args.drawings ?? []) as NewDrawing[]).entries()) {
    const label = `drawings[${index}]`;
    const pointsMm = drawingPoints(label, drawing.kind, drawing.points, drawing.radius_mm, null);
    if (drawing.fill) checkFill(label, drawing.kind, pointsMm);
    commands.push({ type: "pcb_add_overlay_shape", layer: drawingLayer(drawing.layer ?? "F.SilkS"), kind: drawing.kind, pointsMm, strokeWidthMm: drawing.stroke_mm ?? DEFAULT_OVERLAY_STROKE_MM, fill: drawing.fill ? "solid" : "none" });
  }
  return { commands, notes: deleted.length ? ["Deleting needs the user's approval in OpenPCB. This call is applied or refused as a whole, so nothing of it is on the board until then."] : [], heads };
}

/** The board with the holes of these commands, for print that they would drill away. A screw head covers print like a hole. */
function withHoles({ pcb }: BoardModel, commands: readonly DesignerBatchableCommand[], heads: readonly Head[]): { future: DesignerPcbProjection; drilled: Set<string> } {
  const { freeHoles, touched } = holesAfter(pcb.freeHoles, commands);
  const headOf = (center: PcbPointMm) => heads.find((head) => head.at.x === center.x && head.at.y === center.y)?.diameterMm ?? 0;
  return { future: { ...pcb, freeHoles: freeHoles.map((hole) => touched.has(hole.id) ? { ...hole, drillMm: Math.max(hole.drillMm, headOf(hole.centerMm)) } : hole) }, drilled: touched };
}

/** The holes after these commands, and which of them are new or changed. */
function holesAfter(before: readonly PcbFreeHole[], commands: readonly DesignerBatchableCommand[]): { freeHoles: PcbFreeHole[]; touched: Set<string> } {
  const holes = new Map(before.map((hole) => [hole.id, hole]));
  const touched = new Set<string>();
  for (const [index, command] of commands.entries()) {
    if (command.type === "pcb_delete_free_hole") holes.delete(command.freeHoleId);
    if (command.type === "pcb_update_free_hole") {
      const hole = holes.get(command.freeHoleId)!;
      holes.set(hole.id, { ...hole, centerMm: command.centerMm ?? hole.centerMm, drillMm: command.drillMm ?? hole.drillMm });
      if (command.centerMm || command.drillMm) touched.add(hole.id);
    }
    if (command.type === "pcb_add_free_hole") {
      const id = `new ${index}`;
      holes.set(id, { id, centerMm: command.centerMm, drillMm: command.drillMm, lockedAt: null } as PcbFreeHole);
      touched.add(id);
    }
  }
  return { freeHoles: [...holes.values()], touched };
}

/** Two drills in one place are one hole made twice, or a broken drill. */
function checkHoles(board: BoardModel, commands: readonly DesignerBatchableCommand[]): void {
  const { freeHoles, touched } = holesAfter(board.pcb.freeHoles, commands);
  for (const [index, hole] of freeHoles.entries()) {
    for (const other of freeHoles.slice(index + 1)) {
      if (!touched.has(hole.id) && !touched.has(other.id)) continue;
      const apart = Math.hypot(hole.centerMm.x - other.centerMm.x, hole.centerMm.y - other.centerMm.y);
      if (apart >= (hole.drillMm + other.drillMm) / 2) continue;
      const [mine, known] = touched.has(other.id) ? [other, hole] : [hole, other];
      const what = known.id.startsWith("new ") ? `another hole of this call` : `hole ${known.id}`;
      throw new BoardInputError(apart < 0.001 ? `At ${at(mine.centerMm)} there is a hole already: ${what}, ${mm(known.drillMm)} mm. Leave this one out, or change that hole by its id.`
        : `The hole at ${at(mine.centerMm)} would run into ${what} at ${at(known.centerMm)}: their centres are ${mm(apart)} mm apart, and the two drills need ${mm((hole.drillMm + other.drillMm) / 2)} mm. Move one of them.`);
    }
  }
}

type Feature = { label: string } & ({ kind: "hole"; item: PcbFreeHole } | { kind: "pad"; item: PcbFreePad } | { kind: "text"; item: PcbOverlayText } | { kind: "drawing"; item: PcbOverlayShape });

function featureOf(board: BoardModel, id: string, named: Set<string>): Feature {
  const { freeHoles, freePads, overlayTexts, overlayShapes } = board.pcb;
  const byId = (item: { id: string }) => item.id === id;
  if (named.has(id)) throw new BoardInputError(`${id} is named twice in this call. Put all its changes in one entry, or only delete it.`);
  named.add(id);
  const hole = freeHoles.find(byId);
  if (hole) return { kind: "hole", item: hole, label: `Hole ${id}` };
  const pad = freePads.find(byId);
  if (pad) return { kind: "pad", item: pad, label: `Pad ${id}` };
  const text = overlayTexts.find(byId);
  if (text) return { kind: "text", item: text, label: `Text ${id} (${quoted(text.text)})` };
  const drawing = overlayShapes.find(byId);
  if (drawing) return { kind: "drawing", item: drawing, label: `Drawing ${id}` };
  throw new BoardInputError(`No hole, free pad, text or drawing ${id} on this board. It has ${freeHoles.length} holes, ${freePads.length} free pads, ${overlayTexts.length} texts and ${overlayShapes.length} drawings: ` +
    "designer_get_pcb_state with include: [\"features\"] lists their ids. Pads and holes of a part belong to its footprint.");
}

const CHANGEABLE: Record<Feature["kind"], readonly string[]> = {
  hole: ["x_mm", "y_mm", "drill_mm"],
  pad: ["x_mm", "y_mm", "rotation_deg", "layer", "drill_mm", "type", "shape", "width_mm", "height_mm", "net", "roundrect_ratio", "mask_expansion_mm"],
  text: ["x_mm", "y_mm", "rotation_deg", "layer", "text", "height_mm", "align", "mirror"],
  drawing: ["points", "radius_mm", "layer", "stroke_mm", "fill"],
};

function planChange(board: BoardModel, change: Change, { kind, item, label }: Feature): DesignerBatchableCommand[] {
  const given = Object.keys(change).filter((key) => key !== "id" && key !== "locked");
  const wrong = given.find((key) => !CHANGEABLE[kind].includes(key));
  if (wrong) throw new BoardInputError(`${label} has no ${wrong}. It takes ${CHANGEABLE[kind].join(", ")} and locked.`);
  if (!given.length && change.locked === undefined) throw new BoardInputError(`${label}: say what to change.`);
  if (item.lockedAt && change.locked !== false && given.length) throw new BoardInputError(`${label} is locked. Add locked: false to the change to unlock it.`);
  if (!given.length && change.locked === Boolean(item.lockedAt)) return [];
  const lock = change.locked === undefined ? {} : { locked: change.locked };
  const moved = (at: PcbPointMm) => change.x_mm === undefined && change.y_mm === undefined ? null : { x: change.x_mm ?? at.x, y: change.y_mm ?? at.y };

  if (kind === "hole") {
    if (item.drillSlot && change.drill_mm !== undefined) throw new BoardInputError(`${label} is a slot. Its size cannot be changed here.`);
    const centerMm = moved(item.centerMm);
    return [{ type: "pcb_update_free_hole", freeHoleId: item.id, ...(centerMm ? { centerMm } : {}), ...(change.drill_mm === undefined ? {} : { drillMm: change.drill_mm }), ...lock }];
  }
  if (kind === "pad") {
    if (change.type !== undefined && !["smd", "conn", "std"].includes(change.type)) throw new BoardInputError(`${label}: type is smd, conn or std, not ${change.type}.`);
    const type = change.type ?? item.padType;
    const shape = change.shape ?? item.shape;
    const width = change.width_mm ?? item.widthMm;
    const height = change.height_mm ?? (shape === "circle" ? width : item.heightMm);
    if (item.drillSlot && (change.drill_mm !== undefined || change.type !== undefined)) throw new BoardInputError(`${label} has a slot. Its type and drill cannot be changed here.`);
    const drilled = type === "std" || type === "hole";
    // A pad that stops being a hole loses its drill; a flat one that was imported with a drill keeps it.
    const drill = change.drill_mm ?? (change.type !== undefined && !drilled ? null : item.drillMm);
    const layer = change.layer === undefined ? item.layer : board.layer(change.layer);
    if (PAD_CHECKED.some((key) => given.includes(key))) checkPad(board, label, { padType: type, shape, widthMm: width, heightMm: height, drillMm: change.drill_mm === undefined && !drilled ? null : drill, layer,
      roundrectRatio: change.roundrect_ratio, solderMaskExpansionMm: change.mask_expansion_mm ?? item.solderMaskExpansionMm });
    const centerMm = moved(item.centerMm);
    return [{ type: "pcb_update_free_pad", freePadId: item.id, ...(centerMm ? { centerMm } : {}), ...(change.rotation_deg === undefined ? {} : { rotationDeg: change.rotation_deg }), ...(change.type === undefined ? {} : { padType: change.type }),
      ...(change.shape === undefined ? {} : { shape }), ...(change.width_mm === undefined ? {} : { widthMm: width }), ...(change.height_mm === undefined ? {} : { heightMm: height }),
      ...(change.roundrect_ratio === undefined ? {} : { roundrectRatio: change.roundrect_ratio }), ...(drill === item.drillMm ? {} : { drillMm: drill }), ...(change.layer === undefined ? {} : { layer }),
      ...(change.net === undefined ? {} : { netId: change.net === null ? null : board.netId(change.net) }), ...(change.mask_expansion_mm === undefined ? {} : { solderMaskExpansionMm: change.mask_expansion_mm }), ...lock }];
  }
  const layer = change.layer === undefined ? undefined : drawingLayer(change.layer);
  if (kind === "text") {
    if (change.text !== undefined || layer) checkText(label, change.text ?? item.text, layer ?? item.layer);
    const mirror = change.mirror ?? (layer && isBottom(layer) !== isBottom(item.layer) ? isBottom(layer) : undefined);
    const positionMm = moved(item.positionMm);
    return [{ type: "pcb_update_overlay_text", overlayTextId: item.id, ...(layer ? { layer } : {}), ...(positionMm ? { positionMm } : {}), ...(change.text === undefined ? {} : { text: change.text }),
      ...(change.height_mm === undefined ? {} : { fontSizeMm: change.height_mm }), ...(change.rotation_deg === undefined ? {} : { rotationDeg: change.rotation_deg }), ...(mirror === undefined ? {} : { mirror }),
      ...(change.align === undefined ? {} : { justify: change.align }), ...lock }];
  }
  const pointsMm = change.points || change.radius_mm !== undefined ? drawingPoints(label, item.kind, change.points ?? null, change.radius_mm, item.pointsMm) : null;
  if (change.fill ?? (item.fill === "solid" && pointsMm)) checkFill(label, item.kind, pointsMm ?? item.pointsMm);
  return [{ type: "pcb_update_overlay_shape", overlayShapeId: item.id, ...(layer ? { layer } : {}), ...(pointsMm ? { pointsMm } : {}), ...(change.stroke_mm === undefined ? {} : { strokeWidthMm: change.stroke_mm }),
    ...(change.fill === undefined ? {} : { fill: change.fill ? "solid" : "none" }), ...lock }];
}

interface CornerHoles { inset_mm: number; drill_mm: number; head_mm?: number }

function cornerHoles(board: BoardModel, corners: CornerHoles | undefined): NewHole[] {
  if (!corners) return [];
  const { inset_mm: inset, drill_mm: drill, head_mm: head } = corners;
  const { minX, minY, maxX, maxY } = board.box;
  const holes = { "bottom left": [minX + inset, minY + inset], "bottom right": [maxX - inset, minY + inset], "top right": [maxX - inset, maxY - inset], "top left": [minX + inset, maxY - inset] } as Record<string, Pair>;
  if (maxX - minX <= 2 * inset || maxY - minY <= 2 * inset) throw new BoardInputError(`corner_holes: an inset of ${inset} mm does not fit a board of ${mm(maxX - minX)} x ${mm(maxY - minY)} mm.`);
  return Object.entries(holes).map(([corner, [x, y]]) => {
    const gap = edgeGap(board, [{ x, y }], drill / 2);
    if (gap < 0) throw new BoardInputError(`corner_holes: the ${corner} hole at [${mm(x)}, ${mm(y)}] would cut ${mm(-gap)} mm into the board edge. Use a larger inset_mm, or give the positions in holes.`);
    return { x_mm: x, y_mm: y, drill_mm: drill, head_mm: head };
  });
}

/** From the wall of a hole, or of a slot along its centre line, to the nearest board edge or cutout; negative when it reaches past it. */
function edgeGap(board: BoardModel, centreLine: readonly PcbPointMm[], radiusMm: number): number {
  const distance = centreLine.length > 1 ? regionBoundaryDistancePolyline(board.region, centreLine) : regionBoundaryDistancePoint(board.region, centreLine[0]!);
  return (centreLine.every((point) => regionContainsPoint(board.region, point)) ? distance : -distance) - radiusMm;
}

const PAD_CHECKED = ["type", "shape", "width_mm", "height_mm", "drill_mm", "layer", "roundrect_ratio", "mask_expansion_mm"];
type PadShape = Pick<PcbFreePad, "padType" | "shape" | "widthMm" | "heightMm" | "drillMm" | "layer" | "roundrectRatio" | "solderMaskExpansionMm">;

/** `roundrectRatio` as given in the call: the designer stores one for any shape and then ignores it. */
function checkPad(board: BoardModel, label: string, pad: PadShape): void {
  const { padType: type, shape, widthMm: width, heightMm: height, drillMm: drill, solderMaskExpansionMm: mask } = pad;
  if (shape === "circle" && height !== width) throw new BoardInputError(`${label}: a circle has one diameter. Leave height_mm out, or use shape "oval".`);
  if (pad.roundrectRatio !== undefined && shape !== "roundrect") throw new BoardInputError(`${label}: roundrect_ratio needs shape "roundrect"; it is "${shape}".`);
  if (mask !== null && Math.min(width, height) + 2 * mask <= 0) throw new BoardInputError(`${label}: mask_expansion_mm ${mask} closes the solder mask over a pad of ${width} x ${height} mm, so nothing could touch it.`);
  if (type === "smd" || type === "conn") {
    if (drill !== null) throw new BoardInputError(`${label}: a ${type} pad has no drill. Use type std for a plated hole, or holes for one without copper.`);
    const outer = [board.layers[0]!, board.layers.at(-1)!];
    if (!outer.includes(pad.layer)) throw new BoardInputError(`${label}: ${pad.layer} is inside the board, where nothing can reach a ${type} pad. Use ${outer.join(" or ")}, or type std.`);
    return;
  }
  if (drill === null) throw new BoardInputError(`${label}: a std pad is a plated hole and needs drill_mm.`);
  if (drill >= Math.min(width, height)) throw new BoardInputError(`${label}: drill ${drill} mm leaves no copper on a pad of ${width} x ${height} mm.`);
}

const DRAWING_LAYERS = ["F.SilkS", "B.SilkS", "F.Fab", "B.Fab", "F.CrtYd", "B.CrtYd"] as const satisfies PcbOverlayLayer[];
const isBottom = (layer: PcbOverlayLayer) => layer.startsWith("B.");

function drawingLayer(name: string): PcbOverlayLayer {
  const wanted = name.trim().toLowerCase();
  const alias = wanted === "top" ? "F.SilkS" : wanted === "bottom" ? "B.SilkS" : DRAWING_LAYERS.find((layer) => layer.toLowerCase() === wanted || layer.toLowerCase().replace("silks", "silkscreen") === wanted);
  if (alias) return alias;
  if (wanted === "edge.cuts") throw new BoardInputError("Edge.Cuts is the board outline. A drawing there would not change it, so it is not possible here.");
  throw new BoardInputError(`Texts and drawings cannot go on ${name}. The layers are ${DRAWING_LAYERS.join(", ")}.`);
}

function checkText(label: string, text: string, layer: PcbOverlayLayer): void {
  if (!text.trim()) throw new BoardInputError(`${label} is empty.`);
  if (/[\r\n]/.test(text)) throw new BoardInputError(`${label}: a text is one line. Send one text per line.`);
  const unknown = layer.endsWith(".SilkS") ? [...new Set(text)].filter((ch) => !hasGlyph(ch)) : [];
  if (unknown.length) throw new BoardInputError(`${label}: the silkscreen font has no ${unknown.map((ch) => `"${ch}"`).join(", ")}; it would print as an empty box. Use A-Z, a-z, digits and plain punctuation.`);
}

function checkFill(label: string, kind: PcbOverlayShape["kind"], pointsMm: readonly PcbPointMm[]): void {
  if (kind === "line" || kind === "polyline") throw new BoardInputError(`${label}: a ${kind} encloses nothing to fill. Use a polygon.`);
  if (kind === "polygon" && zoneRingValidity(pointsMm) !== "ok") throw new BoardInputError(`${label}: a polygon whose outline crosses itself or encloses no area cannot be filled.`);
}

/** Stored form: a rectangle is two corners, a circle its centre and a point on it. */
function drawingPoints(label: string, kind: PcbOverlayShape["kind"], points: Pair[] | null, radius: number | undefined, stored: PcbPointMm[] | null): PcbPointMm[] {
  const given = points?.map((point) => {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) throw new BoardInputError(`${label}: ${JSON.stringify(point)} is not a point. Write [x_mm, y_mm].`);
    return { x: point[0], y: point[1] };
  });
  if (kind === "circle") {
    const center = given?.[0] ?? stored?.[0];
    const size = radius ?? (stored ? Math.hypot(stored[1]!.x - stored[0]!.x, stored[1]!.y - stored[0]!.y) : 0);
    if (!center || (given && given.length !== 1) || !size) throw new BoardInputError(`${label}: a circle needs one point, its centre, and radius_mm.`);
    return [center, { x: center.x + size, y: center.y }];
  }
  if (radius !== undefined) throw new BoardInputError(`${label}: only a circle has radius_mm.`);
  const need = kind === "polygon" ? "three or more points" : kind === "polyline" ? "two or more points" : kind === "rect" ? "two opposite corners" : "two points";
  if (!given || given.length < (kind === "polygon" ? 3 : 2) || ((kind === "line" || kind === "rect") && given.length !== 2)) throw new BoardInputError(`${label}: a ${kind} needs ${need}.`);
  const box = boxOf(given);
  const [flatX, flatY] = [box.maxX === box.minX, box.maxY === box.minY];
  if (flatX && flatY) throw new BoardInputError(`${label}: all its points are the same.`);
  if (kind === "rect" && (flatX || flatY)) throw new BoardInputError(`${label}: a rect needs two corners that differ in x and in y. Use a line.`);
  return given;
}

/** The strokes of a text, their width, and the area they cover. */
export function textInk(text: PcbOverlayText): { strokes: PcbPointMm[][]; widthMm: number; box: Box } {
  const strokes = buildSilkArtwork({ placements: [], overlayShapes: [], overlayTexts: [{ ...text, layer: "F.SilkS" }] }).strokes;
  const reach = (strokes[0]?.widthMm ?? 0) / 2;
  const { minX, minY, maxX, maxY } = boxOf(strokes.flatMap((stroke) => stroke.pointsMm));
  return { strokes: strokes.map((stroke) => stroke.pointsMm), widthMm: reach * 2, box: { minX: minX - reach, minY: minY - reach, maxX: maxX + reach, maxY: maxY + reach } };
}

const quoted = (text: string) => `"${text.length > 30 ? `${text.slice(0, 30)}…` : text}"`;

/** Nets that a pad's copper joins although they are different ones; checked here because the design rule check can be left out. */
function shortedNets(board: BoardModel, pad: PcbFreePad, copper: readonly CopperItem[]): string[] {
  const own = copper.find((item) => item.key === freePadItemKey(pad.id));
  const nets = own ? copper.filter((item) => item !== own && item.netId && copperTouch(own, item)).map((item) => item.netId!) : [];
  return [...new Set([...(pad.netId ? [pad.netId] : []), ...nets])].map((netId) => board.netName(netId) ?? netId);
}

/** What the call added or changed, measured on the board as it is now. */
function describeFeatures(before: BoardModel, after: BoardModel, changed: ReadonlySet<string>, dryRun: boolean, heads: readonly Head[]): { data: Fields; problems: string[] } {
  const problems: string[] = [];
  const data: Fields = {};
  const { fabricator } = after.pcb.board;
  const fab = fabricator === "custom" ? null : FAB_PRESETS[fabricator];
  const known = new Set([before.pcb.freeHoles, before.pcb.freePads, before.pcb.overlayTexts, before.pcb.overlayShapes].flatMap((items: ReadonlyArray<{ id: string }>) => items.map((item) => item.id)));
  const report = <T extends { id: string }>(name: string, items: readonly T[], rowOf: (item: T) => Fields) => {
    const rows = items.filter((item) => changed.has(item.id) || !known.has(item.id)).map((item) => ({ ...rowOf(item), ...(dryRun && !known.has(item.id) ? { id: undefined } : {}) }));
    if (rows.length) data[name] = listed(rows, MAX_ROWS);
    return rows.length;
  };

  report("holes", after.pcb.freeHoles, (hole) => {
    const slot = freeHoleDrill(hole)?.slot;
    const gap = edgeGap(after, slot ? [slot.a, slot.b] : [hole.centerMm], hole.drillMm / 2);
    if (gap < 0) problems.push(`The ${hole.drillMm} mm hole at [${mm(hole.centerMm.x)}, ${mm(hole.centerMm.y)}] is not inside the board: it reaches ${mm(-gap)} mm past the edge.`);
    const head = heads.find((item) => Math.hypot(item.at.x - hole.centerMm.x, item.at.y - hole.centerMm.y) < 0.001);
    if (!head) return { ...holeRow(hole), to_board_edge_mm: mm(gap) };
    const parts = after.pcb.placements.filter((item) => { const ring = after.courtyard(item); return ring && ringsOverlapPositiveArea(ring, circleAround(head.at, head.diameterMm / 2)); })
      .map((item) => item.reference).sort(byReference);
    if (parts.length) problems.push(`${parts.join(", ")} ${parts.length > 1 ? "stand" : "stands"} in the room of the screw head at ${at(head.at)}. Move ${parts.length > 1 ? "them" : "it"} or the hole.`);
    return { ...holeRow(hole), to_board_edge_mm: mm(gap), head_mm: mm(head.diameterMm), ...(parts.length ? { parts_under_the_head: parts } : {}) };
  });
  let copper: CopperItem[] | null = null;
  report("pads", after.pcb.freePads, (pad) => {
    const { pcb } = after;
    copper ??= toCopperItems(boardCopperRecords({ layerCount: pcb.board.layerCount, placements: pcb.placements, padNetIds: new Map(Object.entries(pcb.padNets ?? {})), freePads: pcb.freePads, traces: pcb.traces, vias: pcb.vias }));
    const nets = shortedNets(after, pad, copper);
    if (nets.length > 1) problems.unshift(`Short circuit: the pad at [${mm(pad.centerMm.x)}, ${mm(pad.centerMm.y)}] joins ${nets.join(" and ")}. Move it or undo this edit.`);
    if (!regionContainsPoint(after.region, pad.centerMm)) problems.push(`The pad at [${mm(pad.centerMm.x)}, ${mm(pad.centerMm.y)}] is not on the board.`);
    return { ...freePadRow(after, pad), ...(pad.padType === "std" ? { layer: "all" } : {}) };
  });
  const texts = report("texts", after.pcb.overlayTexts, (text) => {
    const { strokes, widthMm: line, box } = textInk(text);
    const printed = text.layer.endsWith(".SilkS");
    const limits = [...(fab && below(text.fontSizeMm, fab.minSilkTextHeightMm) ? [`its height ${mm(text.fontSizeMm)} mm is below the ${fab.minSilkTextHeightMm} mm`] : []),
      ...(fab && below(line, fab.minSilkLineWidthMm) ? [`its line width ${mm(line)} mm is below the ${fab.minSilkLineWidthMm} mm`] : [])];
    if (printed && limits.length) problems.push(`Text ${quoted(text.text)}: ${limits.join(" and ")} that ${fab!.name} can print.`);
    if (printed && strokes.some((stroke) => !polylineInsideRegion(after.region, stroke))) problems.push(`Text ${quoted(text.text)} runs over the board edge.`);
    return { ...textRow(text), line_width_mm: mm(line), covers_mm: [mm(box.minX), mm(box.minY), mm(box.maxX), mm(box.maxY)], ...(printed ? {} : { printed: false }) };
  });
  const drawings = report("drawings", after.pcb.overlayShapes, (shape) => {
    const printed = shape.layer.endsWith(".SilkS");
    if (printed && fab && below(shape.strokeWidthMm, fab.minSilkLineWidthMm)) problems.push(`A ${shape.kind} of ${mm(shape.strokeWidthMm)} mm line width is below the ${fab.minSilkLineWidthMm} mm that ${fab.name} can print.`);
    const outline = overlayShapePolyline(shape);
    if (printed && outline && !polylineInsideRegion(after.region, outline)) problems.push(`The ${shape.kind} at ${at(shape.pointsMm[0]!)} runs over the board edge.`);
    return { ...drawingRow(shape), ...(shape.pointsMm.length > MAX_POINTS ? { points_mm: `${shape.pointsMm.length} points` } : {}), ...(printed ? {} : { printed: false }) };
  });
  const isNew = (id: string | null) => id !== null && (changed.has(id) || !known.has(id));
  const over = printOverHoles(after.pcb).filter((item) => isNew(item.featureId) || (isNew(item.holeId) && item.hole.startsWith("hole")));
  const headRooms = heads.map((head, index) => ({ id: `head ${index}`, centerMm: head.at, drillMm: head.diameterMm, lockedAt: null }) as PcbFreeHole);
  const under = printOverHoles({ ...after.pcb, vias: [], freeHoles: headRooms }).filter((item) => !over.some((other) => other.print === item.print && Math.hypot(other.atMm.x - item.atMm.x, other.atMm.y - item.atMm.y) < 0.001));
  problems.push(...over.map(overHoleProblem), ...under.map(({ print, atMm }) => `The ${print} is printed under the screw head at ${at(atMm)}.`));
  if (texts || drawings) data.silkscreen_limits = fab ? { min_text_height_mm: fab.minSilkTextHeightMm, min_line_width_mm: fab.minSilkLineWidthMm, from: fab.name } : "No limit set: this board has no fabricator preset.";
  return { data, problems };
}
