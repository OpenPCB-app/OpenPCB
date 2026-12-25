/**
 * Friendly pin/part/net addressing for the AI schematic tools.
 *
 * Lets the model reference pins as "U1.VCC" / "U1.1" / { ref, pin } / raw pin
 * IDs / "primitive:<id>", reference parts as a UUID or a reference designator,
 * and connect a pin to a named net (auto-placing a power/ground/net-portal
 * primitive + short wire). Pure: depends only on the SDK projection type and
 * the shared schematic geometry.
 */

import type {
  DesignerCommandEnvelope,
  DesignerSchematicProjection,
} from "../../../../sdks";
import { findPortPlace, portSymbolFor, withPort } from "../../../../shared/schematic-routing/port-place";

type PrimitiveCommand = Extract<
  DesignerCommandEnvelope["command"],
  { type: "place_gnd_port" | "place_pwr_port" | "place_net_portal" }
>;

export type PinTarget =
  | string
  | { pinId: string }
  | { ref: string; pin: string };
export type WireEndpoint = PinTarget | { net: string };

export type PinResolution =
  | { ok: true; pinId: string }
  | { ok: false; error: string; candidates?: string[] };

export type EndpointResolution =
  | { ok: true; kind: "pin"; pinId: string }
  | { ok: true; kind: "net"; net: string }
  | { ok: false; error: string; candidates?: string[] };

interface ProjectionIndex {
  pinIds: Set<string>;
  /** By exact reference and by lower-case one; "C1" and "c1" may both exist. */
  partsByRef: Map<string, DesignerSchematicProjection["parts"][number]>;
  partById: Map<string, DesignerSchematicProjection["parts"][number]>;
}

export function buildProjectionIndex(
  projection: DesignerSchematicProjection,
): ProjectionIndex {
  const pinIds = new Set<string>();
  const partsByRef = new Map<
    string,
    DesignerSchematicProjection["parts"][number]
  >();
  const partById = new Map<
    string,
    DesignerSchematicProjection["parts"][number]
  >();
  for (const part of projection.parts) {
    partById.set(part.id, part);
    partsByRef.set(part.reference.toLowerCase(), part);
    for (const pin of part.pins) pinIds.add(pin.id);
  }
  for (const part of projection.parts) partsByRef.set(part.reference, part);
  for (const primitive of projection.primitives)
    pinIds.add(`primitive:${primitive.id}`);
  return { pinIds, partsByRef, partById };
}

function findPart(index: ProjectionIndex, ref: string) {
  const wanted = ref.trim();
  return index.partsByRef.get(wanted) ?? index.partsByRef.get(wanted.toLowerCase());
}

/** Strip KiCad overline markup so "~{RST}" / "~RST" ≡ "RST". Deliberately does
 *  NOT touch "/", "#", "\\" — those are meaningful in real pin names. */
function stripOverline(name: string): string {
  return name.replace(/[~{}]/g, "").trim();
}

function resolveRefPin(
  index: ProjectionIndex,
  ref: string,
  pin: string,
): PinResolution {
  const part = findPart(index, ref);
  if (!part) {
    return {
      ok: false,
      error: `No part with reference "${ref}".`,
      candidates: [...index.partById.values()].map((p) => p.reference).sort(),
    };
  }
  const raw = pin.trim();
  if (raw.length === 0) {
    return { ok: false, error: `Empty pin selector on ${part.reference}.` };
  }
  const needle = raw.toLowerCase();
  const candidates = () =>
    part.pins.map((p) => `${p.number ?? "?"} (${p.name})`);

  // 1. Exact pin number (canonical). An exact number is unique by construction;
  //    if it somehow matches >1 pin, fail rather than guess.
  const byNumber = part.pins.filter(
    (p) => (p.number ?? "").toLowerCase() === needle,
  );
  if (byNumber.length === 1) return { ok: true, pinId: byNumber[0]!.id };
  if (byNumber.length > 1) {
    return {
      ok: false,
      error: `Ambiguous pin number "${pin}" on ${part.reference}.`,
      candidates: candidates(),
    };
  }

  // 2. Exact raw name (case-insensitive).
  const byName = part.pins.filter((p) => p.name.toLowerCase() === needle);
  if (byName.length === 1) return { ok: true, pinId: byName[0]!.id };
  if (byName.length > 1) {
    return {
      ok: false,
      error: `Ambiguous pin "${pin}" on ${part.reference} (multiple pins share that name).`,
      candidates: candidates(),
    };
  }

  // 3. KiCad overline alias only: "~{RST}" / "~RST" ≡ "RST". Strip ONLY overline
  //    markup (~ { }); never "/", "#", "\" — those distinguish real pin names
  //    (e.g. "CS#", "D/0") and must not be collapsed.
  const aliasNeedle = stripOverline(needle);
  if (aliasNeedle.length > 0) {
    const byAlias = part.pins.filter(
      (p) => stripOverline(p.name.toLowerCase()) === aliasNeedle,
    );
    if (byAlias.length === 1) return { ok: true, pinId: byAlias[0]!.id };
    if (byAlias.length > 1) {
      return {
        ok: false,
        error: `Ambiguous pin "${pin}" on ${part.reference} (matches multiple pins by overline alias).`,
        candidates: candidates(),
      };
    }
  }

  return {
    ok: false,
    error: `No pin "${pin}" on ${part.reference}.`,
    candidates: candidates(),
  };
}

