/**
 * Keeps net labels on their net when the wire or pin under them moves.
 *
 * A label names whatever its anchor touches. Re-routing a wire away from its
 * label leaves the label floating: the net silently loses its name and, when
 * the same name appears elsewhere, its connection.
 */
import {
  SCHEMATIC_LABEL_ATTACH_TOLERANCE_NM,
  type DesignerSchematicProjection,
} from "../../sdks/designer/types";
import { SCHEMATIC_GRID_NM } from "../domain/editor-grid";
import { segmentWithinReach } from "./connection-hazards";
import type { Point } from "./manhattan";

export type LabelAttachment =
  | { labelId: string; anchor: Point; pinId: string; pinAt: Point }
  | { labelId: string; anchor: Point; wireId: string };

const REACH = SCHEMATIC_LABEL_ATTACH_TOLERANCE_NM;

function touchesPath(point: Point, path: readonly Point[]): boolean {
  return path.some(
    (b, index) =>
      index > 0 && segmentWithinReach(path[index - 1]!, b, point, REACH),
  );
}

/**
 * What each label is attached to. A pin (or primitive) wins over a wire: it is
 * the more specific place. Floating labels are left out.
 */
export function labelAttachments(
  projection: DesignerSchematicProjection,
): LabelAttachment[] {
  const pins: Array<{ id: string; at: Point }> = [
    ...projection.parts.flatMap((part) =>
      part.pins.map((pin) => ({ id: pin.id, at: pin.worldPositionNm })),
    ),
    ...projection.primitives.map((primitive) => ({
      id: `primitive:${primitive.id}`,
      at: primitive.positionNm,
    })),
  ];
  const attachments: LabelAttachment[] = [];
  for (const label of projection.labels) {
    const anchor = label.positionNm;
    const pin = pins.find(({ at }) => segmentWithinReach(at, at, anchor, REACH));
    if (pin) {
      attachments.push({
        labelId: label.id,
        anchor,
        pinId: pin.id,
        pinAt: pin.at,
      });
      continue;
    }
    const wire = projection.wires.find((w) => touchesPath(anchor, w.pointsNm));
    if (wire) attachments.push({ labelId: label.id, anchor, wireId: wire.id });
  }
  return attachments;
}

function pathLength(path: readonly Point[]): number {
  let total = 0;
  for (let index = 1; index < path.length; index += 1) {
    const a = path[index - 1]!;
    const b = path[index]!;
    total += Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  }
  return total;
}

/** Distance along `path` to the point of it nearest to `anchor`. */
function distanceAlong(path: readonly Point[], anchor: Point): number {
  let best = Infinity;
  let at = 0;
  let walked = 0;
  for (let index = 1; index < path.length; index += 1) {
    const a = path[index - 1]!;
    const b = path[index]!;
    const x = Math.max(Math.min(a.x, b.x), Math.min(anchor.x, Math.max(a.x, b.x)));
    const y = Math.max(Math.min(a.y, b.y), Math.min(anchor.y, Math.max(a.y, b.y)));
    const off = Math.abs(anchor.x - x) + Math.abs(anchor.y - y);
    if (off < best) {
      best = off;
      at = walked + Math.abs(a.x - x) + Math.abs(a.y - y);
    }
    walked += Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  }
  return at;
}

/** Grid points of an orthogonal path in walking order, corners included. */
function gridPointsAlong(path: readonly Point[]): Point[] {
  const points: Point[] = [];
  const step = SCHEMATIC_GRID_NM;
  for (let index = 1; index < path.length; index += 1) {
    const a = path[index - 1]!;
    const b = path[index]!;
    points.push({ x: a.x, y: a.y });
    const horizontal = a.y === b.y;
    const from = horizontal ? a.x : a.y;
    const to = horizontal ? b.x : b.y;
    const sign = Math.sign(to - from);
    if (sign === 0) continue;
    let at =
      sign > 0 ? Math.ceil((from + 1) / step) * step : Math.floor((from - 1) / step) * step;
    for (; sign > 0 ? at < to : at > to; at += sign * step)
      points.push(horizontal ? { x: at, y: a.y } : { x: a.x, y: at });
  }
  const last = path.at(-1);
  if (last) points.push({ x: last.x, y: last.y });
  return points;
}

