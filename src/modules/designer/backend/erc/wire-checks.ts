import type {
  DesignerDerivedNet,
  DesignerSchematicProjection,
  DesignerWire,
  ErcViolation,
} from "../../../../sdks/designer";
import {
  pathTouchesPoint,
  pointKey,
  simplifyCollinearPath,
} from "../../../../shared/schematic-routing/manhattan";
import { primitivePinId } from "../primitive-store";

const wireAnchor = (wire: DesignerWire) => ({
  kind: "wire" as const,
  wireId: wire.id,
});

/**
 * Wires of different nets drawn on top of each other, along a run or corner on
 * corner. They are not connected, but on screen and on paper they read as one
 * wire. A plain crossing at right angles is ordinary and not reported.
 */
export function checkWiresOverlap(
  projection: DesignerSchematicProjection,
): ErcViolation[] {
  const netOfWire = new Map<string, DesignerDerivedNet>();
  for (const net of projection.nets)
    for (const wireId of net.wireIds) netOfWire.set(wireId, net);

  const runsByLine = new Map<
    string,
    Array<{ wire: DesignerWire; from: number; to: number }>
  >();
  const wiresByCorner = new Map<string, DesignerWire[]>();
  for (const wire of projection.wires) {
    const points = simplifyCollinearPath(wire.pointsNm);
    points.forEach((b, index) => {
      const a = points[index - 1];
      if (!a) return;
      if (index < points.length - 1) {
        const key = pointKey(b);
        wiresByCorner.set(key, [...(wiresByCorner.get(key) ?? []), wire]);
      }
      const horizontal = a.y === b.y;
      // Diagonal wires, which only an import brings, share no line to compare.
      if (!horizontal && a.x !== b.x) return;
      const line = horizontal ? `y${a.y}` : `x${a.x}`;
      const ends = horizontal ? [a.x, b.x] : [a.y, b.y];
      const runs = runsByLine.get(line) ?? [];
      runs.push({ wire, from: Math.min(...ends), to: Math.max(...ends) });
      runsByLine.set(line, runs);
    });
  }

  const reported = new Set<string>();
  const violations: ErcViolation[] = [];
  const report = (a: DesignerWire, b: DesignerWire) => {
    const [netA, netB] = [netOfWire.get(a.id), netOfWire.get(b.id)];
    if (!netA || !netB || netA === netB) return;
    const pair = [a.id, b.id].sort().join("|");
    if (reported.has(pair)) return;
    reported.add(pair);
    violations.push({
      code: "WIRES_OVERLAP",
      severity: "warning",
      message: `A wire of net "${netA.name}" lies on a wire of net "${netB.name}". They look joined but are not. Move one of them`,
      anchors: [wireAnchor(a), wireAnchor(b)],
    });
  };
  for (const runs of runsByLine.values()) {
    runs.sort((a, b) => a.from - b.from);
    runs.forEach((run, index) => {
      for (
        let next = index + 1;
        runs[next] && runs[next]!.from < run.to;
        next += 1
      )
        report(run.wire, runs[next]!.wire);
    });
  }
  for (const wires of wiresByCorner.values())
    wires.forEach((wire, index) =>
      wires.slice(index + 1).forEach((other) => report(wire, other)),
    );
  return violations;
}

/**
 * A wire always ends on something, but that can be a bare junction (what is left
 * after the parts around it were deleted) or an imported port without a name.
 * If nothing else is there the wire leads nowhere.
 */
export function checkDanglingWireEnds(
  projection: DesignerSchematicProjection,
): ErcViolation[] {
  const wiresByEnd = new Map<string, DesignerWire[]>();
  for (const wire of projection.wires)
    for (const pinId of [wire.sourcePinId, wire.targetPinId])
      wiresByEnd.set(pinId, [...(wiresByEnd.get(pinId) ?? []), wire]);
  const thingsAt = new Map<string, number>();
  for (const point of [
    ...projection.parts.flatMap((part) =>
      part.pins.map((pin) => pin.worldPositionNm),
    ),
    ...projection.labels.map((label) => label.positionNm),
    ...projection.primitives.map((primitive) => primitive.positionNm),
  ])
    thingsAt.set(pointKey(point), (thingsAt.get(pointKey(point)) ?? 0) + 1);

  return projection.primitives.flatMap((node): ErcViolation[] => {
    const bare =
      node.kind === "junction" ||
      (node.kind === "net_portal" && node.portalText.trim() === "");
    if (!bare) return [];
    const [wire, second] = wiresByEnd.get(primitivePinId(node.id)) ?? [];
    if (!wire || second) return [];
    // The node itself is one of the things here.
    if (thingsAt.get(pointKey(node.positionNm))! > 1) return [];
    if (
      projection.wires.some(
        (other) =>
          other !== wire && pathTouchesPoint(other.pointsNm, node.positionNm),
      )
    )
      return [];
    return [
      {
        code: "DANGLING_WIRE_END",
        severity: "warning",
        message: "One end of this wire goes nowhere. Connect it or delete it",
        anchors: [wireAnchor(wire)],
      },
    ];
  });
}

/** The auto-router could not keep clear of parts and wires (drawn in amber). */
export function checkCrowdedWires(
  projection: DesignerSchematicProjection,
): ErcViolation[] {
  return projection.wires
    .filter((wire) => wire.routeStatus === "colliding")
    .map((wire) => ({
      code: "WIRE_NOT_CLEAR",
      severity: "info",
      message:
        "This wire had no free path and runs over a part or along another wire. Drag it clear",
      anchors: [wireAnchor(wire)],
    }));
}
