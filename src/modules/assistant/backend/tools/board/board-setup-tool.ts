import type { AiJsonSchemaObject } from "agentkit/contracts";
import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, DesignerPcbSetBoardSettingsCommand, PcbBoardContour, PcbBoardCutout, PcbBoardOutline, PcbBoardSettings, PcbDesignRules,
  PcbFabricatorId, PcbLayerCount, PcbPointMm } from "../../../../../sdks/designer";
import { copperWeightOn, FAB_PRESETS } from "../../../../../shared/drc/fab-presets";
import { discInsideRegion, polygonInsideRegion, stadiumInsideRegion } from "../../../../../shared/pcb-geometry/board-region";
import { flattenOutline } from "../../../../../shared/pcb-geometry/outline-geometry";
import { freeHoleDrill } from "../../../../../shared/rendering/pcb/pcb-drills";
import { boardTool, readBoard, runBoardEdit, type BoardToolDeps } from "./board-edit";
import { BoardInputError, BoardModel, boxOf, listed, mm, xy } from "./board-model";
import { belowFabMinimum, changedValues, contradictions, fabMinimums, MINIMUM_FIELDS, newFindings, presetOf, ruleValues, weakenedChecks, withRules, type Change } from "./rule-checks";

type Fields = Record<string, unknown>;
type Keep = "center" | "bottom_left" | "bottom_right" | "top_left" | "top_right";
interface CutoutInput { x_mm?: number; y_mm?: number; width_mm?: number; height_mm?: number; corner_radius_mm?: number; diameter_mm?: number; points_mm?: number[][] }

const LENGTH: AiJsonSchemaObject = { type: "number", exclusiveMinimum: 0 };
const RADIUS: AiJsonSchemaObject = { type: "number", minimum: 0 };
const POINTS: AiJsonSchemaObject = { type: "array", minItems: 3, maxItems: 500, items: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } } };
/**
 * PCBWay's page of capabilities names boards up to 6.4 mm thick (read through a web search on 2026-12-24, the page
 * itself was not opened). Beyond this a value is a slip of units; what a fabricator makes is not judged here.
 */
const MAX_THICKNESS_MM = 10;
const EXPORT_LAYER_LIMIT = 4;
const MAX_LISTED = 30;
const MAX_CHANGES = 60;
const MAX_CONFLICTS = 6;

export function boardSetupTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_set_board", effect: "write",
    description: "Set up the PCB itself: board size and outline (rectangle, rounded corners, circle, polygon), cutouts, thickness, number of copper layers, copper weight, fabricator (JLCPCB, PCBWay), " +
      "solder mask and paste expansion, and the track widths offered in the editor. One undo step; what you leave out stays as it is. " +
      "Example: {\"width_mm\": 60, \"height_mm\": 40, \"corner_radius_mm\": 2, \"layer_count\": 4, \"fabricator\": \"jlcpcb_4l\"}. " +
      "The result lists every value before and after, and the components, copper and holes that are now outside the board; it does not move them (use pcb_place). " +
      "A layer goes away only when nothing is on it: otherwise the call is refused and says what is there. " +
      "The fabricator decides which limits DRC warns about; your own design rules change only with apply_fab_minimums. " +
      "Use pcb_set_rules for net classes, clearances and other design rules.",
    properties: {
      width_mm: LENGTH, height_mm: LENGTH,
      keep: { type: "string", enum: ["center", "bottom_left", "bottom_right", "top_left", "top_right"], description: "The point that stays in place when the size changes. Default center." },
      center: { ...pointSchema(), description: "Put the centre of the board here instead." },
      shape: { type: "string", enum: ["rectangle", "circle"], description: "Needed only to change the kind of outline. A circle with two different sizes is an oval." },
      corner_radius_mm: { ...RADIUS, description: "Rounds the corners of a rectangle; 0 makes them square." },
      polygon_mm: { ...POINTS, description: "The outline as corners [x, y] in order, without a size. Curves come from a DXF file, imported in the editor." },
      add_cutouts: { type: "array", description: "Openings through the board. Give the centre x_mm, y_mm with diameter_mm, or with width_mm and height_mm (a slot: corner_radius_mm half the width); or points_mm.",
        items: { type: "object", additionalProperties: false, properties: { x_mm: { type: "number" }, y_mm: { type: "number" }, diameter_mm: LENGTH, width_mm: LENGTH, height_mm: LENGTH, corner_radius_mm: RADIUS, points_mm: POINTS } } },
      remove_cutouts: { type: "array", items: { type: "string" }, description: "Ids from designer_get_pcb_state, or \"all\"." },
      thickness_mm: LENGTH,
      layer_count: { type: "integer", minimum: 2, maximum: 32, description: "Copper layers, even. The editor draws and exports up to four." },
      copper_weight_oz: { ...LENGTH, description: "Outer copper. With inner_copper_weight_oz it sets what current a track carries, and which limits of the fabricator hold." },
      inner_copper_weight_oz: { ...LENGTH, description: "Without it, DRC takes what the fabricator builds by default (0.5 oz for jlcpcb_4l), or 1 oz where that is not known." },
      fabricator: { type: "string", enum: [...Object.keys(FAB_PRESETS), "custom"], description: "custom checks no fab limits." },
      apply_fab_minimums: { type: "boolean", description: "Also raise the board minimums (track, via, drill, ring, hole spacing, clearance floor) that are below what the fabricator can make. Stricter ones stay; lower them with pcb_set_rules." },
      mask_expansion_mm: { type: "number", description: "Solder mask opening beyond the pad, each side." },
      paste_expansion_mm: { type: "number", description: "Paste opening beyond the pad, each side. Negative is smaller." },
      trace_presets_mm: { type: "array", minItems: 1, maxItems: 20, items: LENGTH, description: "Replaces the list of widths the route tool offers. Net class widths: pcb_set_rules." },
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const { commands, notes } = planBoard(board, args);
      return runBoardEdit(deps, context, designer, input, { toolName: "pcb_set_board", before: board, commands, notes, describe: (after) => boardReport(board, after) });
    },
  });
}