/**
 * Where a label that sat on `before` belongs on the re-routed `after`: where it
 * already is when it still touches; otherwise the free point nearest to the
 * same share of the wire's length. `isFree` rejects points that would attach
 * the label to another net as well.
 */
export function reanchorOnWire(
  anchor: Point,
  before: readonly Point[],
  after: readonly Point[],
  isFree: (point: Point) => boolean,
): Point {
  if (touchesPath(anchor, after) && isFree(anchor)) return anchor;
  const oldLength = pathLength(before);
  const share = oldLength > 0 ? distanceAlong(before, anchor) / oldLength : 0.5;
  const wanted = share * pathLength(after);
  const candidates = gridPointsAlong(after)
    .map((point, order) => ({
      point,
      order,
      off: Math.abs(distanceAlong(after, point) - wanted),
    }))
    .sort((a, b) => a.off - b.off || a.order - b.order);
  return (
    candidates.find(({ point }) => isFree(point))?.point ??
    candidates[0]?.point ??
    anchor
  );
}

/**
 * New anchors for every attached label after wires and pins moved. Only labels
 * that actually need to move are returned.
 */
export function followLabels(params: {
  attachments: readonly LabelAttachment[];
  /** Wires as they were when the attachments were taken. */
  wiresBefore: DesignerSchematicProjection["wires"];
  /** Everything at its new place. Its `nets` still describe the old circuit. */
  after: DesignerSchematicProjection;
}): Map<string, Point> {
  const { attachments, wiresBefore, after } = params;
  const pinAt = new Map<string, Point>();
  for (const part of after.parts)
    for (const pin of part.pins) pinAt.set(pin.id, pin.worldPositionNm);
  for (const primitive of after.primitives)
    pinAt.set(`primitive:${primitive.id}`, primitive.positionNm);
  const netOf = new Map<string, string>();
  for (const net of after.nets) {
    for (const id of [...net.pinIds, ...net.wireIds]) netOf.set(id, net.id);
    for (const id of net.primitiveIds) netOf.set(`primitive:${id}`, net.id);
  }
  const before = new Map(wiresBefore.map((wire) => [wire.id, wire.pointsNm]));
  const wires = new Map(after.wires.map((wire) => [wire.id, wire.pointsNm]));

  const moved = new Map<string, Point>();
  const place = (labelId: string, from: Point, to: Point) => {
    if (from.x !== to.x || from.y !== to.y) moved.set(labelId, to);
  };
  for (const attachment of attachments) {
    if ("pinId" in attachment) {
      const now = pinAt.get(attachment.pinId);
      if (now)
        place(attachment.labelId, attachment.anchor, {
          x: attachment.anchor.x + now.x - attachment.pinAt.x,
          y: attachment.anchor.y + now.y - attachment.pinAt.y,
        });
      continue;
    }
    const oldPath = before.get(attachment.wireId);
    const newPath = wires.get(attachment.wireId);
    if (!oldPath || !newPath) continue;
    const net = netOf.get(attachment.wireId);
    const isFree = (point: Point): boolean => {
      for (const [id, at] of pinAt)
        if (netOf.get(id) !== net && segmentWithinReach(at, at, point, REACH))
          return false;
      for (const [id, path] of wires)
        if (
          id !== attachment.wireId &&
          netOf.get(id) !== net &&
          touchesPath(point, path)
        )
          return false;
      return true;
    };
    place(
      attachment.labelId,
      attachment.anchor,
      reanchorOnWire(attachment.anchor, oldPath, newPath, isFree),
    );
  }
  return moved;
}
