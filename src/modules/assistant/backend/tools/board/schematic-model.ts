import { SCHEMATIC_GRID_NM, snapPointNm } from "../../../../../shared/domain/editor-grid";
import { overlappingItems } from "../../../../../shared/schematic-routing/port-extent";
import { SCHEMATIC_LABEL_ATTACH_TOLERANCE_NM, type DesignerDerivedNet, type DesignerLabel, type DesignerPin, type DesignerPlacedPart, type DesignerPrimitive,
  type DesignerSchematicProjection, type ErcAnchor, type ErcReport, type ErcViolation } from "../../../../../sdks/designer";
import { buildProjectionIndex, describeSchematicEntity, resolvePartTarget, resolvePinTarget } from "../schematic-targeting";
import { BoardInputError, mm } from "./board-model";

const MAX_CANDIDATES = 40;
const MAX_PIN_CHANGES = 40;
const MAX_NEW_FINDINGS = 12;
const MAX_PAIRS = 20;

interface Segment { from: { x: number; y: number }; to: { x: number; y: number } }

/** Schematic wires run along X or Y. */
function isOnSegment({ x, y }: { x: number; y: number }, { from, to }: Segment): boolean {
  const near = SCHEMATIC_LABEL_ATTACH_TOLERANCE_NM;
  return x >= Math.min(from.x, to.x) - near && x <= Math.max(from.x, to.x) + near && y >= Math.min(from.y, to.y) - near && y <= Math.max(from.y, to.y) + near;
}

function unknown(error: string, candidates: string[] | undefined): BoardInputError {
  const shown = candidates?.slice(0, MAX_CANDIDATES) ?? [];
  return new BoardInputError(`${error}${shown.length ? ` There is: ${shown.join(", ")}${candidates!.length > shown.length ? ", …" : ""}.` : ""}`);
}

/** One revision of a schematic, addressed by reference designator and pin ("U1.7" or "U1.VDD"). */
export class SchematicModel {
  private readonly index: ReturnType<typeof buildProjectionIndex>;
  private readonly owners = new Map<string, { part: DesignerPlacedPart; pin: DesignerPin }>();
  private readonly nets = new Map<string, string>();

  constructor(readonly schematic: DesignerSchematicProjection) {
    this.index = buildProjectionIndex(schematic);
    for (const part of schematic.parts) for (const pin of part.pins) this.owners.set(pin.id, { part, pin });
    for (const net of schematic.nets) {
      // A pin with nothing on it still gets a net of its own, for drawing only.
      if (net.pinIds.length + net.wireIds.length + net.labelIds.length + net.primitiveIds.length < 2) continue;
      for (const pinId of net.pinIds) this.nets.set(pinId, net.name);
    }
  }

  part(ref: string): DesignerPlacedPart {
    const found = resolvePartTarget(this.schematic, ref, this.index);
    if (!found.ok) throw unknown(found.error, found.candidates);
    return this.index.partById.get(found.partId)!;
  }

  pin(name: string): DesignerPin {
    const found = resolvePinTarget(this.schematic, name, this.index);
    if (!found.ok) throw unknown(found.error, found.candidates);
    const owner = this.owners.get(found.pinId);
    if (!owner) throw new BoardInputError(`${name} is not a pin of a component.`);
    return owner.pin;
  }

  /** Like `pin`, but a name that several pins of the component carry (U1.GND) stands for all of them. */
  pins(name: string): DesignerPin[] {
    const dot = name.indexOf(".");
    const part = dot > 0 ? this.schematic.parts.find((item) => item.reference.toLowerCase() === name.slice(0, dot).trim().toLowerCase()) : undefined;
    const wanted = name.slice(dot + 1).trim().toLowerCase();
    const named = part?.pins.filter((pin) => pin.name?.toLowerCase() === wanted) ?? [];
    return named.length > 1 && !part!.pins.some((pin) => pin.number?.toLowerCase() === wanted) ? named : [this.pin(name)];
  }

  pinName(pinId: string): string {
    const owner = this.owners.get(pinId);
    return owner ? `${owner.part.reference}.${owner.pin.number ?? owner.pin.name}` : pinId;
  }

