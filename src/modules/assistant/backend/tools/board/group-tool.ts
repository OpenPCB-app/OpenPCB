import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, DesignerPcbProjection, PcbFreeHole, PcbFreePad, PcbKeepout, PcbPlacedPart, PcbPointMm } from "../../../../../sdks/designer";
import { boardTool, CIRCUIT_EDIT_PROPERTIES, readBoard, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { areaBox, BoardInputError, BoardModel, boxOf, listed, mm, xy, type Box } from "./board-model";
import { copperPieces, type CopperPiece } from "./copper-pieces";
import { AREA_SCHEMA } from "./copper-tool";
import { headRoomOf, textInk } from "./features-tool";
import { ROTATIONS, type Rotation } from "./place-search";
import { assertNearBoard, badlyPlaced, conflictsOf, leftBehind, strandedTracks } from "./place-tool";
import { planNames } from "./printed-names";

const ALSO = ["holes", "pads", "texts", "drawings", "zones", "keepouts"] as const;
type Also = (typeof ALSO)[number];
type Mirror = "left_right" | "top_bottom";
interface GroupArgs {
  refs?: string[]; area?: unknown; everything?: boolean; also?: Also[];
  dx_mm?: number; dy_mm?: number; turn_deg?: Rotation; mirror?: Mirror; about?: [number, number];
  other_tracks?: "keep" | "remove";
}

export function groupTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_move_group", effect: "write", checksPlaces: true, common: CIRCUIT_EDIT_PROPERTIES,
    description: "Shift, turn or mirror several components together, as one block: \"everything 5 mm to the left\", \"turn this block by 180 degrees\". " +
      "Tracks and vias that connect only pads of the group go along. Those that lead to other components stay behind and are listed (other_tracks: \"remove\" takes them away). " +
      "Holes (with the room of their screw heads), free pads, texts, drawings, zones and keepouts go along when `also` names them. The board outline never moves. " +
      "mirror swaps left and right (or top and bottom) of the arrangement: positions and angles change, but a component cannot be mirrored on its own side, so its pins keep their order and no track goes along. " +
      "Order: mirror, turn, shift. The end state is checked against the design rules; if it breaks one that is kept now, nothing is stored and the result names it. To place single components, use pcb_place.",
    properties: {
      refs: { type: "array", minItems: 1, items: { type: "string" }, description: "Components, e.g. [\"U1\", \"C*\"]." },
      area: { ...AREA_SCHEMA, description: "Without refs: every component that lies wholly in this rectangle. Also where `also` looks; without it, that is the box around the components." },
      everything: { type: "boolean", description: "All components, and with `also` all other items of those kinds." },
      also: { type: "array", items: { type: "string", enum: [...ALSO] }, description: "Other items that go along if they lie wholly in the area." },
      dx_mm: { type: "number", description: "Shift to the right; negative to the left." }, dy_mm: { type: "number", description: "Shift up; negative down." },
      turn_deg: { type: "number", enum: [90, 180, 270], description: "Counter-clockwise." },
      mirror: { type: "string", enum: ["left_right", "top_bottom"] },
      about: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "Point [x_mm, y_mm] to turn or mirror about. Default: the centre of the group." },
      other_tracks: { type: "string", enum: ["keep", "remove"], description: "Tracks from the group to other components. Default keep." },
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const plan = planGroup(board, args as GroupArgs);
      const problems: string[] = [];
      const result = await runBoardEdit(deps, context, designer, input, { toolName: "pcb_move_group", before: board, commands: plan.commands, notes: plan.notes, summary: plan.summary,
        refuseNewErrors: `Choose another distance or place${plan.stay.length && args.other_tracks !== "remove" ? ", or pass other_tracks: \"remove\" if a track that stays behind is in the way" : ""}.`,
        describe: (after) => {
          const conflicts = conflictsAmong(after, plan.parts);
          problems.push(...badlyPlaced(conflicts));
          return { ...plan.report, ...(plan.parts.length ? { placed: placedRows(plan.parts, conflicts) } : {}), ...leftBehind(after, plan.stranded) };
        } });
      return withProblems(result, problems);
    },
  });
}

