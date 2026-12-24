import type { DesignerPcbProjection, PcbCopperLayerId, PcbPlacedPart, PcbPointMm } from "../../../../../sdks/designer";
import { createRuleResolver, type RuleResolver } from "../../../../../shared/drc/rule-resolver";
import { polygonInsideRegion } from "../../../../../shared/pcb-geometry/board-region";
import { distance, projectPointToSegment } from "../../../../../shared/pcb-geometry/segment-predicates";
import { BoardInputError, BoardModel, boxesOverlap, boxOf, type BoardPad, type Box } from "./board-model";

export type Rotation = 0 | 90 | 180 | 270;
export const ROTATIONS: readonly Rotation[] = [0, 90, 180, 270];
export function rotationOf(value: number): Rotation {
  const turned = ((value % 360) + 360) % 360;
  const rotation = ROTATIONS.find((item) => item === turned);
  if (rotation === undefined) throw new BoardInputError(`OpenPCB places components at 0, 90, 180 or 270 degrees, not ${value}.`);
  return rotation;
}

export type Direction = "left" | "right" | "above" | "below";

/** A part's area and pads in one orientation, relative to its own origin. */
export interface PartShape { box: Box; pads: BoardPad[]; throughHole: boolean }
export interface Pose { x: number; y: number; rotation: Rotation; bottom: boolean }

export interface Occupied { ref: string; id: string; box: Box; bottom: boolean; throughHole: boolean }

export function shifted(box: Box, x: number, y: number): Box {
  return { minX: box.minX + x, minY: box.minY + y, maxX: box.maxX + x, maxY: box.maxY + y };
}

/** Placement as the flip command leaves it: the mirror follows the side. */
export function posed(placement: PcbPlacedPart, pose: Pose): PcbPlacedPart {
  const flips = (placement.layer === "B.Cu") !== pose.bottom;
  return { ...placement, positionMm: { x: pose.x, y: pose.y }, rotationDeg: pose.rotation,
    layer: pose.bottom ? "B.Cu" : "F.Cu", mirrored: flips ? !placement.mirrored : placement.mirrored };
}

export function shapeOf(board: BoardModel, placement: PcbPlacedPart, rotation: Rotation, bottom: boolean): PartShape {
  const at = posed(placement, { x: 0, y: 0, rotation, bottom });
  const alone = new BoardModel({ ...board.pcb, placements: [at], freePads: [] }, board.courtyards);
  const pads = alone.padsOf(at.id);
  return { box: alone.extent(at) ?? boxOf(pads.length ? pads.flatMap((pad) => pad.record.ring) : [{ x: 0, y: 0 }]), pads, throughHole: alone.isThroughHole(at) };
}

const COARSE_STEP_MM = 0.25;
const FINE_STEP_MM = 0.05;
const TOUCH_MM = 1e-6;

export interface SearchInput {
  board: BoardModel;
  occupied: readonly Occupied[];
  placement: PcbPlacedPart;
  target: { pad: BoardPad | null; pads: readonly BoardPad[]; center: PcbPointMm; box: Box };
  rotations: readonly Rotation[];
  bottom: boolean;
  direction: Direction | null;
  gapMm: number;
  reachMm: number;
}

/** What limited the search, for the message when nothing fits. */
export interface SearchFailure { overlaps: Set<string>; outside: boolean; copper: boolean }

/**
 * The free pose with the shortest connections to the target. Deterministic: ties keep the first pose in
 * scan order. Tracks that are already there count as obstacles for pads of other nets.
 */