  /** A component by reference or id, a port or a label by id. */
  item(name: string): { kind: "part"; part: DesignerPlacedPart } | { kind: "port"; port: DesignerPrimitive } | { kind: "label"; label: DesignerLabel } {
    const id = name.trim().replace(/^primitive:/, "");
    const port = this.schematic.primitives.find((item) => item.id === id && item.kind !== "junction");
    if (port) return { kind: "port", port };
    const label = this.schematic.labels.find((item) => item.id === id);
    if (label) return { kind: "label", label };
    return { kind: "part", part: this.part(name) };
  }

  itemName(id: string): string {
    const part = this.index.partById.get(id);
    if (part) return part.reference;
    if (this.owners.has(id)) return this.pinName(id);
    const { primitives, labels } = this.schematic;
    return describeSchematicEntity(this.schematic, labels.some((item) => item.id === id) ? "label" : primitives.some((item) => item.id === id) ? "primitive" : "wire", id);
  }

  /** Where an item is drawn. */
  itemRow(id: string): Record<string, unknown> {
    const part = this.index.partById.get(id);
    const at = (point: { x: number; y: number }) => ({ x_mm: mm(point.x / 1e6), y_mm: mm(point.y / 1e6) });
    if (part) return { item: part.reference, ...at(part.positionNm), rotation_deg: part.rotationDeg, ...(part.mirrored ? { mirrored: true } : {}) };
    const port = this.schematic.primitives.find((item) => item.id === id);
    if (port) return { item: this.itemName(id), ...at(port.positionNm), rotation_deg: port.rotationDeg };
    const label = this.schematic.labels.find((item) => item.id === id);
    return { item: this.itemName(id), ...(label ? at(label.positionNm) : {}) };
  }

  /** Power, ground and net ports with the component each belongs to: the nearest pin it is wired to, or sits on. */
  portOwners(): Array<{ port: DesignerPrimitive; partId: string }> {
    const at = ({ x, y }: { x: number; y: number }) => `${x},${y}`;
    const wired = new Map<string, string[]>();
    for (const { sourcePinId, targetPinId } of this.schematic.wires) {
      for (const [end, other] of [[sourcePinId, targetPinId], [targetPinId, sourcePinId]] as const) {
        if (end.startsWith("primitive:") && this.owners.has(other)) wired.set(end, [...(wired.get(end) ?? []), other]);
      }
    }
    const pinsAt = new Map([...this.owners].map(([pinId, { pin }]) => [at(pin.worldPositionNm), pinId]));
    return this.schematic.primitives.flatMap((port) => {
      if (port.kind === "junction") return [];
      const under = pinsAt.get(at(port.positionNm));
      const pins = [...(wired.get(`primitive:${port.id}`) ?? []), ...(under ? [under] : [])].map((pinId) => this.owners.get(pinId)!);
      const far = ({ pin: { worldPositionNm: { x, y } } }: (typeof pins)[number]) => Math.hypot(x - port.positionNm.x, y - port.positionNm.y);
      const nearest = pins.sort((a, b) => far(a) - far(b))[0];
      return nearest ? [{ port, partId: nearest.part.id }] : [];
    });
  }

  /** By name; the case of the letters does not count, as in the editor. */
  netNamed(name: string): DesignerDerivedNet {
    const wanted = name.trim().toLowerCase();
    const nets = this.schematic.nets.filter((net) => net.wireIds.length || net.labelIds.length || net.primitiveIds.length);
    const found = nets.find((net) => net.name.trim().toLowerCase() === wanted);
    if (!found) throw unknown(`No net ${name} in this schematic.`, nets.map((net) => net.name).sort(byReference));
    return found;
  }