function pointSchema(): AiJsonSchemaObject {
  return { type: "object", required: ["x_mm", "y_mm"], additionalProperties: false, properties: { x_mm: { type: "number" }, y_mm: { type: "number" } } };
}

function planBoard(model: BoardModel, args: Fields): { commands: DesignerBatchableCommand[]; notes: string[] } {
  const { board } = model.pcb;
  const notes: string[] = [];
  const commands: DesignerBatchableCommand[] = [];
  const differs = (key: keyof PcbBoardSettings, value: unknown) => value !== undefined && JSON.stringify(value) !== JSON.stringify(board[key]);

  const wanted = { layerCount: args.layer_count as PcbLayerCount | undefined, fabricator: args.fabricator as PcbFabricatorId | undefined, solderMaskExpansionMm: args.mask_expansion_mm as number | undefined,
    solderPasteExpansionMm: args.paste_expansion_mm as number | undefined, tracePresets: args.trace_presets_mm as number[] | undefined };
  const settings = Object.fromEntries(Object.entries(wanted).filter(([key, value]) => differs(key as keyof typeof wanted, value))) as Omit<DesignerPcbSetBoardSettingsCommand, "type">;
  if (Object.keys(settings).length) commands.push({ type: "pcb_set_board_settings", ...settings });

  const next = { ...board, ...settings } as PcbBoardSettings;
  let rules: PcbDesignRules = board.designRules;
  const weights = { ...(args.copper_weight_oz === undefined ? {} : { copperWeightOz: args.copper_weight_oz as number }),
    ...(args.inner_copper_weight_oz === undefined ? {} : { innerCopperWeightOz: args.inner_copper_weight_oz as number }) };
  if (Object.keys(weights).length) rules = { ...rules, electrical: { ...rules.electrical, ...weights } };
  const weighed = { ...next, designRules: rules };
  const preset = presetOf(weighed);
  if (args.apply_fab_minimums) {
    if (!preset) throw new BoardInputError("apply_fab_minimums needs a fabricator; \"custom\" states no limits.");
    const own = ruleValues(rules);
    rules = withRules(rules, MINIMUM_FIELDS, Object.fromEntries(Object.entries(fabMinimums(preset)).map(([name, limit]) => [name, Math.max(limit, (own[`minimums.${name}`] as number | null) ?? limit)])));
  }
  const thickness = args.thickness_mm as number | undefined;
  if (thickness !== undefined && thickness > MAX_THICKNESS_MM) throw new BoardInputError(`thickness_mm ${thickness} is no board thickness: most boards have 1.6 mm, and OpenPCB takes up to ${MAX_THICKNESS_MM} mm.`);
  const newRules = differs("designRules", rules);
  if (newRules || differs("boardThicknessMm", thickness)) commands.push({ type: "pcb_set_design_rules", ...(newRules ? { designRules: rules } : {}), ...(thickness === undefined ? {} : { boardThicknessMm: thickness }) });

  const outline = plannedOutline(model, args);
  const cutouts = plannedCutouts(board.cutouts ?? [], args);
  if (differs("outline", outline) || (cutouts && JSON.stringify(cutouts) !== JSON.stringify(board.cutouts ?? []))) commands.push({ type: "pcb_set_board_outline", outline: outline ?? board.outline, ...(cutouts ? { cutouts } : {}) });

  if (next.layerCount > EXPORT_LAYER_LIMIT && settings.layerCount) notes.push(`OpenPCB writes manufacturing files for at most ${EXPORT_LAYER_LIMIT} copper layers and draws only In1.Cu and In2.Cu inside. With ${next.layerCount} layers this board cannot be exported.`);
  const other = next.fabricator === "jlcpcb_2l" && next.layerCount === 4 ? "jlcpcb_4l" : next.fabricator === "jlcpcb_4l" && next.layerCount === 2 ? "jlcpcb_2l" : null;
  if (other && (settings.layerCount || settings.fabricator)) notes.push(`The board has ${next.layerCount} copper layers, but the fabricator limits are those of ${preset!.name}. Set fabricator: "${other}".`);
  if (next.fabricator !== "custom" && (Object.keys(weights).length || settings.fabricator || args.apply_fab_minimums)) {
    const { name, twoOz } = FAB_PRESETS[next.fabricator];
    const knownOz = twoOz ? 2 : 1;
    if ((next.layerCount > 2 ? ["F.Cu", "In1.Cu"] as const : ["F.Cu"] as const).some((layer) => copperWeightOn(layer, weighed).oz > knownOz)) {
      notes.push(`OpenPCB knows the limits of ${name} up to ${knownOz} oz copper. Heavier copper needs wider tracks and gaps, so ask the fabricator.`);
    }
  }
  const conflicts = newRules ? newFindings(contradictions(model), contradictions(new BoardModel({ ...model.pcb, board: { ...next, designRules: rules } }, model.courtyards))) : [];
  notes.push(...conflicts.slice(0, MAX_CONFLICTS).map((line) => `${line} Change it with pcb_set_rules.`), ...(conflicts.length > MAX_CONFLICTS ? [`${conflicts.length - MAX_CONFLICTS} more rules contradict each other like this.`] : []));
  for (const [name, expansion] of [["mask_expansion_mm", settings.solderMaskExpansionMm], ["paste_expansion_mm", settings.solderPasteExpansionMm]] as const) {
    // A pad with a hole gets no paste in any case.
    const closed = expansion === undefined ? 0 : model.pads.filter(({ record }) => (name === "mask_expansion_mm" || !record.drillMm) && Math.min(record.widthMm, record.heightMm) + 2 * expansion <= 0).length;
    if (closed) notes.push(`${name} ${expansion} leaves no opening at all on ${closed} pad(s), unless the pad has a value of its own.`);
  }
  return { commands, notes };
}

