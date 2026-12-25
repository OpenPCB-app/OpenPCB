import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, PcbPlacedPart, PcbReferenceText, PcbTrace } from "../../../../../sdks/designer";
import { referenceTextAt } from "../../../../../shared/rendering/pcb/artwork/reference-text-plan";
import { currentReferenceText } from "../../../../../shared/rendering/pcb/reference-text";
import { boardTool, readBoard, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { BoardInputError, boxesOverlap, listed, mm, xy, type BoardModel, type BoardPad, type Box } from "./board-model";
import { planNames } from "./printed-names";
import { findPose, posed, rotationOf, ROTATIONS, shapeOf, shifted, type Direction, type Occupied, type Pose, type Rotation } from "./place-search";

interface Near { target: string; direction?: Direction; gap_mm?: number; max_distance_mm?: number }
interface Move { ref: string; x_mm?: number; y_mm?: number; rotation_deg?: number; side?: "top" | "bottom"; near?: string | Near; name?: PrintedName }
interface PrintedName { x_mm?: number; y_mm?: number; rotation_deg?: 0 | 90; height_mm?: number; hidden?: boolean; from_library?: boolean }
type Names = "moved" | "all" | "keep";

const MAX_MOVES = 200;
const MAX_POSES_WITH_PADS = 6;
const MAX_BADLY_PLACED = 5;
const DEFAULT_REACH_MM = 10;

export function placeTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_place", effect: "write", checksPlaces: true,
    description: "Place, move, rotate or flip components on the PCB. Give each one either a position (x_mm, y_mm) or `near`: OpenPCB then finds the free " +
      "position with the shortest connections beside that pad or component, without courtyard overlap, inside the board, and picks the rotation if you leave it out. " +
      "Use `near` with a pad for decoupling capacitors and other small parts, e.g. {ref:\"C3\", near:\"U1.8\"}. Moves are carried out in order, so each sees the ones before it. " +
      "Place block by block: connectors and fixed parts first, then main ICs, then their small parts. " +
      "Printed reference names are put where they can be read, off pads and other print; `names` widens or stops that, `name` sets one yourself. " +
      "Existing tracks do not follow a moved component; the result lists the ones left behind. To shift, turn or mirror several parts together with their tracks, use pcb_move_group. Coordinates: mm, x right, y up; rotation counter-clockwise, seen from the top.",
    properties: {
      moves: { type: "array", minItems: 1, maxItems: MAX_MOVES, items: { type: "object", required: ["ref"], additionalProperties: false, properties: {
        ref: { type: "string", description: "Reference designator, e.g. U1. * and ? match several, e.g. R*: for side, rotation, near and name." },
        x_mm: { type: "number", description: "Position of the component origin." }, y_mm: { type: "number" },
        rotation_deg: { type: "number", enum: [0, 90, 180, 270] },
        side: { type: "string", enum: ["top", "bottom"] },
        near: { description: "Pad or component, or an object with more wishes.", anyOf: [{ type: "string" }, { type: "object", required: ["target"], additionalProperties: false, properties: {
          target: { type: "string", description: "Pad (U1.8) or component (U1)." },
          direction: { type: "string", enum: ["left", "right", "above", "below"], description: "Only on this side of the target component." },
          gap_mm: { type: "number", minimum: 0, description: "Free space between courtyards. Default 0: they may touch." },
          max_distance_mm: { type: "number", exclusiveMinimum: 0, description: `How far from the target to look. Default ${DEFAULT_REACH_MM} mm beyond its outline.` },
        } }] },
        name: { type: "object", additionalProperties: false, description: "The reference name printed on the board. Alone, without a position, it leaves the component where it is.", properties: {
          x_mm: { type: "number", description: "Centre of the text on the board." }, y_mm: { type: "number" }, rotation_deg: { type: "number", enum: [0, 90] },
          height_mm: { type: "number", exclusiveMinimum: 0 }, hidden: { type: "boolean" }, from_library: { type: "boolean", description: "Back to the position in the footprint." },
        } },
      } } },
      names: { type: "string", enum: ["moved", "all", "keep"], description: "Which names may be moved to a readable place: of the moved components and those they now cover (default), all on the board (then moves can be left out), or none." },
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const moves = expanded(board, (args.moves ?? []) as Move[]);
      const mode = (args.names ?? "moved") as Names;
      if (!moves.length && mode !== "all") throw new BoardInputError("Give moves, or names: \"all\" to tidy every printed name.");
      const plan = planMoves(board, moves);
      const set = new Map(moves.flatMap(({ ref, name }) => {
        if (!name) return [];
        const placement = plan.placements.find((item) => item.id === board.placement(ref).id)!;
        return [[placement.id, name.from_library ? null : printedAt(board, placement, ref, name)] as const];
      }));
      const names = planNames(board, { ...board.pcb, placements: plan.placements }, mode === "all" ? "all" : mode === "keep" ? "none" : { ids: new Set(plan.moved.map((item) => item.id)) }, set);
      const problems: string[] = [];
      const result = await runBoardEdit(deps, context, designer, input, { toolName: "pcb_place", before: board, commands: [...plan.commands, ...names.commands], notes: plan.notes,
        describe: (after) => {
          const report = describeMoves(board, after, plan.moved);
          problems.push(...badlyPlaced(report.placed));
          return { ...report, ...names.report };
        } });
      return withProblems(result, problems);
    },
  });
}