/** Mirror, turn about `about`, then shift; in whole nanometres, so nothing drifts. */
class Motion {
  private readonly centre: PcbPointMm;
  private readonly by: PcbPointMm;
  constructor(readonly mirror: Mirror | undefined, readonly turn: Rotation, about: PcbPointMm, by: PcbPointMm) {
    this.centre = { x: nm(about.x), y: nm(about.y) };
    this.by = { x: nm(by.x), y: nm(by.y) };
  }

  nm = (point: PcbPointMm): PcbPointMm => {
    const x = (Math.round(point.x) - this.centre.x) * (this.mirror === "left_right" ? -1 : 1);
    const y = (Math.round(point.y) - this.centre.y) * (this.mirror === "top_bottom" ? -1 : 1);
    const [turnedX, turnedY] = this.turn === 90 ? [-y, x] : this.turn === 180 ? [-x, -y] : this.turn === 270 ? [y, -x] : [x, y];
    return { x: this.centre.x + turnedX + this.by.x, y: this.centre.y + turnedY + this.by.y };
  };
  mm = (point: PcbPointMm): PcbPointMm => {
    const { x, y } = this.nm({ x: point.x * 1e6, y: point.y * 1e6 });
    return { x: x / 1e6, y: y / 1e6 };
  };
  angle(degrees: number): number {
    const mirrored = this.mirror === "left_right" ? 180 - degrees : this.mirror === "top_bottom" ? -degrees : degrees;
    return (((mirrored + this.turn) % 360) + 360) % 360;
  }
  get turns(): boolean { return this.turn !== 0 || this.mirror !== undefined; }
}

const nm = (valueMm: number) => Math.round(valueMm * 1e6);