function plannedOutline(model: BoardModel, args: Fields): PcbBoardOutline | undefined {
  const { outline } = model.pcb.board;
  const { width_mm: width, height_mm: height, corner_radius_mm: radius, shape, polygon_mm: polygon, keep, center } = args as {
    width_mm?: number; height_mm?: number; corner_radius_mm?: number; shape?: "rectangle" | "circle"; polygon_mm?: number[][]; keep?: Keep; center?: { x_mm: number; y_mm: number } };
  const sized = [width, height, radius, shape, center].some((value) => value !== undefined);
  if (polygon) {
    if (sized || keep) throw new BoardInputError("polygon_mm is the whole outline. Leave out the size, shape, corner radius, keep and center.");
    return contour(polygon, "polygon_mm");
  }
  if (!sized) {
    if (keep) throw new BoardInputError("keep needs a new width_mm or height_mm.");
    return undefined;
  }
  if (keep && center) throw new BoardInputError("Give keep or center, not both.");
  const isFree = outline.kind === "polygon" || outline.kind === "contour";
  if (isFree && !shape) throw new BoardInputError(`This board has a free outline (${mm(model.box.maxX - model.box.minX)} × ${mm(model.box.maxY - model.box.minY)} mm), which a size cannot stretch. Give its corners in polygon_mm, or replace it with shape: "rectangle" or "circle".`);
  const kind = shape ?? (outline.kind === "circle" ? "circle" : "rectangle");
  if (shape === "circle" && outline.kind !== "circle" && width === undefined && height === undefined && outline.widthMm !== outline.heightMm) {
    throw new BoardInputError(`A circle needs its diameter in width_mm: the board is ${mm(outline.widthMm)} × ${mm(outline.heightMm)} mm now. Two different sizes make an oval.`);
  }
  const round = kind === "circle" && (shape !== undefined || outline.widthMm === outline.heightMm);
  const w = width ?? (round ? height : undefined) ?? outline.widthMm;
  const h = height ?? (round ? width : undefined) ?? outline.heightMm;
  const { minX, minY, maxX, maxY } = model.box;
  const centerMm: PcbPointMm = center ? { x: center.x_mm, y: center.y_mm } : !keep || keep === "center" ? outline.centerMm
    : { x: keep.endsWith("left") ? minX + w / 2 : maxX - w / 2, y: keep.startsWith("bottom") ? minY + h / 2 : maxY - h / 2 };
  const size = { widthMm: w, heightMm: h, centerMm };
  if (kind === "circle") {
    if (radius !== undefined) throw new BoardInputError("corner_radius_mm belongs to a rectangle.");
    return { kind: "circle", ...size };
  }
  const corner = radius ?? (outline.kind === "roundrect" ? Math.min(outline.cornerRadiusMm, w / 2, h / 2) : 0);
  checkRadius(corner, w, h, "The board");
  return corner > 0 ? { kind: "roundrect", ...size, cornerRadiusMm: corner } : { kind: "rect", ...size };
}