/** One move for every component a pattern matches. */
function expanded(board: BoardModel, moves: readonly Move[]): Move[] {
  return moves.flatMap((move) => {
    const found = board.placementsMatching(move.ref);
    if (found.length < 2) return [move];
    const single = move.x_mm !== undefined || move.y_mm !== undefined ? "x_mm and y_mm" : move.name?.x_mm !== undefined || move.name?.y_mm !== undefined ? "name.x_mm and name.y_mm" : null;
    if (single) throw new BoardInputError(`${move.ref} matches ${found.length} components, and ${single} is the place of one. Give each its own, or shift them together with pcb_move_group.`);
    const isUnique = (reference: string) => board.pcb.placements.filter((item) => item.reference.toLowerCase() === reference.toLowerCase()).length === 1;
    return found.map((item) => ({ ...move, ref: isUnique(item.reference) ? item.reference : item.id }));
  });
}

/** How far beside the board parts may be put aside. */
const MAX_BESIDE_MM = 200;

/** A position that can only be a slip in the unit or the number: far from the board, it would be stored and then taken for lost. */
export function assertNearBoard(board: BoardModel, what: string, at: { x: number; y: number }): void {
  const { minX, minY, maxX, maxY } = board.box;
  const away = Math.max(minX - at.x, at.x - maxX, minY - at.y, at.y - maxY);
  if (Number.isFinite(away) && away <= Math.max(MAX_BESIDE_MM, maxX - minX, maxY - minY)) return;
  const nanometres = Math.max(Math.abs(at.x), Math.abs(at.y)) >= 1e5;
  throw new BoardInputError(`${what} at [${at.x}, ${at.y}] mm would be ${mm(away)} mm away from the board, which spans x ${mm(minX)} to ${mm(maxX)} and y ${mm(minY)} to ${mm(maxY)} mm. ` +
    `Positions are in mm${nanometres ? `; if you meant nanometres, that is [${mm(at.x / 1e6)}, ${mm(at.y / 1e6)}]` : ""}.`);
}

interface MovePlan { commands: DesignerBatchableCommand[]; moved: PcbPlacedPart[]; placements: PcbPlacedPart[]; notes: string[] }