function planGroup(board: BoardModel, args: GroupArgs) {
  const { pcb } = board;
  const { refs, everything, also = [], other_tracks: otherTracks = "keep" } = args;
  const area = areaBox(args.area);
  if ([refs, everything].filter(Boolean).length + (area && !refs ? 1 : 0) !== 1) throw new BoardInputError("Say which components: refs, area or everything: true. Only refs and area go together.");
  const notes: string[] = [];
  const parts = everything ? [...pcb.placements] : refs ? [...new Set(refs.flatMap((ref) => board.placementsMatching(ref)))] : pcb.placements.filter((item) => within(boxOfPart(board, item), area!));
  if (area && !refs) {
    const cut = pcb.placements.filter((item) => !parts.includes(item) && touches(boxOfPart(board, item), area));
    if (cut.length) notes.push(`${listed(cut.map((item) => item.reference), 20).join(", ")} lie only partly in the area and stay.`);
  }
  const groupBox = parts.length ? boxOf(parts.flatMap((item) => corners(boxOfPart(board, item)))) : area;
  if (!groupBox) throw new BoardInputError("There is no component on this board.");
  // In whole tenths, so that a turned block stays on the grid it was on.
  const middle = { x: Math.round((groupBox.minX + groupBox.maxX) * 5) / 10, y: Math.round((groupBox.minY + groupBox.maxY) * 5) / 10 };
  const [aboutX, aboutY] = args.about ?? [middle.x, middle.y];
  const motion = new Motion(args.mirror, args.turn_deg ?? 0, { x: aboutX, y: aboutY }, { x: args.dx_mm ?? 0, y: args.dy_mm ?? 0 });
  if (!motion.turns && !args.dx_mm && !args.dy_mm) throw new BoardInputError("Say how to move the group: dx_mm, dy_mm, turn_deg or mirror.");

  const items = planItems(board, also, everything ? null : area ?? groupBox, motion, notes);
  if (!parts.length && !items.count) throw new BoardInputError("No component lies wholly in this area.");
  const ids = new Set(parts.map((item) => item.id));
  const moved = parts.map((item): PcbPlacedPart => ({ ...item, positionMm: motion.mm(item.positionMm), rotationDeg: motion.turns ? turned(item, motion) : item.rotationDeg }));
  for (const item of moved) assertNearBoard(board, item.reference, item.positionMm);

  const { along, stay } = splitCopper(board, ids, new Set(items.freePadIds), everything ? null : area, motion);
  const traces = along.flatMap((piece) => piece.traces).map((trace) => ({ traceId: trace.id, pointsNm: trace.pointsNm.map(motion.nm) }));
  const vias = along.flatMap((piece) => piece.vias).map((via) => ({ viaId: via.id, centerMm: motion.mm(via.centerMm) }));
  const removed = otherTracks === "remove" ? stay : [];
  const removedIds = new Set(removed.flatMap((piece) => [...piece.traces, ...piece.vias].map((item) => item.id)));

  const at = new Map(moved.map((item) => [item.id, item]));
  const tracesAt = new Map(traces.map((item) => [item.traceId, item.pointsNm]));
  const viasAt = new Map(vias.map((item) => [item.viaId, item.centerMm]));
  const future: DesignerPcbProjection = { ...pcb, ...items.future, placements: pcb.placements.map((item) => at.get(item.id) ?? item),
    traces: pcb.traces.filter((item) => !removedIds.has(item.id)).map((item) => ({ ...item, pointsNm: tracesAt.get(item.id) ?? item.pointsNm })),
    vias: pcb.vias.filter((item) => !removedIds.has(item.id)).map((item) => ({ ...item, centerMm: viasAt.get(item.id) ?? item.centerMm })) };
  // A shifted name reads as before; a turned one may stand on its head.
  const names = planNames(board, future, { ids: motion.turns ? ids : new Set() });

  // Copper that leads out of the group stays; only where it ended on a pad that is gone, something is left to do.
  const staying = new Set(otherTracks === "keep" ? stay.flatMap((piece) => piece.traces) : []);
  const stranded = staying.size ? strandedTracks(board, new BoardModel(future, board.courtyards), ids).filter((trace) => staying.has(trace)) : [];

  const turnedParts = moved.filter((item, index) => item.rotationDeg !== parts[index]!.rotationDeg);
  const commands: DesignerBatchableCommand[] = [
    ...removed.flatMap((piece): DesignerBatchableCommand[] => [...piece.traces.map((item) => ({ type: "pcb_delete_trace", traceId: item.id }) as const), ...piece.vias.map((item) => ({ type: "pcb_delete_via", viaId: item.id }) as const)]),
    ...turnedParts.map((item) => ({ type: "pcb_rotate_placement", placementId: item.id, rotationDeg: item.rotationDeg as Rotation }) as const),
    ...(moved.length ? [{ type: "pcb_move_placements" as const, updates: moved.map((item) => ({ placementId: item.id, positionMm: item.positionMm })) }] : []),
    ...items.commands,
    // Not judged here: the check of the end state also sees what was moved without a gate.
    ...(traces.length || vias.length ? [{ type: "pcb_move_copper" as const, traces, vias, legality: "off" as const }] : []),
    ...names.commands,
  ];
  if (args.mirror && stay.length) notes.push("Tracks and vias of these components were not mirrored: the pins keep their order, so they would no longer fit.");
  const counts = { components: parts.length, tracks: traces.length, vias: vias.length, ...items.counts };
  const removedCounts = { tracks: removed.flatMap((piece) => piece.traces).length, vias: removed.flatMap((piece) => piece.vias).length };
  return { commands, notes, parts: moved, stay, stranded,
    report: { moved: Object.fromEntries(Object.entries(counts).filter(([, count]) => count)), ...(motion.turns ? { about_mm: [mm(aboutX), mm(aboutY)] } : {}), ...names.report },
    summary: `Moved ${Object.entries(counts).filter(([, count]) => count).map(([name, count]) => counted(name, count!)).join(", ")}.` +
      (removed.length ? ` Removed ${removedCounts.tracks} track(s) and ${removedCounts.vias} via(s) that led to other components.` : stranded.length ? ` ${stranded.length} track(s) stay behind; see tracks_left_behind.` : "") +
      (items.staying.length && !refs ? ` Not named in also, so they stay: ${items.staying.join(", ")}.` : "") };
}