function checkRadius(radius: number, width: number, height: number, what: string): void {
  const most = Math.min(width, height) / 2;
  if (radius > most) throw new BoardInputError(`${what} is ${mm(width)} × ${mm(height)} mm, so its corner radius can be ${mm(most)} mm at the most, not ${radius} mm.`);
}

/** Straight edges through the corners; the board refuses a shape that crosses itself. */
function contour(points: number[][], label: string): PcbBoardContour {
  if (!points.every((point) => point.length === 2 && point.every(Number.isFinite))) throw new BoardInputError(`${label}: write each corner as [x_mm, y_mm].`);
  const corners = points.map(([x, y]) => ({ x: x!, y: y! }));
  const box = boxOf(corners);
  return { kind: "contour", widthMm: box.maxX - box.minX, heightMm: box.maxY - box.minY, centerMm: { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 },
    start: corners[0]!, segments: [...corners.slice(1), corners[0]!].map((to) => ({ type: "line", to })) };
}

function plannedCutouts(current: readonly PcbBoardCutout[], args: Fields): PcbBoardCutout[] | undefined {
  const { add_cutouts: add = [], remove_cutouts: remove = [] } = args as { add_cutouts?: CutoutInput[]; remove_cutouts?: string[] };
  if (!add.length && !remove.length) return undefined;
  const unknown = remove.find((id) => id !== "all" && !current.some((cutout) => cutout.id === id));
  if (unknown) throw new BoardInputError(`No cutout ${unknown}.${current.length ? ` This board has: ${current.map((cutout) => cutout.id).join(", ")}.` : " This board has no cutouts."}`);
  return [...current.filter((cutout) => !remove.includes("all") && !remove.includes(cutout.id)), ...add.map((item, index) => ({ id: crypto.randomUUID(), shape: cutoutShape(item, `add_cutouts[${index}]`) }))];
}

function cutoutShape(item: CutoutInput, label: string): PcbBoardCutout["shape"] {
  const { x_mm: x, y_mm: y, width_mm: width, height_mm: height, diameter_mm: diameter, corner_radius_mm: radius = 0, points_mm: points } = item;
  if (points) {
    if (Object.keys(item).length > 1) throw new BoardInputError(`${label}: points_mm is the whole shape; leave out the other values.`);
    return contour(points, `${label}.points_mm`);
  }
  const isRound = diameter !== undefined;
  if (x === undefined || y === undefined || (isRound ? width !== undefined || height !== undefined || radius > 0 : width === undefined || height === undefined)) {
    throw new BoardInputError(`${label}: give x_mm and y_mm with either diameter_mm, or width_mm and height_mm; or only points_mm.`);
  }
  if (isRound) return { kind: "circle", widthMm: diameter, heightMm: diameter, centerMm: { x, y } };
  checkRadius(radius, width!, height!, label);
  return { kind: "roundrect", widthMm: width!, heightMm: height!, centerMm: { x, y }, cornerRadiusMm: radius };
}

const shapeName = (shape: PcbBoardOutline) => shape.kind === "contour" || shape.kind === "polygon" ? "free" : shape.kind !== "circle" ? "rectangle" : shape.widthMm === shape.heightMm ? "circle" : "oval";