function printedAt(board: BoardModel, placement: PcbPlacedPart, ref: string, name: PrintedName): PcbReferenceText {
  if ((name.x_mm === undefined) !== (name.y_mm === undefined)) throw new BoardInputError(`${ref}: name.x_mm and name.y_mm belong together.`);
  const now = currentReferenceText(placement);
  const placed = name.x_mm === undefined || name.y_mm === undefined ? now : referenceTextAt(placement, { x: name.x_mm, y: name.y_mm }, name.rotation_deg ?? 0);
  if (!placed) throw new BoardInputError(`${ref}: its footprint prints no name. Give name.x_mm and name.y_mm to add one.`);
  if (name.x_mm !== undefined) assertNearBoard(board, `The name of ${ref}`, { x: name.x_mm, y: name.y_mm! });
  const { hidden: wasHidden, ...text } = placed;
  const hidden = name.hidden ?? (name.x_mm === undefined && wasHidden);
  return { ...text, ...(name.height_mm === undefined ? {} : { heightMm: name.height_mm }), ...(hidden ? { hidden: true } : {}) };
}

export function planMoves(board: BoardModel, moves: readonly Move[]): MovePlan {
  const { pcb } = board;
  const current = new Map(pcb.placements.map((item) => [item.id, item]));
  const occupied = new Map<string, Occupied>();
  for (const placement of pcb.placements) {
    const box = board.extent(placement);
    if (box) occupied.set(placement.id, { ref: placement.reference, id: placement.id, box, bottom: placement.layer === "B.Cu", throughHole: board.isThroughHole(placement) });
  }
  // A part still waiting beside the board must not block, or be aimed at from, the spot it is about to leave.
  const waiting = new Set(moves.map((move) => board.placement(move.ref).id));
  const done = new Set<string>();
  const notes: string[] = [];
  for (const move of moves) {
    const from = current.get(board.placement(move.ref).id)!;
    if (move.name && Object.keys(move).every((key) => key === "ref" || key === "name")) continue;
    const bottom = move.side ? move.side === "bottom" : from.layer === "B.Cu";
    const rotation = move.rotation_deg === undefined ? null : rotationOf(move.rotation_deg);
    let pose: Pose;
    if (move.near) {
      if (move.x_mm !== undefined || move.y_mm !== undefined) throw new BoardInputError(`${move.ref}: give either x_mm and y_mm or near, not both.`);
      const others = [...occupied.values()].filter((item) => item.id !== from.id && (done.has(item.id) || !waiting.has(item.id)));
      pose = poseNear(board, current, others, from, typeof move.near === "string" ? { target: move.near } : move.near, rotation, bottom);
    } else {
      if ((move.x_mm === undefined) !== (move.y_mm === undefined)) throw new BoardInputError(`${move.ref}: x_mm and y_mm belong together.`);
      pose = { x: move.x_mm ?? from.positionMm.x, y: move.y_mm ?? from.positionMm.y, rotation: rotation ?? rotationOf(from.rotationDeg), bottom };
      if (move.x_mm !== undefined) assertNearBoard(board, from.reference, pose);
    }
    const to = posed(from, pose);
    current.set(from.id, to);
    done.add(from.id);
    const shape = shapeOf(board, from, pose.rotation, bottom);
    occupied.set(from.id, { ref: from.reference, id: from.id, box: shifted(shape.box, pose.x, pose.y), bottom, throughHole: shape.throughHole });
  }
  const commands: DesignerBatchableCommand[] = [];
  const moved: PcbPlacedPart[] = [];
  const flips: string[] = [];
  const updates: Array<{ placementId: string; positionMm: { x: number; y: number } }> = [];
  for (const id of done) {
    const was = pcb.placements.find((item) => item.id === id)!;
    const is = current.get(id)!;
    const shiftedPart = was.positionMm.x !== is.positionMm.x || was.positionMm.y !== is.positionMm.y;
    if (was.layer !== is.layer) flips.push(id);
    if (was.rotationDeg !== is.rotationDeg) commands.push({ type: "pcb_rotate_placement", placementId: id, rotationDeg: rotationOf(is.rotationDeg) });
    if (shiftedPart) updates.push({ placementId: id, positionMm: is.positionMm });
    moved.push(is);
  }
  if (flips.length) commands.push({ type: "pcb_flip_placements", placementIds: flips });
  if (updates.length) commands.push({ type: "pcb_move_placements", updates });
  return { commands, moved, placements: [...current.values()], notes };
}