/** Resolve a pin target to an exact pin ID. */
export function resolvePinTarget(
  projection: DesignerSchematicProjection,
  target: PinTarget,
  index: ProjectionIndex = buildProjectionIndex(projection),
): PinResolution {
  if (target && typeof target === "object") {
    const obj = target as Record<string, unknown>;
    if (typeof obj.pinId === "string") {
      return index.pinIds.has(obj.pinId)
        ? { ok: true, pinId: obj.pinId }
        : { ok: false, error: `Unknown pin ID "${obj.pinId}".` };
    }
    if (typeof obj.ref === "string" && typeof obj.pin === "string") {
      return resolveRefPin(index, obj.ref, obj.pin);
    }
    return {
      ok: false,
      error: "Pin target object must be { ref, pin } or { pinId }.",
    };
  }
  if (typeof target !== "string") {
    return {
      ok: false,
      error: "Pin target must be a string, { ref, pin }, or { pinId }.",
    };
  }
  const raw = target.trim();
  if (raw.length === 0) return { ok: false, error: "Empty pin target." };
  if (index.pinIds.has(raw)) return { ok: true, pinId: raw };
  // Try every dot split so dotted pin names ("U1.GPIO.0") resolve too.
  const matches = new Set<string>();
  let firstError: PinResolution | null = null;
  for (
    let i = raw.indexOf(".");
    i > 0 && i < raw.length - 1;
    i = raw.indexOf(".", i + 1)
  ) {
    const resolved = resolveRefPin(index, raw.slice(0, i), raw.slice(i + 1));
    if (resolved.ok) matches.add(resolved.pinId);
    else if (!firstError) firstError = resolved;
  }
  if (matches.size === 1) return { ok: true, pinId: [...matches][0]! };
  if (matches.size > 1) {
    return {
      ok: false,
      error: `Ambiguous pin target "${raw}" (matches multiple ref.pin splits).`,
    };
  }
  return (
    firstError ?? {
      ok: false,
      error: `Unrecognized pin target "${raw}". Use "REF.PIN" (e.g. "U1.VCC"), { ref, pin }, or a pin ID from designer_get_schematic_connectivity.`,
    }
  );
}

/** Resolve a wire endpoint, which may also be a named net. */
export function resolveWireEndpoint(
  projection: DesignerSchematicProjection,
  endpoint: WireEndpoint,
  index: ProjectionIndex = buildProjectionIndex(projection),
): EndpointResolution {
  if (endpoint && typeof endpoint === "object" && "net" in endpoint) {
    const net = (endpoint as { net: unknown }).net;
    if (typeof net !== "string" || net.trim().length === 0) {
      return { ok: false, error: "Net name must be a non-empty string." };
    }
    return { ok: true, kind: "net", net: net.trim() };
  }
  const pin = resolvePinTarget(projection, endpoint, index);
  return pin.ok
    ? { ok: true, kind: "pin", pinId: pin.pinId }
    : { ok: false, error: pin.error, candidates: pin.candidates };
}

/** Resolve a part target (UUID or reference designator) to a part ID. */
export function resolvePartTarget(
  projection: DesignerSchematicProjection,
  target: string | { partId: string } | { ref: string },
  index: ProjectionIndex = buildProjectionIndex(projection),
):
  | { ok: true; partId: string }
  | { ok: false; error: string; candidates?: string[] } {
  const raw =
    typeof target === "object"
      ? "partId" in target
        ? target.partId
        : target.ref
      : target;
  if (index.partById.has(raw)) return { ok: true, partId: raw };
  const byRef = findPart(index, raw);
  if (byRef) return { ok: true, partId: byRef.id };
  return {
    ok: false,
    error: `No part "${raw}".`,
    candidates: [...index.partById.values()].map((p) => p.reference).sort(),
  };
}

/** Pin or primitive at a wire end, as the user reads it on the sheet. */
function describeWireEnd(
  projection: DesignerSchematicProjection,
  pinId: string,
): string {
  for (const part of projection.parts) {
    const pin = part.pins.find((item) => item.id === pinId);
    if (pin) return `${part.reference}.${pin.number ?? pin.name}`;
  }
  const primitive = projection.primitives.find(
    (item) => `primitive:${item.id}` === pinId,
  );
  return primitive ? describePrimitive(primitive) : "an open end";
}