export function findPose(input: SearchInput): { pose: Pose; costMm: number } | SearchFailure {
  const { board, occupied, placement, target, bottom, direction, gapMm, reachMm } = input;
  const failure: SearchFailure = { overlaps: new Set(), outside: false, copper: false };
  const keepouts = board.pcb.keepouts.filter((item) => item.enabled && item.restrictions.footprints &&
    item.layers.includes(bottom ? board.layers.at(-1)! : board.layers[0]!)).map((item) => boxOf(item.pointsMm));
  const rules = createRuleResolver(board.pcb.board, board.pcb.netNames, { validCopperLayers: board.layers });
  let best: { pose: Pose; costMm: number } | null = null;
  const consider = (shape: PartShape, wires: Wire[], rotation: Rotation, x: number, y: number) => {
    if (direction && !isTowards(direction, { x, y }, target)) return;
    const costMm = costOf(wires, x, y);
    if (best && costMm >= best.costMm - TOUCH_MM) return;
    const box = shifted(shape.box, x, y);
    const hit = occupied.find((item) => (item.bottom === bottom || item.throughHole || shape.throughHole) && boxesOverlap(box, item.box, gapMm - TOUCH_MM));
    if (hit) { failure.overlaps.add(hit.ref); return; }
    if (keepouts.some((item) => boxesOverlap(box, item, -TOUCH_MM)) || !isOnBoard(board, box)) { failure.outside = true; return; }
    if (crossesForeignCopper(board, rules, shape, x, y)) { failure.copper = true; return; }
    best = { pose: { x, y, rotation, bottom }, costMm };
  };
  const shapes = input.rotations.map((rotation) => {
    const shape = shapeOf(board, placement, rotation, bottom);
    return { rotation, shape, wires: wiresOf(shape, target) };
  });
  const around = target.pad?.centerMm ?? target.center;
  const steps = Math.ceil(reachMm / COARSE_STEP_MM);
  for (const { rotation, shape, wires } of shapes) {
    for (let row = -steps; row <= steps; row++) for (let column = -steps; column <= steps; column++) {
      consider(shape, wires, rotation, snap(around.x + column * COARSE_STEP_MM), snap(around.y + row * COARSE_STEP_MM));
    }
  }
  const coarse = best as { pose: Pose; costMm: number } | null;
  if (!coarse) return failure;
  const { rotation, x, y } = coarse.pose;
  const chosen = shapes.find((item) => item.rotation === rotation)!;
  const reach = Math.round(COARSE_STEP_MM / FINE_STEP_MM);
  for (let row = -reach; row <= reach; row++) for (let column = -reach; column <= reach; column++) {
    consider(chosen.shape, chosen.wires, rotation, snap(x + column * FINE_STEP_MM), snap(y + row * FINE_STEP_MM));
  }
  return best!;
}

function snap(value: number): number { return Math.round(value / FINE_STEP_MM) * FINE_STEP_MM; }

interface Wire { from: PcbPointMm; to: readonly PcbPointMm[]; weight: number }

/** The connection asked for counts fully; the part's other connections to the same target count a third. */
function wiresOf(shape: PartShape, target: SearchInput["target"]): Wire[] {
  const wires: Wire[] = [];
  const goal = target.pad;
  const main = goal?.netId ? shape.pads.find((pad) => pad.netId === goal.netId) : undefined;
  if (goal) wires.push({ from: main?.centerMm ?? { x: 0, y: 0 }, to: [goal.centerMm], weight: 1 });
  for (const pad of shape.pads) {
    if (!pad.netId || pad === main) continue;
    const ends = target.pads.filter((item) => item.netId === pad.netId).map((item) => item.centerMm);
    if (ends.length) wires.push({ from: pad.centerMm, to: ends, weight: goal ? 1 / 3 : 1 });
  }
  return wires.length ? wires : [{ from: { x: 0, y: 0 }, to: [target.center], weight: 1 }];
}

function costOf(wires: readonly Wire[], x: number, y: number): number {
  let cost = 0;
  for (const { from, to, weight } of wires) {
    let shortest = Infinity;
    for (const end of to) shortest = Math.min(shortest, Math.hypot(from.x + x - end.x, from.y + y - end.y));
    cost += shortest * weight;
  }
  return cost;
}

function isTowards(direction: Direction, at: PcbPointMm, { box }: SearchInput["target"]): boolean {
  switch (direction) {
    case "left": return at.x <= box.minX;
    case "right": return at.x >= box.maxX;
    case "above": return at.y >= box.maxY;
    case "below": return at.y <= box.minY;
  }
}

function isOnBoard(board: BoardModel, box: Box): boolean {
  return polygonInsideRegion(board.region, [{ x: box.minX, y: box.minY }, { x: box.maxX, y: box.minY },
    { x: box.maxX, y: box.maxY }, { x: box.minX, y: box.maxY }]);
}

function crossesForeignCopper(board: BoardModel, rules: RuleResolver, shape: PartShape, x: number, y: number): boolean {
  const { traces, vias } = board.pcb;
  if (!traces.length && !vias.length) return false;
  return shape.pads.some((pad) => {
    const at = { x: pad.centerMm.x + x, y: pad.centerMm.y + y };
    const radius = Math.max(pad.record.widthMm, pad.record.heightMm) / 2;
    const reach = (kind: "padToVia" | "traceToPad", layer: PcbCopperLayerId, netId: string | null) =>
      radius + rules.clearanceOutsideAreas(kind, layer, pad.netId, netId).mm;
    return vias.some((via) => via.netId !== pad.netId && distance(via.centerMm, at) < reach("padToVia", pad.layers[0]!, via.netId) + via.diameterMm / 2) ||
      traces.some((trace) => trace.netId !== pad.netId && pad.layers.includes(trace.layer) && trace.pointsNm.some((point, index) => {
        const next = trace.pointsNm[index + 1];
        if (!next) return false;
        const a = { x: point.x / 1e6, y: point.y / 1e6 };
        const b = { x: next.x / 1e6, y: next.y / 1e6 };
        return projectPointToSegment(at, a, b).distance < reach("traceToPad", trace.layer, trace.netId) + trace.widthMm / 2;
      }));
  });
}