function poseNear(
  board: BoardModel, current: ReadonlyMap<string, PcbPlacedPart>, occupied: readonly Occupied[],
  part: PcbPlacedPart, near: Near, rotation: Rotation | null, bottom: boolean,
): Pose {
  const named = near.target.includes(".") ? board.pad(near.target) : null;
  const owner = named ? named.record.anchor.kind === "pad" ? named.record.anchor.placementId : null : board.placement(near.target).id;
  if (owner === part.id) throw new BoardInputError(`${part.reference} cannot be placed near itself.`);
  // The target may have been moved by an earlier entry of the same call.
  const target = owner ? targetOf(board, current.get(owner)!) : null;
  const pad = named && (target?.pads.find((item) => item.number === named.number) ?? named);
  const goal = target ?? { pads: [], center: named!.centerMm, box: { minX: named!.centerMm.x, minY: named!.centerMm.y, maxX: named!.centerMm.x, maxY: named!.centerMm.y } };
  const own = shapeOf(board, part, rotation ?? 0, bottom).box;
  const size = Math.hypot(own.maxX - own.minX, own.maxY - own.minY);
  const reachMm = near.max_distance_mm ?? Math.hypot(goal.box.maxX - goal.box.minX, goal.box.maxY - goal.box.minY) / 2 + size + DEFAULT_REACH_MM;
  const found = findPose({ board, occupied, placement: part, target: { ...goal, pad: pad ?? null }, rotations: rotation === null ? ROTATIONS : [rotation],
    bottom, direction: near.direction ?? null, gapMm: near.gap_mm ?? 0, reachMm: Math.min(reachMm, 100) });
  if ("pose" in found) return found.pose;
  const reasons = [found.overlaps.size ? `components in the way: ${[...found.overlaps].slice(0, 10).join(", ")}` : "",
    found.outside ? "the board edge or a keepout" : "", found.copper ? "tracks or vias of other nets" : ""].filter(Boolean);
  throw new BoardInputError(`No free place for ${part.reference} near ${near.target} within ${mm(reachMm)} mm (${reasons.join("; ") || "nothing on that side"}). ` +
    "Move those first, allow another direction or side, or raise max_distance_mm.");
}

function targetOf(board: BoardModel, placement: PcbPlacedPart) {
  const shape = shapeOf(board, placement, rotationLoose(placement.rotationDeg), placement.layer === "B.Cu");
  const { x, y } = placement.positionMm;
  const box = shifted(shape.box, x, y);
  return { box, center: { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 },
    pads: shape.pads.map((pad) => ({ ...pad, centerMm: { x: pad.centerMm.x + x, y: pad.centerMm.y + y } })) };
}

/** Imported boards can hold other angles; those are only aimed at, never set. */
function rotationLoose(value: number): Rotation { return (((value % 360) + 360) % 360) as Rotation; }

interface Standing { ref: string; conflicts?: string[] }

/** The parts that stand in the way of another or beside the board, in one line for the top of the answer. */
export function badlyPlaced(parts: readonly Standing[]): string[] {
  const rows = parts.flatMap(({ ref, conflicts }) => conflicts ? [`${ref} ${conflicts.join(" and ")}`] : []);
  return rows.length ? [`${listed(rows, MAX_BADLY_PLACED).join("; ")}.`] : [];
}