function describePrimitive(
  primitive: DesignerSchematicProjection["primitives"][number],
): string {
  switch (primitive.kind) {
    case "gnd":
      return "GND port";
    case "pwr":
      return `power port "${primitive.railText}"`;
    case "net_portal":
      return `net portal "${primitive.portalText}"`;
    case "junction":
      return "wire junction";
  }
}

/** Names an existing schematic entity from the design itself, never from what a caller says it is. */
export function describeSchematicEntity(
  projection: DesignerSchematicProjection,
  kind: "part" | "wire" | "label" | "primitive",
  id: string,
): string {
  if (kind === "part") {
    const part = projection.parts.find((item) => item.id === id);
    const detail = part && (part.value || part.symbol.name);
    if (part) return `part ${part.reference}${detail ? ` (${detail})` : ""}`;
  }
  if (kind === "label") {
    const label = projection.labels.find((item) => item.id === id);
    if (label) return `label "${label.text}"`;
  }
  if (kind === "wire") {
    const wire = projection.wires.find((item) => item.id === id);
    const net = projection.nets.find((item) => item.wireIds.includes(id));
    if (wire)
      return `wire ${describeWireEnd(projection, wire.sourcePinId)} to ${describeWireEnd(projection, wire.targetPinId)}${net ? ` on net ${net.name}` : ""}`;
  }
  if (kind === "primitive") {
    const primitive = projection.primitives.find((item) => item.id === id);
    const pinId = `primitive:${id}`;
    const ends = projection.wires.flatMap((wire) =>
      wire.sourcePinId === pinId
        ? [wire.targetPinId]
        : wire.targetPinId === pinId
          ? [wire.sourcePinId]
          : [],
    );
    if (primitive)
      return `${describePrimitive(primitive)}${ends.length ? ` wired to ${ends.map((end) => describeWireEnd(projection, end)).join(", ")}` : ""}`;
  }
  return `${kind} ${id}`;
}

export type NetConnectPlan = {
  /** Command to place the net-defining primitive (run first). */
  primitiveCommand: PrimitiveCommand;
  /** After the primitive is created, wire this pin to `primitive:<createdEntityId>`. */
  sourcePinId: string;
  /** The way from the pin to the port. */
  leadNm: Array<{ x: number; y: number }>;
  /** The schematic with this port and its lead in place: plan the next connection against it. */
  after: DesignerSchematicProjection;
};

/**
 * Plan a "connect this pin to net <name>" operation: place a gnd / pwr / portal
 * primitive offset from the pin along one axis (so the connecting stub is a
 * straight Manhattan segment that ends exactly on the pin) and wire pin →
 * primitive. The primitive's connection pin coincides with its position, so the
 * derived net picks up the pin once the wire is applied.
 */
export function planNetConnect(
  projection: DesignerSchematicProjection,
  sourcePinId: string,
  netName: string,
): { ok: true; plan: NetConnectPlan } | { ok: false; error: string } {
  const ownerPart = projection.parts.find((part) => part.pins.some((pin) => pin.id === sourcePinId));
  if (!ownerPart && !projection.primitives.some((item) => `primitive:${item.id}` === sourcePinId)) {
    return { ok: false, error: `Unknown source pin "${sourcePinId}" for net connect.` };
  }
  const wanted = netName.trim();
  // One name in two spellings is one net, and it keeps the spelling it has.
  const name = projection.nets.find((net) => !net.autoNamed && net.name.toLowerCase() === wanted.toLowerCase())?.name ?? wanted;
  const symbol = portSymbolFor(name);
  const pinLabel = ownerPart ? `${ownerPart.reference}.${ownerPart.pins.find((pin) => pin.id === sourcePinId)?.number ?? "?"}` : sourcePinId;
  const pinNet = projection.nets.find((net) => net.pinIds.includes(sourcePinId));
  if (pinNet && pinNet.autoNamed === false && pinNet.name.toLowerCase() !== name.toLowerCase()) {
    return { ok: false, error: `${pinLabel} is on net ${pinNet.name} already; connecting it to ${name} would short ${pinNet.name} and ${name}. ` +
      `To move the pin, delete its wire to ${pinNet.name} first.` };
  }
  const ownNetIds = new Set(projection.nets.filter((net) => net === pinNet || net.name.toLowerCase() === name.toLowerCase()).map((net) => net.id));
  const place = findPortPlace(projection, sourcePinId, symbol, ownNetIds);
  if (!place) return { ok: false, error: `there is no room for a ${name} port beside ${pinLabel} that keeps clear of other nets. Move the parts around it apart, then connect it again.` };

  const at = { positionNm: place.at, rotationDeg: place.rotationDeg };
  const primitiveCommand: PrimitiveCommand = symbol.kind === "gnd" ? { type: "place_gnd_port", ...at }
    : symbol.kind === "pwr" ? { type: "place_pwr_port", ...at, railText: name } : { type: "place_net_portal", ...at, portalText: name };
  return { ok: true, plan: { sourcePinId, primitiveCommand, leadNm: place.path, after: withPort(projection, sourcePinId, symbol, name, place) } };
}
