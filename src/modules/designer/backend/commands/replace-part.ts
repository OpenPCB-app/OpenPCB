/**
 * `replace_part`: put another library component where a part stands. The part
 * keeps its id, so its PCB placement stays where it is and takes over the new
 * footprint on the next PCB sync. Wires, labels and flags follow the pins the
 * way they do when a part moves; the nets must come out as they were.
 */

import { eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type {
  DesignerDerivedNet,
  DesignerDispatchResult,
  DesignerPin,
  DesignerPlacedPart,
  DesignerReplacePartCommand,
  DesignerSchematicProjection,
  LibraryComponentPlacementDetail,
} from "../../../../sdks";
import { matchPins, pinLabel } from "../../../../shared/domain/pin-match";
import { primitivePinIdOf } from "../../../../shared/schematic-routing/connection-hazards";
import {
  findPortPlace,
  LONGEST_LEAD_NM,
  type PortPlace,
  type PortSymbol,
} from "../../../../shared/schematic-routing/port-place";
import { CircuitChangeRefusal, netPartitionChanged } from "../net-merge-guard";
import { loadSchematicProjection } from "../projection-read";
import { componentNotFound, entityNotFound } from "../results";
import { schematicParts, schematicPins, schematicPrimitives, schematicWires } from "../schema";
import { updateConnectedWireGeometry } from "../wire-geometry";
import {
  buildPins,
  buildSourcingPropertiesJson,
  insertPins,
  normalizeRotationDeg,
} from "./place-part";
import { connectedNets, missingPinNumbers } from "./refresh-footprint";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;
type Point = { x: number; y: number };

interface Swap {
  /** The new component, its pins still where the old ones were. */
  part: DesignerPlacedPart;
  /** Where the new pins belong. */
  pins: DesignerPin[];
  newIdOf: Map<string, string>;
}

function planSwap(
  part: DesignerPlacedPart,
  detail: LibraryComponentPlacementDetail,
  nets: ReadonlyMap<string, DesignerDerivedNet>,
  pinMap: Readonly<Record<string, string>> | undefined,
): Swap | Extract<DesignerDispatchResult, { ok: false }> {
  const pins = buildPins(
    part.id,
    detail,
    part.positionNm,
    normalizeRotationDeg(part.rotationDeg),
    part.mirrored,
  );
  if (pins.length === 0) {
    return {
      ok: false,
      code: "COMPONENT_NOT_WIREABLE",
      componentId: detail.component.id,
      reason: "NO_PINS",
    };
  }
  const { matches, missing, problem } = matchPins(
    part.pins,
    pins,
    (pinId) => nets.get(pinId)?.id ?? null,
    pinMap,
  );
  if (problem || missing.length > 0) {
    const open = missing.map((pin) => `${pinLabel(pin)} on ${nets.get(pin.id)!.name}`);
    return {
      ok: false,
      code: "INVALID_PIN_MAP",
      partId: part.id,
      detail:
        problem ??
        `${detail.component.name} has no matching pin for ${open.join(", ")}; its pins: ${pins.map(pinLabel).join(", ")}`,
    };
  }

  const newIdOf = new Map<string, string>();
  const before = new Map<string, Point>();
  for (const old of part.pins) {
    const match = matches.get(old.id);
    if (!match) continue;
    const { pin, by } = match;
    newIdOf.set(old.id, pin.id);
    if (!before.has(pin.id)) before.set(pin.id, old.worldPositionNm);
    // The mark is about what the pin does, which a number alone does not show.
    if (
      old.electricalIntent &&
      (by !== "number" || pin.name === old.name) &&
      !(old.electricalIntent === "power_source" && pin.electricalType === "no_connect")
    ) {
      pin.electricalIntent = old.electricalIntent;
    }
  }

  // Whether to fit the part and what it is worth belong to this place in the
  // circuit. Part numbers, datasheet and the like belong to the old component.
  const { dnp, valueStructured } = part.propertiesJson;
  const next: DesignerPlacedPart = {
    ...part,
    componentId: detail.component.id,
    symbol: detail.symbol,
    footprint: detail.footprint,
    pins: pins.map((pin) => ({
      ...pin,
      worldPositionNm: before.get(pin.id) ?? pin.worldPositionNm,
    })),
    propertiesJson: {
      ...(JSON.parse(buildSourcingPropertiesJson(detail.component)) as Record<string, string>),
      ...(dnp === undefined ? {} : { dnp }),
      ...(valueStructured === undefined ? {} : { valueStructured }),
    },
  };
  // A schematic without footprints can stay one; pads that exist must fit.
  const hasPads = [part, next].some((item) => item.footprint.preview?.pads.length);
  const connected = new Set(
    part.pins.flatMap((pin) => (nets.has(pin.id) ? [newIdOf.get(pin.id)!] : [])),
  );
  const missingPads = hasPads ? missingPinNumbers(next, detail, connected) : [];
  if (missingPads.length > 0) {
    return {
      ok: false,
      code: "FOOTPRINT_PIN_MISMATCH",
      partId: part.id,
      missingPinNumbers: missingPads,
    };
  }
  return { part: next, pins, newIdOf };
}

/** The schematic with the new pins in it, before anything has moved. */
function withSwaps(
  projection: DesignerSchematicProjection,
  swaps: ReadonlyMap<string, Swap>,
): DesignerSchematicProjection {
  const newIdOf = new Map([...swaps.values()].flatMap((swap) => [...swap.newIdOf]));
  const swappedPins = new Set(
    projection.parts.flatMap((part) =>
      swaps.has(part.id) ? part.pins.map((pin) => pin.id) : [],
    ),
  );
  const renamed = (pinId: string) =>
    swappedPins.has(pinId) ? newIdOf.get(pinId) : pinId;
  const nets = projection.nets.map((net) => ({
    ...net,
    pinIds: [
      ...new Set(net.pinIds.flatMap((pinId) => renamed(pinId) ?? [])),
    ],
  }));
  const placed = new Set(nets.flatMap((net) => net.pinIds));
  for (const swap of swaps.values()) {
    for (const pin of swap.pins) {
      if (placed.has(pin.id)) continue;
      nets.push({ id: pin.id, name: "", pinIds: [pin.id], wireIds: [], labelIds: [], primitiveIds: [] });
    }
  }
  return {
    ...projection,
    parts: projection.parts.map((part) => swaps.get(part.id)?.part ?? part),
    wires: projection.wires.flatMap((wire) => {
      const sourcePinId = renamed(wire.sourcePinId);
      const targetPinId = renamed(wire.targetPinId);
      // Two pins that became one need no wire between them.
      return sourcePinId && targetPinId && sourcePinId !== targetPinId
        ? [{ ...wire, sourcePinId, targetPinId }]
        : [];
    }),
    nets,
  };
}

/**
 * New places for the ports that stand beside a pin which moves, on a lead of
 * their own. Left behind, their leads would run across the new symbol.
 */
function portsBesidePins(
  swapped: DesignerSchematicProjection,
  swaps: ReadonlyMap<string, Swap>,
): Map<string, PortPlace> {
  const wiresOf = new Map<string, DesignerSchematicProjection["wires"]>();
  for (const wire of swapped.wires) {
    for (const id of [wire.sourcePinId, wire.targetPinId]) {
      wiresOf.set(id, [...(wiresOf.get(id) ?? []), wire]);
    }
  }
  const was = new Map(
    [...swaps.values()].flatMap(({ part }) => part.pins.map((pin) => [pin.id, pin.worldPositionNm] as const)),
  );
  const is = new Map(
    [...swaps.values()].flatMap(({ pins }) => pins.map((pin) => [pin.id, pin.worldPositionNm] as const)),
  );
  const beside = swapped.primitives.flatMap((port) => {
    const portPin = primitivePinIdOf(port.id);
    const [lead, ...more] = wiresOf.get(portPin) ?? [];
    if (port.kind === "junction" || !lead || more.length > 0) return [];
    const pinId = lead.sourcePinId === portPin ? lead.targetPinId : lead.sourcePinId;
    const from = was.get(pinId);
    const to = is.get(pinId);
    if (!from || !to || (from.x === to.x && from.y === to.y)) return [];
    const reach = Math.abs(port.positionNm.x - from.x) + Math.abs(port.positionNm.y - from.y);
    return reach <= LONGEST_LEAD_NM ? [{ port, pinId, leadId: lead.id }] : [];
  });
  const going = new Set(beside.flatMap(({ port, leadId }) => [port.id, leadId]));
  // Wires on the swapped pins are drawn anew afterwards and go round the ports.
  let scene: DesignerSchematicProjection = {
    ...swapped,
    parts: swapped.parts.map((part) => {
      const swap = swaps.get(part.id);
      return swap ? { ...swap.part, pins: swap.pins } : part;
    }),
    primitives: swapped.primitives.filter((port) => !going.has(port.id)),
    wires: swapped.wires.filter(
      (wire) => !going.has(wire.id) && !is.has(wire.sourcePinId) && !is.has(wire.targetPinId),
    ),
  };
  const places = new Map<string, PortPlace>();
  for (const { port, pinId } of beside) {
    const own = new Set(swapped.nets.filter((net) => net.pinIds.includes(pinId)).map((net) => net.id));
    const place = findPortPlace(scene, pinId, port as PortSymbol, own);
    if (place) places.set(port.id, place);
    scene = {
      ...scene,
      primitives: [
        ...scene.primitives,
        place ? { ...port, positionNm: place.at, rotationDeg: place.rotationDeg } : port,
      ],
    };
  }
  return places;
}

/**
 * Returns a failure result, or null when every part was replaced. Throws
 * `CircuitChangeRefusal` when the new pins cannot be wired up without changing
 * a net.
 */
export function applyReplaceParts(params: {
  tx: DbClient;
  designId: string;
  timestamp: string;
  projection: DesignerSchematicProjection;
  command: DesignerReplacePartCommand;
  /** The new components, by the id of the part they replace. */
  details: ReadonlyMap<string, LibraryComponentPlacementDetail>;
}): DesignerDispatchResult | null {
  const { tx, designId, timestamp, projection, command, details } = params;
  const nets = connectedNets(projection);
  const swaps = new Map<string, Swap>();
  for (const { partId, componentId, pinMap } of command.replacements) {
    const part = projection.parts.find((item) => item.id === partId);
    if (!part) return entityNotFound(partId, "part");
    const detail = details.get(partId);
    if (!detail) return componentNotFound(componentId);
    const swap = planSwap(part, detail, nets, pinMap);
    if ("ok" in swap) return swap;
    swaps.set(partId, swap);
  }

  const swapped = withSwaps(projection, swaps);
  const nextByPinId = new Map<string, Point>();
  for (const [partId, { part, pins }] of swaps) {
    tx.delete(schematicPins).where(eq(schematicPins.partId, partId)).run();
    tx.update(schematicParts)
      .set({
        componentId: part.componentId,
        symbolSnapshotJson: JSON.stringify(part.symbol),
        footprintSnapshotJson: JSON.stringify(part.footprint),
        propertiesJson: JSON.stringify(part.propertiesJson),
        updatedAt: timestamp,
      })
      .where(eq(schematicParts.id, partId))
      .run();
    insertPins(tx, designId, partId, pins, timestamp);
    for (const pin of pins) nextByPinId.set(pin.id, pin.worldPositionNm);
  }
  const wires = new Map(swapped.wires.map((wire) => [wire.id, wire]));
  for (const { id, sourcePinId, targetPinId } of projection.wires) {
    const wire = wires.get(id);
    if (!wire) {
      tx.delete(schematicWires).where(eq(schematicWires.id, id)).run();
    } else if (wire.sourcePinId !== sourcePinId || wire.targetPinId !== targetPinId) {
      tx.update(schematicWires)
        .set({ sourcePinId: wire.sourcePinId, targetPinId: wire.targetPinId, updatedAt: timestamp })
        .where(eq(schematicWires.id, id))
        .run();
    }
  }
  for (const [id, { at, rotationDeg }] of portsBesidePins(swapped, swaps)) {
    nextByPinId.set(primitivePinIdOf(id), at);
    tx.update(schematicPrimitives)
      .set({ positionXNm: at.x, positionYNm: at.y, rotationDeg, updatedAt: timestamp })
      .where(eq(schematicPrimitives.id, id))
      .run();
  }
  updateConnectedWireGeometry({ tx, nextByPinId, timestamp, projection: swapped });

  const after = loadSchematicProjection(tx, designId);
  if (!after || netPartitionChanged(swapped.nets, after.nets)) {
    throw new CircuitChangeRefusal();
  }
  return null;
}
