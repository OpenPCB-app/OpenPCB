/**
 * Apply deterministic auto-arrange to a whole schematic.
 *
 * Drives the pure layout engine from the live projection, repositions every
 * part whose computed slot moved, re-anchors its pins, then re-routes ALL wires
 * with the obstacle-aware router (sequentially, so each wire avoids the others'
 * freshly-routed geometry). Mutations happen on the passed transaction; the
 * store captures the before/after projection diff as a single undo step.
 *
 * Arranging redraws a circuit and must never change it. Things that connected
 * by touching (a pin on a wire, a flag on a pin) get a wire once they are pulled
 * apart, labels follow the wire or pin they name, and the nets are compared at
 * the end: any difference throws, which rolls the whole command back.
 */
import { eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type {
  DesignerPin,
  DesignerSchematicProjection,
} from "../../../../sdks/designer/types";
import {
  normalizeRotationDeg,
  recomputePinWorldPositions,
} from "../commands/place-part";
import { loadSchematicProjection } from "../projection-read";
import { deriveNetsAndJunctions } from "../projection-world";
import {
  chebyshevDistance,
  primitivePinIdOf,
} from "../../../../shared/schematic-routing/connection-hazards";
import {
  followLabels,
  labelAttachments,
} from "../../../../shared/schematic-routing/label-anchors";
import { overlappingItems, portBoxNm } from "../../../../shared/schematic-routing/port-extent";
import { findPortPlace, LONGEST_LEAD_NM, portSymbolFor, type PortSymbol } from "../../../../shared/schematic-routing/port-place";
import { SCHEMATIC_GRID_NM, snapPointNm } from "../../../../shared/domain/editor-grid";
import { CircuitChangeRefusal, netPartitionChanged } from "../net-merge-guard";
import { autoRouteWirePointsDetailed } from "../routing/wire-obstacles";
import { moveLabelsTo } from "../wire-geometry";
import {
  schematicParts,
  schematicPins,
  schematicPrimitives,
  schematicWires,
} from "../schema";
import { partBodyExtentNm, type BodyExtentNm } from "./body-extent";
import {
  autoplaceSchematic,
  classifyPartForLayout,
  type AutoplaceInput,
  type AutoplaceNet,
  type AutoplacePart,
} from "./schematic-autoplace";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;
type Point = { x: number; y: number };

/** Owning part id of a real pin (`<partId>:<idx>`); null for primitive/junction pins. */
function pinOwnerPartId(pinId: string): string | null {
  if (pinId.startsWith("primitive:") || pinId.startsWith("junction:"))
    return null;
  const idx = pinId.indexOf(":");
  return idx > 0 ? pinId.slice(0, idx) : null;
}

type Port = DesignerSchematicProjection["primitives"][number];

/** The ports that will move with each part (see `planPrimitiveMoves`). */
function portsByPart(projection: DesignerSchematicProjection): Map<string, Port[]> {
  const pinAt = pinPositions(projection);
  const ports = new Map<string, Port[]>();
  for (const [port, pinId] of portHomes(projection, pinAt)) {
    const owner = pinOwnerPartId(pinId);
    if (owner) ports.set(owner, [...(ports.get(owner) ?? []), port]);
  }
  return ports;
}

/** Room for a part and the ports at its pins, names included, so that neighbours do not cover them. */
function extentWithPorts(
  part: DesignerSchematicProjection["parts"][number],
  ports: readonly Port[],
): BodyExtentNm {
  const extent = partBodyExtentNm(part);
  for (const box of ports.map(portBoxNm)) {
    extent.halfW = Math.max(extent.halfW, part.positionNm.x - box.minX, box.maxX - part.positionNm.x);
    extent.halfH = Math.max(extent.halfH, part.positionNm.y - box.minY, box.maxY - part.positionNm.y);
  }
  return extent;
}

export function buildAutoplaceInput(
  projection: DesignerSchematicProjection,
  originNm?: Point,
): AutoplaceInput {
  const portsOf = portsByPart(projection);
  const parts: AutoplacePart[] = projection.parts.map((p) => ({
    partId: p.id,
    reference: p.reference,
    role: classifyPartForLayout(p.reference, p.pins.length),
    extent: extentWithPorts(p, portsOf.get(p.id) ?? []),
    pinCount: p.pins.length,
  }));
  const nets: AutoplaceNet[] = projection.nets.map((net) => {
    const seen = new Set<string>();
    const partIds: string[] = [];
    for (const pinId of net.pinIds) {
      const owner = pinOwnerPartId(pinId);
      if (owner && !seen.has(owner)) {
        seen.add(owner);
        partIds.push(owner);
      }
    }
    return {
      netId: net.id,
      name: net.name,
      isPower: portSymbolFor(net.name).kind !== "net_portal",
      partIds,
    };
  });
  return { parts, nets, originNm };
}

/** Build a pin lookup (real pins + primitive connection points) from a projection. */
function buildPinIndex(
  projection: DesignerSchematicProjection,
): Map<string, DesignerPin> {
  const index = new Map<string, DesignerPin>();
  for (const part of projection.parts) {
    for (const pin of part.pins) index.set(pin.id, pin);
  }
  for (const prim of projection.primitives) {
    const id = `primitive:${prim.id}`;
    index.set(id, {
      id,
      originPinKey: id,
      number: null,
      name: prim.kind,
      electricalType: "passive",
      unit: 1,
      localPositionNm: { x: 0, y: 0 },
      worldPositionNm: prim.positionNm,
    });
  }
  return index;
}

/** Reposition parts then re-route every wire. Returns the number of parts moved. */
export function applyAutoArrange(params: {
  tx: DbClient;
  designId: string;
  projection: DesignerSchematicProjection;
  timestamp: string;
  originNm?: Point;
}): number {
  const { tx, designId, timestamp, originNm } = params;
  const projection = withoutStrayPorts(params.projection);
  const { positions } = autoplaceSchematic(
    buildAutoplaceInput(projection, originNm),
  );

  // Pin world positions before the move — used to slide attached flags by the
  // same delta as their pin (so per-pin GND/power flags follow their part).
  const oldPinWorld = pinPositions(projection);
  const newPinWorld = new Map<string, Point>();

  let moved = 0;
  for (const part of projection.parts) {
    const next = positions.get(part.id);
    if (!next) continue;
    if (next.x === part.positionNm.x && next.y === part.positionNm.y) continue;
    moved += 1;
    tx.update(schematicParts)
      .set({ positionXNm: next.x, positionYNm: next.y, updatedAt: timestamp })
      .where(eq(schematicParts.id, part.id))
      .run();
    const pinRows = tx
      .select()
      .from(schematicPins)
      .where(eq(schematicPins.partId, part.id))
      .all();
    const worlds = recomputePinWorldPositions(
      pinRows.map((pin) => ({
        localPositionNm: { x: pin.localXNm, y: pin.localYNm },
      })),
      next,
      normalizeRotationDeg(part.rotationDeg),
      part.mirrored,
    );
    pinRows.forEach((pin, i) => {
      const world = worlds[i];
      if (!world) return;
      newPinWorld.set(pin.id, { x: world.x, y: world.y });
      tx.update(schematicPins)
        .set({ worldXNm: world.x, worldYNm: world.y, updatedAt: timestamp })
        .where(eq(schematicPins.id, pin.id))
        .run();
    });
  }

  const primitiveMoves = planPrimitiveMoves(projection, oldPinWorld, newPinWorld);
  for (const [index, port] of projection.primitives.entries()) {
    const point = primitiveMoves.get(port.id) ?? port.positionNm;
    const before = params.projection.primitives[index]!;
    if (point.x === before.positionNm.x && point.y === before.positionNm.y) continue;
    tx.update(schematicPrimitives)
      .set({
        positionXNm: point.x,
        positionYNm: point.y,
        rotationDeg: port.rotationDeg,
        updatedAt: timestamp,
      })
      .where(eq(schematicPrimitives.id, port.id))
      .run();
  }

  const post = loadSchematicProjection(tx, designId);
  if (!post) return moved;
  const attachments = labelAttachments(params.projection);
  const following = new Set(attachments.map(({ labelId }) => labelId));
  // Wires still lie where they were, so nets derived now would be fiction: the
  // circuit is the one from before the move. Labels that will follow their wire
  // are not in the way of it.
  const scene: DesignerSchematicProjection = {
    ...post,
    nets: projection.nets,
    labels: post.labels.filter((label) => !following.has(label.id)),
  };
  const pinIndex = buildPinIndex(scene);
  const routed = routeAllWires(scene, pinIndex);
  for (const wire of routed) {
    tx.update(schematicWires)
      .set({
        pointsJson: JSON.stringify(wire.pointsNm),
        routeStatus: wire.routeStatus ?? null,
        updatedAt: timestamp,
      })
      .where(eq(schematicWires.id, wire.id))
      .run();
  }

  const labelMoves = followLabels({
    attachments,
    wiresBefore: projection.wires,
    after: { ...scene, wires: routed },
  });
  moveLabelsTo(tx, labelMoves, timestamp);
  const drawn: DesignerSchematicProjection = {
    ...scene,
    wires: routed,
    labels: post.labels.map((label) => ({
      ...label,
      positionNm: labelMoves.get(label.id) ?? label.positionNm,
    })),
  };
  const wires = [...routed];
  for (const { from, to } of brokenContacts(drawn, pinIndex)) {
    const result = autoRouteWirePointsDetailed(drawn, from, to, wires);
    const wire: RoutedWire = {
      id: crypto.randomUUID(),
      sourcePinId: from.id,
      targetPinId: to.id,
      pointsNm: result.points,
      ...(result.clean ? {} : { routeStatus: "colliding" as const }),
    };
    wires.push(wire);
    tx.insert(schematicWires)
      .values({
        id: wire.id,
        designId,
        sourcePinId: wire.sourcePinId,
        targetPinId: wire.targetPinId,
        pointsJson: JSON.stringify(wire.pointsNm),
        routeStatus: wire.routeStatus ?? null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  }

  const after = loadSchematicProjection(tx, designId);
  if (!after || netPartitionChanged(projection.nets, after.nets))
    throw new CircuitChangeRefusal();
  return moved;
}

type RoutedWire = DesignerSchematicProjection["wires"][number];

/** Route every wire from scratch, short ones first (they have the least choice);
 *  each avoids the ones already drawn, and no wire's old path is in the way. */
function routeAllWires(
  scene: DesignerSchematicProjection,
  pinIndex: ReadonlyMap<string, DesignerPin>,
): RoutedWire[] {
  const jobs = scene.wires
    .flatMap((wire) => {
      const from = pinIndex.get(wire.sourcePinId);
      const to = pinIndex.get(wire.targetPinId);
      return from && to
        ? [{ wire, from, to, length: manhattanBetween(from, to) }]
        : [];
    })
    .sort((a, b) => a.length - b.length || a.wire.id.localeCompare(b.wire.id));
  const routed: RoutedWire[] = [];
  for (const { wire, from, to } of jobs) {
    const result = autoRouteWirePointsDetailed(scene, from, to, routed);
    const { routeStatus: _stale, ...rest } = wire;
    routed.push({
      ...rest,
      pointsNm: result.points,
      ...(result.clean ? {} : { routeStatus: "colliding" as const }),
    });
  }
  return routed;
}

function manhattanBetween(a: DesignerPin, b: DesignerPin): number {
  return (
    Math.abs(a.worldPositionNm.x - b.worldPositionNm.x) +
    Math.abs(a.worldPositionNm.y - b.worldPositionNm.y)
  );
}

/**
 * Pairs to wire up because a net fell apart: its members touched before the
 * move (pin on pin, pin or flag on a wire) and no longer do.
 */
function brokenContacts(
  /** The new drawing, with `nets` still describing the circuit it must be. */
  drawn: DesignerSchematicProjection,
  pinIndex: ReadonlyMap<string, DesignerPin>,
): Array<{ from: DesignerPin; to: DesignerPin }> {
  const now = deriveNetsAndJunctions(
    drawn.parts,
    drawn.wires,
    drawn.labels,
    drawn.primitives,
  );
  const endpointsOf = (net: DesignerSchematicProjection["nets"][number]) => [
    ...net.pinIds,
    ...net.primitiveIds.map(primitivePinIdOf),
  ];
  const netNow = new Map<string, string>();
  for (const net of now.nets)
    for (const id of endpointsOf(net)) netNow.set(id, net.id);
  const pairs: Array<{ from: DesignerPin; to: DesignerPin }> = [];
  for (const net of drawn.nets) {
    const pieces = new Map<string, DesignerPin[]>();
    for (const id of endpointsOf(net)) {
      const pin = pinIndex.get(id);
      const piece = netNow.get(id);
      if (!pin || piece === undefined) continue;
      pieces.set(piece, [...(pieces.get(piece) ?? []), pin]);
    }
    const [first, ...rest] = pieces.values();
    if (!first) continue;
    const joined = [...first];
    for (const piece of rest) {
      let best: { from: DesignerPin; to: DesignerPin; length: number } | null =
        null;
      for (const from of joined)
        for (const to of piece) {
          const length = manhattanBetween(from, to);
          if (length > 0 && (!best || length < best.length))
            best = { from, to, length };
        }
      if (best) pairs.push({ from: best.from, to: best.to });
      joined.push(...piece);
    }
  }
  return pairs;
}

function pinPositions(projection: DesignerSchematicProjection): Map<string, Point> {
  return new Map(
    projection.parts.flatMap((part) =>
      part.pins.map((pin) => [pin.id, { ...pin.worldPositionNm }] as const),
    ),
  );
}

function wiredTo(projection: DesignerSchematicProjection): Map<string, string[]> {
  const neighbours = new Map<string, string[]>();
  for (const { sourcePinId, targetPinId } of projection.wires) {
    neighbours.set(sourcePinId, [
      ...(neighbours.get(sourcePinId) ?? []),
      targetPinId,
    ]);
    neighbours.set(targetPinId, [
      ...(neighbours.get(targetPinId) ?? []),
      sourcePinId,
    ]);
  }
  return neighbours;
}

/** The part pin each port belongs to: the one it is wired to, maybe over a junction, else the one it sits on. */
function portHomes(
  projection: DesignerSchematicProjection,
  pinAt: ReadonlyMap<string, Point>,
): Array<[Port, string]> {
  const neighbours = wiredTo(projection);
  const junctions = new Set(
    projection.primitives.filter((item) => item.kind === "junction").map((item) => primitivePinIdOf(item.id)),
  );
  const wiredPin = (start: string): string | undefined => {
    const seen = new Set([start]);
    for (const id of seen) {
      if (pinAt.has(id)) return id;
      if (id === start || junctions.has(id)) for (const next of neighbours.get(id) ?? []) seen.add(next);
    }
    return undefined;
  };
  return projection.primitives.flatMap((port): Array<[Port, string]> => {
    if (port.kind === "junction") return [];
    const pinId =
      wiredPin(primitivePinIdOf(port.id)) ??
      [...pinAt].find(
        ([, at]) => at.x === port.positionNm.x && at.y === port.positionNm.y,
      )?.[0];
    return pinId ? [[port, pinId]] : [];
  });
}

/**
 * The drawing with every stray port back beside its pin. A port keeps its place
 * while it is clear and within reach of the pin; one that was left behind, or dragged off,
 * would pull a wire across the sheet and make its part take up all that room.
 */
function withoutStrayPorts(projection: DesignerSchematicProjection): DesignerSchematicProjection {
  const pinAt = pinPositions(projection);
  const homes = portHomes(projection, pinAt);
  const covered = new Set(overlappingItems(projection).flat());
  const strays = homes.filter(([port, pinId]) => {
    const pin = pinAt.get(pinId)!;
    return covered.has(port.id) || Math.abs(port.positionNm.x - pin.x) + Math.abs(port.positionNm.y - pin.y) > LONGEST_LEAD_NM;
  });
  if (strays.length === 0) return projection;
  const strayIds = new Set(strays.map(([port]) => port.id));
  const placed = new Map<string, Port>();
  for (const [port, pinId] of strays) {
    const owner = pinOwnerPartId(pinId);
    // Only what moves with the part can be in the way: all else gets a new place.
    const beside = homes.filter(([item, home]) => pinOwnerPartId(home) === owner && !strayIds.has(item.id)).map(([item]) => item);
    const scene: DesignerSchematicProjection = {
      ...projection,
      parts: projection.parts.filter((part) => part.id === owner),
      primitives: [...beside, ...[...placed.values()].filter((item) => homes.some(([other, home]) => other.id === item.id && pinOwnerPartId(home) === owner))],
      wires: [],
      labels: [],
    };
    const own = new Set(projection.nets.filter((net) => net.pinIds.includes(pinId)).map((net) => net.id));
    const place = findPortPlace(scene, pinId, port as PortSymbol, own);
    if (place) placed.set(port.id, { ...port, positionNm: place.at, rotationDeg: place.rotationDeg });
  }
  return { ...projection, primitives: projection.primitives.map((port) => placed.get(port.id) ?? port) };
}

/**
 * Where ports, flags and junction nodes go. A flag wired to a pin, or sitting on
 * one, keeps its offset from that pin. A junction node has no home of its own:
 * it goes to the middle of what it joins, off every pin and body.
 */
function planPrimitiveMoves(
  projection: DesignerSchematicProjection,
  oldPinWorld: ReadonlyMap<string, Point>,
  newPinWorld: ReadonlyMap<string, Point>,
): Map<string, Point> {
  const moves = new Map<string, Point>();
  const pinAt = (id: string) => newPinWorld.get(id) ?? oldPinWorld.get(id);
  const neighbours = wiredTo(projection);
  for (const [prim, pinId] of portHomes(projection, oldPinWorld)) {
    const from = oldPinWorld.get(pinId);
    const to = newPinWorld.get(pinId);
    if (!from || !to || (from.x === to.x && from.y === to.y)) continue;
    moves.set(prim.id, {
      x: prim.positionNm.x + to.x - from.x,
      y: prim.positionNm.y + to.y - from.y,
    });
  }
  if (newPinWorld.size === 0) return moves;

  const primitiveById = new Map(
    projection.primitives.map((prim) => [primitivePinIdOf(prim.id), prim]),
  );
  const pointOf = (id: string): Point | undefined => {
    const prim = primitiveById.get(id);
    return prim ? (moves.get(prim.id) ?? prim.positionNm) : pinAt(id);
  };
  const taken: Point[] = [
    ...[...oldPinWorld.keys()].flatMap((id) => pinAt(id) ?? []),
    ...projection.primitives
      .filter((prim) => prim.kind !== "junction")
      .map((prim) => moves.get(prim.id) ?? prim.positionNm),
  ];
  const bodies = projection.parts.flatMap((part) => {
    const tips = part.pins.flatMap((pin) => pinAt(pin.id) ?? []);
    if (tips.length === 0) return [];
    const xs = tips.map((tip) => tip.x);
    const ys = tips.map((tip) => tip.y);
    return [
      {
        minX: Math.min(...xs) - SCHEMATIC_GRID_NM,
        maxX: Math.max(...xs) + SCHEMATIC_GRID_NM,
        minY: Math.min(...ys) - SCHEMATIC_GRID_NM,
        maxY: Math.max(...ys) + SCHEMATIC_GRID_NM,
      },
    ];
  });
  const isFree = (point: Point) =>
    taken.every((at) => chebyshevDistance(at, point) >= SCHEMATIC_GRID_NM) &&
    bodies.every(
      (box) =>
        point.x <= box.minX ||
        point.x >= box.maxX ||
        point.y <= box.minY ||
        point.y >= box.maxY,
    );
  for (const prim of projection.primitives) {
    if (prim.kind !== "junction") continue;
    const ends = (neighbours.get(primitivePinIdOf(prim.id)) ?? []).flatMap(
      (id) => pointOf(id) ?? [],
    );
    if (ends.length === 0) continue;
    const spot = nearestFree(
      snapPointNm(
        { x: median(ends.map((p) => p.x)), y: median(ends.map((p) => p.y)) },
        SCHEMATIC_GRID_NM,
      ),
      isFree,
    );
    moves.set(prim.id, spot);
    taken.push(spot);
  }
  return moves;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

/** Closest free grid point to `wanted`, searched in growing square rings. */
function nearestFree(wanted: Point, isFree: (point: Point) => boolean): Point {
  const MAX_RINGS = 40;
  for (let ring = 0; ring <= MAX_RINGS; ring += 1) {
    for (let dx = -ring; dx <= ring; dx += 1) {
      for (let dy = -ring; dy <= ring; dy += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const point = {
          x: wanted.x + dx * SCHEMATIC_GRID_NM,
          y: wanted.y + dy * SCHEMATIC_GRID_NM,
        };
        if (isFree(point)) return point;
      }
    }
  }
  return wanted;
}