/** "1 hole", "4 holes". */
const counted = (plural: string, count: number): string => `${count} ${count === 1 ? plural.slice(0, -1) : plural}`;

function turned({ reference, rotationDeg }: PcbPlacedPart, motion: Motion): Rotation {
  const rotation = ROTATIONS.find((angle) => angle === motion.angle(rotationDeg));
  if (rotation === undefined) throw new BoardInputError(`${reference} stands at ${rotationDeg} degrees, and OpenPCB turns components only to 0, 90, 180 or 270. Leave it out, or shift the group without a turn or mirror.`);
  return rotation;
}

/** What goes along: copper that joins only pads of the group, and in an area also vias and tracks that join no pad at all. */
function splitCopper(board: BoardModel, partIds: ReadonlySet<string>, freePadIds: ReadonlySet<string>, area: Box | null | undefined, motion: Motion): { along: CopperPiece[]; stay: CopperPiece[] } {
  const along: CopperPiece[] = [];
  const stay: CopperPiece[] = [];
  const isEverything = partIds.size === board.pcb.placements.length && area === null;
  for (const piece of copperPieces(board)) {
    const own = [...piece.placementIds].filter((id) => partIds.has(id)).length + [...piece.freePadIds].filter((id) => freePadIds.has(id)).length;
    const pads = piece.placementIds.size + piece.freePadIds.size;
    if (!pads) { if (isEverything || (area && within(boxOfPiece(piece), area))) along.push(piece); }
    else if (own === pads && !motion.mirror) along.push(piece);
    else if (own) stay.push(piece);
  }
  return { along, stay };
}

function boxOfPiece(piece: CopperPiece): Box {
  return boxOf([...piece.traces.flatMap((trace) => trace.pointsNm.flatMap(({ x, y }) => square({ x: x / 1e6, y: y / 1e6 }, trace.widthMm / 2))), ...piece.vias.flatMap((via) => square(via.centerMm, via.diameterMm / 2))]);
}