export function cutoutRow({ id, shape }: PcbBoardCutout): Fields {
  return { id, shape: shapeName(shape), center_mm: xy(shape.centerMm), size_mm: [mm(shape.widthMm), mm(shape.heightMm)],
    ...(shape.kind === "roundrect" && shape.cornerRadiusMm ? { corner_radius_mm: mm(shape.cornerRadiusMm) } : {}) };
}

function boardValues(model: BoardModel): Fields {
  const { board } = model.pcb;
  const { outline, designRules } = board;
  return {
    outline: shapeName(outline),
    occupies_mm: [model.box.minX, model.box.minY, model.box.maxX, model.box.maxY].map(mm), width_mm: mm(outline.widthMm), height_mm: mm(outline.heightMm),
    corner_radius_mm: outline.kind === "roundrect" ? mm(outline.cornerRadiusMm) : 0, thickness_mm: board.boardThicknessMm, copper_layers: board.layerCount,
    copper_weight_oz: designRules.electrical?.copperWeightOz, inner_copper_weight_oz: designRules.electrical?.innerCopperWeightOz, fabricator: board.fabricator,
    mask_expansion_mm: board.solderMaskExpansionMm, paste_expansion_mm: board.solderPasteExpansionMm, trace_presets_mm: board.tracePresets, ...ruleValues(designRules),
  };
}

export function boardChanges(before: BoardModel, after: BoardModel): Change[] {
  const [was, is] = [before.pcb.board, after.pcb.board];
  const [oldCutouts, cutouts] = [was.cutouts ?? [], is.cutouts ?? []];
  const without = (list: readonly PcbBoardCutout[], other: readonly PcbBoardCutout[]) => list.filter(({ id }) => !other.some((item) => item.id === id));
  return [
    ...changedValues(boardValues(before), boardValues(after)),
    ...(shapeName(is.outline) === "free" && JSON.stringify(was.outline) !== JSON.stringify(is.outline) ? [{ what: "outline_points_mm", before: firstOf(flattenOutline(was.outline).map(xy)), after: firstOf(flattenOutline(is.outline).map(xy)) }] : []),
    ...[...without(cutouts, oldCutouts).map((item) => ({ what: "cutout", before: null, after: cutoutRow(item) })),
      ...without(oldCutouts, cutouts).map((item) => ({ what: "cutout", before: cutoutRow(item), after: null }))],
  ];
}

function boardReport(before: BoardModel, after: BoardModel): Fields {
  const [was, is] = [before.pcb.board, after.pcb.board];
  const moved = JSON.stringify([was.outline, was.cutouts]) !== JSON.stringify([is.outline, is.cutouts]);
  const below = was.fabricator === is.fabricator ? [] : belowFabMinimum(is).map(({ line }) => line);
  const weakened = weakenedChecks(was, is);
  return {
    changes: listed(boardChanges(before, after), MAX_CHANGES),
    ...(moved ? { outside_board: Object.fromEntries(Object.entries(outside(after)).map(([kind, names]) => [kind, firstOf(names)])),
      outside_board_before: Object.fromEntries(Object.entries(outside(before)).map(([kind, names]) => [kind, names.length])) } : {}),
    ...(below.length ? { below_fab_minimum: below } : {}), ...(weakened.length ? { weakened_checks: weakened } : {}),
  };
}

function firstOf<T>(items: readonly T[]): Array<T | string> {
  return items.length > MAX_LISTED ? [...items.slice(0, MAX_LISTED), `… ${items.length - MAX_LISTED} more`] : [...items];
}

/** What does not lie completely on the board; components by their courtyard (their origin when the footprint is empty), copper by its edge. */
function outside(model: BoardModel): Record<string, string[]> {
  const { pcb, region } = model;
  const found = {
    components: pcb.placements.filter((item) => !model.isInside(item)).map((item) => item.reference),
    tracks: pcb.traces.filter((item) => !stadiumInsideRegion(region, item.pointsNm.map(({ x, y }) => ({ x: x / 1e6, y: y / 1e6 })), item.widthMm / 2)).map((item) => item.id),
    vias: pcb.vias.filter((item) => !discInsideRegion(region, item.centerMm, item.diameterMm / 2)).map((item) => item.id),
    holes: pcb.freeHoles.filter((item) => {
      const drill = freeHoleDrill(item);
      return drill !== null && !stadiumInsideRegion(region, drill.slot ? [drill.slot.a, drill.slot.b] : [drill.centerMm], drill.drillMm / 2);
    }).map((item) => item.id),
    free_pads: model.pads.filter((pad) => pad.ref === null && !polygonInsideRegion(region, pad.record.ring)).map((pad) => pad.number),
  };
  return Object.fromEntries(Object.entries(found).filter(([, names]) => names.length));
}