  /** Where a new label names this net and no other: on its longest straight wire, else at one of its pins. */
  labelPlace(net: DesignerDerivedNet): { x: number; y: number } {
    const segmentsOf = (own: boolean) => this.schematic.wires.filter((wire) => net.wireIds.includes(wire.id) === own)
      .flatMap((wire) => wire.pointsNm.slice(1).map((to, index) => ({ from: wire.pointsNm[index]!, to })));
    const length = ({ from, to }: Segment) => Math.abs(from.x - to.x) + Math.abs(from.y - to.y);
    const foreign = segmentsOf(false);
    const isFree = (point: { x: number; y: number }) => !foreign.some((segment) => isOnSegment(point, segment));
    const pins = net.pinIds.flatMap((id) => this.owners.get(id)?.pin.worldPositionNm ?? []);
    const places = segmentsOf(true).sort((a, b) => length(b) - length(a)).flatMap(({ from, to }) =>
      [snapPointNm({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, SCHEMATIC_GRID_NM), from, to].filter((point) => isOnSegment(point, { from, to })));
    const place = [...places, ...pins].find(isFree);
    if (!place) throw new BoardInputError(`${net.name} has no wire or pin where a label would name this net alone.`);
    return place;
  }

  /** Net name of a connected pin, else null. */
  net(pinId: string): string | null { return this.nets.get(pinId) ?? null; }

  /** Pin name to net name, for every connected pin. */
  connections(): Map<string, string> { return new Map([...this.nets].map(([pinId, net]) => [this.pinName(pinId), net])); }

  /** This revision with the references that the same components have in another one, so a rename is no difference between them. */
  withReferencesOf({ index }: SchematicModel): SchematicModel {
    const parts = this.schematic.parts.map((part) => ({ ...part, reference: index.partById.get(part.id)?.reference ?? part.reference }));
    return new SchematicModel({ ...this.schematic, parts });
  }

  /** Reference of the component a finding points at, itself or by one of its pins. */
  ownerOf(anchor: ErcAnchor): string | null {
    if (anchor.kind === "pin") return this.owners.get(anchor.pinId)?.part.reference ?? null;
    return anchor.kind === "part" ? this.index.partById.get(anchor.partId)?.reference ?? null : null;
  }

  /** Where that is on the sheet; nothing for a net, which is in many places. */
  position(anchor: ErcAnchor): { x_mm: number; y_mm: number } | null {
    const at = this.pointOf(anchor);
    return at && { x_mm: mm(at.x / 1e6), y_mm: mm(at.y / 1e6) };
  }

  private pointOf(anchor: ErcAnchor): { x: number; y: number } | null {
    const { wires, labels, primitives } = this.schematic;
    switch (anchor.kind) {
      case "pin": return this.owners.get(anchor.pinId)?.pin.worldPositionNm ?? null;
      case "part": return this.index.partById.get(anchor.partId)?.positionNm ?? null;
      case "wire": return wires.find((wire) => wire.id === anchor.wireId)?.pointsNm[0] ?? null;
      case "label": return labels.find((label) => label.id === anchor.labelId)?.positionNm ?? null;
      case "primitive": return primitives.find((item) => item.id === anchor.primitiveId)?.positionNm ?? null;
      case "net": return null;
    }
  }

  describe(anchor: ErcAnchor): string {
    switch (anchor.kind) {
      case "pin": return `pin ${this.pinName(anchor.pinId)}`;
      case "net": return `net ${this.schematic.nets.find((net) => net.id === anchor.netId)?.name ?? anchor.netId}`;
      case "part": return describeSchematicEntity(this.schematic, "part", anchor.partId);
      case "wire": return describeSchematicEntity(this.schematic, "wire", anchor.wireId);
      case "label": return describeSchematicEntity(this.schematic, "label", anchor.labelId);
      case "primitive": return describeSchematicEntity(this.schematic, "primitive", anchor.primitiveId);
    }
  }
}

export const byReference = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** What is drawn over something else after an edit, and how much of that is new. */
export function overlapReport(before: SchematicModel, after: SchematicModel): Record<string, unknown> {
  const known = new Set(overlappingItems(before.schematic).map((pair) => pair.join(" ")));
  const pairs = overlappingItems(after.schematic);
  const fresh = pairs.filter((pair) => !known.has(pair.join(" ")));
  return { ...(fresh.length ? { new_overlaps: fresh.slice(0, MAX_PAIRS).map((pair) => pair.map((id) => after.itemName(id))) } : {}), overlaps: pairs.length };
}

/** What an edit did to the circuit: components, and the net of every pin. Pins in `asked` are reported by the caller. */
export function circuitDelta(before: SchematicModel, after: SchematicModel, asked?: ReadonlySet<string>): Record<string, unknown> {
  const refs = (model: SchematicModel) => new Set(model.schematic.parts.map((part) => part.reference));
  const known = before.withReferencesOf(after);
  const renamed = before.schematic.parts.flatMap((part, index) => part.reference === known.schematic.parts[index]!.reference ? [] : [`${part.reference} is now ${known.schematic.parts[index]!.reference}`]);
  const [hadRefs, hasRefs] = [refs(known), refs(after)];
  const added = [...hasRefs].filter((ref) => !hadRefs.has(ref)).sort(byReference);
  const removed = [...hadRefs].filter((ref) => !hasRefs.has(ref)).sort(byReference);
  const [was, is] = [known.connections(), after.connections()];
  const pins = [...new Set([...was.keys(), ...is.keys()])].filter((pin) => was.get(pin) !== is.get(pin) && !asked?.has(pin)).sort(byReference);
  return {
    ...(added.length ? { components_added: added.slice(0, MAX_CANDIDATES) } : {}), ...(removed.length ? { components_removed: removed.slice(0, MAX_CANDIDATES) } : {}),
    ...(renamed.length ? { components_renamed: renamed.slice(0, MAX_CANDIDATES) } : {}),
    ...(asked && !pins.length ? {} : { pins_with_another_net: pins.slice(0, MAX_PIN_CHANGES).map((pin) => ({ pin, net_before: was.get(pin) ?? null, net: is.get(pin) ?? null })) }),
    ...(pins.length > MAX_PIN_CHANGES ? { more_pins_with_another_net: pins.length - MAX_PIN_CHANGES } : {}),
  };
}

function findingRow(model: SchematicModel, violation: ErcViolation): Record<string, unknown> {
  return { rule: violation.code, severity: violation.severity, at: violation.anchors.map((anchor) => model.describe(anchor)), message: violation.message };
}

/** Findings are compared by rule and names, so a replaced pin with the same problem is not a new one. */
export function ercDelta(before: SchematicModel, after: SchematicModel, was: ErcReport, is: ErcReport): Record<string, unknown> {
  const keyed = (model: SchematicModel, report: ErcReport) =>
    new Map(report.violations.map((item) => [JSON.stringify([item.code, item.anchors.map((anchor) => model.describe(anchor)).sort()]), item]));
  const known = before.withReferencesOf(after);
  const [had, has] = [keyed(known, was), keyed(after, is)];
  const added = [...has].filter(([key]) => !had.has(key)).map(([, item]) => item);
  const fixed = [...had].filter(([key]) => !has.has(key)).map(([, item]) => item);
  return {
    errors: is.summary.errors, warnings: is.summary.warnings, errors_before: was.summary.errors, warnings_before: was.summary.warnings,
    ...(added.length ? { new_findings: added.slice(0, MAX_NEW_FINDINGS).map((item) => findingRow(after, item)) } : {}),
    ...(added.length > MAX_NEW_FINDINGS ? { more_new_findings: added.length - MAX_NEW_FINDINGS } : {}),
    ...(fixed.length ? { fixed_findings: fixed.slice(0, MAX_NEW_FINDINGS).map((item) => ({ rule: item.code, at: item.anchors.map((anchor) => known.describe(anchor)) })) } : {}),
    ...(fixed.length > MAX_NEW_FINDINGS ? { more_fixed_findings: fixed.length - MAX_NEW_FINDINGS } : {}),
  };
}

/** For edits that change the drawing or a name only: the same pins, ports and labels are together before and after. */
export function assertSameCircuit(circuit: SchematicModel, after: readonly DesignerDerivedNet[], advice: string): void {
  const known = new Set(circuit.schematic.nets.flatMap((net) => [...net.pinIds, ...net.primitiveIds, ...net.labelIds]));
  const keys = (nets: readonly DesignerDerivedNet[]) => new Map(nets.flatMap((net) => {
    const members = [...net.pinIds, ...net.primitiveIds, ...net.labelIds].filter((id) => known.has(id)).sort();
    return members.map((id) => [id, { key: members.join(" "), name: net.name, members }] as const);
  }));
  const [was, is] = [keys(circuit.schematic.nets), keys(after)];
  const changed = [...is].filter(([id, net]) => was.get(id)?.key !== net.key);
  if (!changed.length) return;
  const joined = new Set<string>();
  const left = new Set<string>();
  for (const [id, net] of changed) {
    const before = was.get(id);
    const others = net.members.filter((other) => was.get(other)?.key !== before?.key);
    if (others.length) joined.add([...new Set(net.members.map((member) => was.get(member)?.name ?? member))].sort(byReference).join(" with "));
    else left.add(`${circuit.itemName(id)} from ${before?.name ?? "its net"}`);
  }
  const reasons = [joined.size ? `join ${[...joined].slice(0, 6).join(", ")}` : "", left.size ? `take ${[...left].slice(0, 12).join(", ")}` : ""].filter(Boolean);
  throw new BoardInputError(`This would ${reasons.join(" and ")}, because wires or pins meet at the new places. ${advice}`);
}