function planItems(board: BoardModel, also: readonly Also[], area: Box | null, motion: Motion, notes: string[]) {
  const { pcb } = board;
  const staying: string[] = [];
  const commands: DesignerBatchableCommand[] = [];
  const counts: Partial<Record<Also, number>> = {};
  const future: Partial<DesignerPcbProjection> = {};
  let freePadIds: string[] = [];
  function carry<T extends { id: string; lockedAt: string | null }>(kind: Also, items: readonly T[], label: (item: T) => string, boxFor: (item: T) => Box, moved: (item: T) => T, command: (item: T) => DesignerBatchableCommand): T[] {
    if (!also.includes(kind)) {
      const count = items.filter((item) => !area || within(boxFor(item), area)).length;
      if (count) staying.push(counted(kind, count));
      return [...items];
    }
    const chosen = items.filter((item) => !area || within(boxFor(item), area));
    const cut = items.filter((item) => area && !chosen.includes(item) && touches(boxFor(item), area));
    if (cut.length) notes.push(`${listed(cut.map(label), 10).join(", ")}: only partly in the area, so not moved.`);
    const locked = chosen.find((item) => item.lockedAt);
    if (locked) throw new BoardInputError(`${label(locked)} is locked. Unlock it first with ${kind === "zones" || kind === "keepouts" ? "pcb_edit_areas" : "pcb_edit_features"}, or leave ${kind} out of also.`);
    const next = new Map(chosen.map((item) => [item.id, moved(item)]));
    commands.push(...[...next.values()].map(command));
    if (chosen.length) counts[kind] = chosen.length;
    return items.map((item) => next.get(item.id) ?? item);
  }
  const checkSlot = ({ drillSlot }: Pick<PcbFreeHole | PcbFreePad, "drillSlot">, kind: "holes" | "pads", label: string) => {
    const off = drillSlot ? Math.abs(motion.angle(drillSlot.angleDeg) - drillSlot.angleDeg) % 180 : 0;
    if (motion.turns && Math.min(off, 180 - off) > 1e-6) throw new BoardInputError(`${label} has a slot, and OpenPCB cannot turn one. Leave ${kind} out of also, or turn by 180.`);
  };

  future.freeHoles = carry("holes", pcb.freeHoles, (item) => `hole ${item.id}`, (item) => boxOf(square(item.centerMm, Math.max(item.drillMm, item.drillSlot?.lengthMm ?? 0) / 2)),
    (item) => { checkSlot(item, "holes", `hole ${item.id}`); return { ...item, centerMm: motion.mm(item.centerMm) }; }, (item) => ({ type: "pcb_update_free_hole", freeHoleId: item.id, centerMm: item.centerMm }));
  const pads = new Map(board.pads.flatMap((pad) => pad.record.anchor.kind === "freePad" ? [[pad.record.anchor.freePadId, pad.record.bounds] as const] : []));
  future.freePads = carry("pads", pcb.freePads, (item) => `free pad ${item.id}`, (item) => pads.get(item.id) ?? boxOf([item.centerMm]),
    (item) => { checkSlot(item, "pads", `free pad ${item.id}`); freePadIds = [...freePadIds, item.id]; return { ...item, centerMm: motion.mm(item.centerMm), rotationDeg: motion.angle(item.rotationDeg) }; },
    (item) => ({ type: "pcb_update_free_pad", freePadId: item.id, centerMm: item.centerMm, rotationDeg: item.rotationDeg }));
  future.overlayTexts = carry("texts", pcb.overlayTexts, (item) => `text "${item.text}"`, (item) => textInk(item).box, (item) => {
    // Text keeps reading from below or from the right; the anchor changes sides when it would stand on its head.
    const angle = motion.angle(item.rotationDeg);
    const flipped = angle > 90 && angle <= 270;
    return { ...item, positionMm: motion.mm(item.positionMm), rotationDeg: motion.turns ? (angle + (flipped ? 180 : 0)) % 360 : item.rotationDeg,
      justify: motion.turns && flipped && item.justify !== "center" ? (item.justify === "left" ? "right" : "left") : item.justify };
  }, (item) => ({ type: "pcb_update_overlay_text", overlayTextId: item.id, positionMm: item.positionMm, rotationDeg: item.rotationDeg, justify: item.justify }));
  future.overlayShapes = carry("drawings", pcb.overlayShapes, (item) => `drawing ${item.id}`, (item) => boxOf(item.kind === "circle" ? circleBox(item.pointsMm) : item.pointsMm),
    (item) => ({ ...item, pointsMm: item.pointsMm.map(motion.mm) }), (item) => ({ type: "pcb_update_overlay_shape", overlayShapeId: item.id, pointsMm: item.pointsMm }));
  const boardZones = pcb.zones.filter((zone) => zone.region.kind === "board");
  const drawnZones = carry("zones", pcb.zones.filter((zone) => zone.region.kind === "polygon"), (item) => `zone ${item.name ?? item.id}`, (item) => boxOf(item.region.kind === "polygon" ? item.region.pointsMm : []),
    (item) => item.region.kind !== "polygon" ? item : { ...item, region: { ...item.region, pointsMm: item.region.pointsMm.map(motion.mm), ...(item.region.holesMm ? { holesMm: item.region.holesMm.map((ring) => ring.map(motion.mm)) } : {}) } },
    (item) => ({ type: "pcb_update_zone", zoneId: item.id, region: item.region }));
  future.zones = [...boardZones, ...drawnZones];
  if (also.includes("zones") && boardZones.some((zone) => zone.enabled)) notes.push("A zone that fills the whole board follows the board outline and stays.");
  // The room of a screw head goes with its hole or stays with it, whatever `also` says about keepouts.
  const withHole = new Map(pcb.freeHoles.flatMap((hole, index) => { const room = headRoomOf(board, hole); return room ? [[room.id, future.freeHoles![index] !== hole] as const] : []; }));
  const movedKeepout = (item: PcbKeepout): PcbKeepout => ({ ...item, pointsMm: item.pointsMm.map(motion.mm) });
  const keepoutCommand = (item: PcbKeepout): DesignerBatchableCommand => ({ type: "pcb_update_keepout", keepoutId: item.id, pointsMm: item.pointsMm });
  const rooms = pcb.keepouts.filter((item) => withHole.get(item.id)).map(movedKeepout);
  commands.push(...rooms.map(keepoutCommand));
  future.keepouts = [...rooms, ...pcb.keepouts.filter((item) => withHole.get(item.id) === false),
    ...carry("keepouts", pcb.keepouts.filter((item) => !withHole.has(item.id)), (item) => `keepout ${item.name ?? item.id}`, (item) => boxOf(item.pointsMm), movedKeepout, keepoutCommand)];
  return { commands, counts, count: commands.length, future, freePadIds, staying };
}