/** Where the parts sit now, what they touch, and which tracks lost the pad they ended on. */
export function describeMoves(before: BoardModel, after: BoardModel, moved: readonly PcbPlacedPart[]): Record<string, unknown> & { placed: Standing[] } {
  const placed = moved.map((item) => after.placement(item.id)).map((item) => {
    const box = after.extent(item);
    const problems = box ? conflictsOf(after, item, box) : ["its footprint has no outline or pads"];
    return { ref: item.reference, at_mm: xy(item.positionMm), rotation_deg: item.rotationDeg, side: after.side(item),
      ...(box ? { occupies_mm: [mm(box.minX), mm(box.minY), mm(box.maxX), mm(box.maxY)] } : {}),
      ...(moved.length <= MAX_POSES_WITH_PADS ? { pads: padPlaces(after.padsOf(item.id)) } : {}),
      ...(problems.length ? { conflicts: problems } : {}) };
  });
  return { placed, ...leftBehind(after, strandedTracks(before, after, new Set(moved.map((item) => item.id)))) };
}

/** Tracks that end where a pad was before, and the one call that puts them right. */
export function leftBehind(board: BoardModel, traces: ReadonlyArray<Pick<PcbTrace, "id" | "netId">>): Record<string, unknown> {
  if (!traces.length) return {};
  const nets = [...new Set(traces.flatMap((trace) => (trace.netId && board.pcb.netNames[trace.netId]) ?? []))].sort();
  return { tracks_left_behind: { count: traces.length, ids: listed(traces.map((trace) => trace.id), 40), nets,
    next_step: !nets.length ? "These end where a pad was before and are on no net. Remove them with pcb_edit_copper." : `These end where a pad was before. When all parts stand well, call pcb_route with ${JSON.stringify({ nets, may_remove: nets })}: it takes away the old copper of these nets and lays them anew.` } };
}

/** By number; a pin with several pads, such as the shell of a connector, has the others with the first. */
function padPlaces(pads: readonly BoardPad[]): Record<string, unknown> {
  const places: Record<string, { at_mm: unknown; net?: string; others_at_mm?: unknown[] }> = {};
  for (const pad of pads) {
    const first = places[pad.number];
    if (first) (first.others_at_mm ??= []).push(xy(pad.centerMm));
    else places[pad.number] = { at_mm: xy(pad.centerMm), ...(pad.net ? { net: pad.net } : {}) };
  }
  return places;
}

export function conflictsOf(board: BoardModel, placement: PcbPlacedPart, box: Box): string[] {
  const overlaps = board.pcb.placements.filter((other) => {
    if (other.id === placement.id) return false;
    if (other.layer !== placement.layer && !board.isThroughHole(other) && !board.isThroughHole(placement)) return false;
    const area = board.extent(other);
    return area !== null && boxesOverlap(box, area, -1e-6);
  }).map((other) => other.reference);
  return [...(overlaps.length ? [`overlaps ${overlaps.slice(0, 10).join(", ")}`] : []), ...(board.isInside(placement) ? [] : [board.isOutside(placement) ? "lies completely outside the board" : "reaches over the board edge"])];
}

/** Tracks of `before` whose end lay on a pad of these components, and no longer does. */
export function strandedTracks(before: BoardModel, after: BoardModel, movedIds: ReadonlySet<string>): PcbTrace[] {
  const lost = before.pads.filter((pad) => pad.record.anchor.kind === "pad" && movedIds.has(pad.record.anchor.placementId));
  const now = after.pads.filter((pad) => pad.record.anchor.kind === "pad" && movedIds.has(pad.record.anchor.placementId));
  const touches = (pads: typeof lost, trace: (typeof before.pcb.traces)[number]) => [trace.pointsNm[0], trace.pointsNm.at(-1)].some((end) => end && pads.some((pad) =>
    pad.netId === trace.netId && pad.layers.includes(trace.layer) &&
    boxesOverlap(pad.record.bounds, { minX: end.x / 1e6, minY: end.y / 1e6, maxX: end.x / 1e6, maxY: end.y / 1e6 }, 1e-6)));
  return before.pcb.traces.filter((trace) => touches(lost, trace) && !touches(now, trace));
}