/** A circle is stored as its centre and a point on it. */
function circleBox([centre, edge]: readonly PcbPointMm[]): PcbPointMm[] {
  return centre && edge ? square(centre, Math.hypot(edge.x - centre.x, edge.y - centre.y)) : [];
}

const MAX_PLACED = 60;

function conflictsAmong(after: BoardModel, parts: readonly PcbPlacedPart[]): Array<{ ref: string; conflicts: string[] }> {
  return parts.flatMap((item) => {
    const placement = after.placement(item.id);
    const box = after.extent(placement);
    const conflicts = box ? conflictsOf(after, placement, box) : [];
    return conflicts.length ? [{ ref: item.reference, conflicts }] : [];
  });
}

/** One short line per component, and a longer one for each that now stands badly. */
function placedRows(parts: readonly PcbPlacedPart[], conflicts: ReadonlyArray<{ ref: string; conflicts: string[] }>): Record<string, unknown> {
  return { at_mm_and_rotation: Object.fromEntries(parts.slice(0, MAX_PLACED).map((item) => [item.reference, [...xy(item.positionMm), item.rotationDeg]])),
    ...(parts.length > MAX_PLACED ? { more: parts.length - MAX_PLACED } : {}), ...(conflicts.length ? { conflicts: Object.fromEntries(conflicts.slice(0, MAX_PLACED).map(({ ref, conflicts: found }) => [ref, found])) } : {}) };
}

const boxOfPart = (board: BoardModel, placement: PcbPlacedPart): Box => board.extent(placement) ?? boxOf([placement.positionMm]);
const corners = (box: Box): PcbPointMm[] => [{ x: box.minX, y: box.minY }, { x: box.maxX, y: box.maxY }];
const square = ({ x, y }: PcbPointMm, reach: number): PcbPointMm[] => [{ x: x - reach, y: y - reach }, { x: x + reach, y: y + reach }];
const within = (inner: Box, outer: Box): boolean => inner.minX >= outer.minX - 1e-6 && inner.minY >= outer.minY - 1e-6 && inner.maxX <= outer.maxX + 1e-6 && inner.maxY <= outer.maxY + 1e-6;
const touches = (a: Box, b: Box): boolean => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY;
