import { copperLayersForCount, type DesignerPcbProjection, type PcbCopperLayerId, type PcbNetClass,
  type PcbPlacedPart, type PcbPointMm } from "../../../../../sdks/designer";
import { resolveNetClassId } from "../../../../../shared/pcb-areas/net-class-resolver";
import { boardCopperRecords } from "../../../../../shared/pcb-connectivity/board-connectivity";
import type { PadCopperRecord } from "../../../../../shared/pcb-connectivity/copper-records";
import { ringsOverlapPositiveArea } from "../../../../../shared/pcb-geometry/area-overlap";
import { buildBoardRegion, polygonInsideRegion, regionContainsPoint } from "../../../../../shared/pcb-geometry/board-region";
import { computeOutlineBboxMm } from "../../../../../shared/pcb-geometry/outline-geometry";
import { placedCourtyardCornersMm, type CourtyardBoxMm } from "../../../../../shared/pcb-geometry/courtyard-box";
import { placementKeepoutExtentMm } from "../../../../../shared/pcb-geometry/placement-extent";

/** An argument that does not fit this board. The message goes to the agent as it is. */
export class BoardInputError extends Error {}

export type Side = "top" | "bottom";
export interface Box { minX: number; minY: number; maxX: number; maxY: number }

export interface BoardPad {
  /** "U1.3", or "pad:<id>" for a free pad. */
  name: string;
  /** Reference designator, or null for a free pad. */
  ref: string | null;
  number: string;
  netId: string | null;
  net: string | null;
  centerMm: PcbPointMm;
  layers: PcbCopperLayerId[];
  record: PadCopperRecord;
}

const MAX_SUGGESTIONS = 8;

/** Millimetres to 0.1 µm: finer digits only cost the reader tokens. */
export function mm(value: number): number {
  const rounded = Math.round(value * 1e4) / 1e4;
  return rounded === 0 ? 0 : rounded;
}

export function xy(point: PcbPointMm): [number, number] {
  return [mm(point.x), mm(point.y)];
}

/** A point in a sentence. */
export const at = (point: PcbPointMm): string => `[${xy(point).join(", ")}]`;

/** The size of a pad along x and y; for one that stands at an angle, the size before that turn. */
export function padSize({ record }: BoardPad): Record<string, unknown> {
  const size = [mm(record.widthMm), mm(record.heightMm)];
  const turn = mm(((record.rotationDeg % 180) + 180) % 180);
  if (turn === 0 || turn === 180) return { size_mm: size };
  return turn === 90 ? { size_mm: size.reverse() } : { size_before_rotation_mm: size, rotation_deg: mm(record.rotationDeg) };
}

/** A list a reader can take in, and how much it leaves out. */
export function listed<T>(items: T[], max: number): Array<T | string> {
  return items.length > max ? [...items.slice(0, max), `… ${items.length - max} more`] : items;
}

const CIRCLE_CORNERS = 64;

/** A circle as the polygon that zones and keepouts are stored as. No side cuts into the circle; the corners reach 0.12 % beyond it. */
export function circleAround(center: PcbPointMm, radiusMm: number): PcbPointMm[] {
  const reach = radiusMm / Math.cos(Math.PI / CIRCLE_CORNERS);
  return Array.from({ length: CIRCLE_CORNERS }, (_, index) => {
    const angle = (2 * index + 1) * Math.PI / CIRCLE_CORNERS;
    return { x: center.x + reach * Math.cos(angle), y: center.y + reach * Math.sin(angle) };
  });
}

/** The circle that `circleAround` was asked for; null for any other polygon. */
export function circleOf(points: readonly PcbPointMm[]): { center: PcbPointMm; radiusMm: number } | null {
  if (points.length !== CIRCLE_CORNERS) return null;
  const { minX, minY, maxX, maxY } = boxOf(points);
  const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  const reaches = points.map((point) => Math.hypot(point.x - center.x, point.y - center.y));
  return Math.max(...reaches) - Math.min(...reaches) < 1e-4 ? { center, radiusMm: Math.max(...reaches) * Math.cos(Math.PI / CIRCLE_CORNERS) } : null;
}

export function boxOf(points: readonly PcbPointMm[]): Box {
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const { x, y } of points) {
    box.minX = Math.min(box.minX, x); box.minY = Math.min(box.minY, y);
    box.maxX = Math.max(box.maxX, x); box.maxY = Math.max(box.maxY, y);
  }
  return box;
}

export function boxesOverlap(a: Box, b: Box, gap = 0): boolean {
  return a.minX < b.maxX + gap && b.minX < a.maxX + gap && a.minY < b.maxY + gap && b.minY < a.maxY + gap;
}

function wildcard(pattern: string): RegExp {
  return new RegExp(`^${pattern.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
}

export function suggest(wanted: string, names: Iterable<string>, instead = "This board has"): string {
  const key = wanted.toLowerCase();
  const all = [...names];
  const near = !key ? [] : all.filter((name) => name.toLowerCase().includes(key) || key.includes(name.toLowerCase()));
  const shown = (near.length ? near : all).slice(0, MAX_SUGGESTIONS);
  return shown.length ? ` ${near.length ? "Did you mean" : instead}: ${shown.join(", ")}${(near.length || all.length) > shown.length ? ", …" : ""}${near.length ? "?" : "."}` : "";
}

/** Copper can outlive its net; the id of such a net says nothing to anybody. */
export const GONE_NET = "a net that no longer exists";

/**
 * One revision of a board, addressed the way an engineer speaks about it: by reference designator, pad
 * ("U1.3") and net name. Every tool resolves names here, so an unknown one always fails the same way.
 */
export class BoardModel {
  readonly layers: readonly PcbCopperLayerId[];
  readonly box: Box;
  private padList: BoardPad[] | null = null;
  private readonly placements = new Map<string, PcbPlacedPart[]>();
  private readonly byPlacementId = new Map<string, PcbPlacedPart>();
  private readonly netIds = new Map<string, string[]>();
  private readonly extents = new Map<string, Box | null>();
  private regionValue: ReturnType<typeof buildBoardRegion> | null = null;

  /** `courtyards`: see `DesignerSDK.getCourtyardBoxes`. */
  constructor(readonly pcb: DesignerPcbProjection, readonly courtyards: Readonly<Record<string, CourtyardBoxMm>>) {
    this.layers = copperLayersForCount(pcb.board.layerCount);
    const outline = computeOutlineBboxMm(pcb.board.outline);
    this.box = { minX: outline.centerMm.x - outline.widthMm / 2, minY: outline.centerMm.y - outline.heightMm / 2,
      maxX: outline.centerMm.x + outline.widthMm / 2, maxY: outline.centerMm.y + outline.heightMm / 2 };
    for (const placement of pcb.placements) {
      const key = placement.reference.toLowerCase();
      this.placements.set(key, [...(this.placements.get(key) ?? []), placement]);
      this.byPlacementId.set(placement.id, placement);
    }
    for (const [id, name] of Object.entries(pcb.netNames)) {
      const key = name.toLowerCase();
      this.netIds.set(key, [...(this.netIds.get(key) ?? []), id]);
    }
  }

  get region(): ReturnType<typeof buildBoardRegion> {
    return this.regionValue ??= buildBoardRegion(this.pcb.board.outline, this.pcb.board.cutouts ?? []);
  }

  placement(ref: string): PcbPlacedPart {
    if (!ref.trim()) throw new BoardInputError(`A component name is empty.${suggest("", this.pcb.placements.map((item) => item.reference))}`);
    const direct = this.byPlacementId.get(ref);
    if (direct) return direct;
    const all = this.placements.get(ref.trim().toLowerCase()) ?? [];
    const exact = all.filter((item) => item.reference === ref.trim());
    const found = exact.length ? exact : all;
    if (found.length > 1) {
      throw new BoardInputError(`${ref} is not unique: ${found.length} placements carry it. Use a placement id: ${found.map((item) => item.id).join(", ")}.`);
    }
    if (!found[0]) throw new BoardInputError(`No component ${ref} on this board.${suggest(ref, this.pcb.placements.map((item) => item.reference))}`);
    return found[0];
  }

  /** References with * and ?, e.g. "R*". At least one component must match. */
  placementsMatching(pattern: string): PcbPlacedPart[] {
    if (!/[*?]/.test(pattern)) return [this.placement(pattern)];
    const expression = wildcard(pattern);
    const found = this.pcb.placements.filter((item) => expression.test(item.reference));
    if (!found.length) throw new BoardInputError(`No component matches ${pattern}.${suggest(pattern.replace(/[*?]/g, ""), this.pcb.placements.map((item) => item.reference))}`);
    return found;
  }

  ref(placementId: string): string { return this.byPlacementId.get(placementId)?.reference ?? placementId; }
  netName(netId: string | null | undefined): string | null { return netId ? this.pcb.netNames[netId] ?? GONE_NET : null; }

  /** By name, or by id. The case of the letters counts only where two names differ in nothing else. */
  netId(name: string): string {
    if (!name.trim()) throw new BoardInputError(`A net name is empty.${suggest("", Object.values(this.pcb.netNames))}`);
    const all = this.netIds.get(name.trim().toLowerCase()) ?? (name in this.pcb.netNames ? [name] : []);
    const id = all.length > 1 ? all.find((item) => this.pcb.netNames[item] === name.trim()) : all[0];
    if (!id && all.length) throw new BoardInputError(`${name} is not unique: this design has the nets ${all.map((item) => this.netName(item)).join(", ")}.`);
    if (!id) throw new BoardInputError(`No net ${name} in this design.${suggest(name, Object.values(this.pcb.netNames))}`);
    return id;
  }

  /** Net names with * and ?, e.g. "USB_*". At least one net must match. A net that is really called "CS*" is meant itself. */
  netsMatching(pattern: string): string[] {
    if (!/[*?]/.test(pattern) || this.netIds.has(pattern.trim().toLowerCase())) return [this.netId(pattern)];
    const expression = wildcard(pattern);
    const ids = Object.entries(this.pcb.netNames).filter(([, name]) => expression.test(name)).map(([id]) => id);
    if (!ids.length) throw new BoardInputError(`No net matches ${pattern}.${suggest(pattern.replace(/[*?]/g, ""), Object.values(this.pcb.netNames))}`);
    return ids;
  }

  netClass(netId: string | null): PcbNetClass {
    const { netClasses, perNetClassAssignments } = this.pcb.board;
    const id = resolveNetClassId(this.netName(netId) ?? "", netClasses, perNetClassAssignments, netId);
    return netClasses.find((item) => item.id === id) ?? netClasses[0]!;
  }

  layer(name: string): PcbCopperLayerId {
    const wanted = name.trim().toLowerCase();
    const alias = wanted === "top" ? this.layers[0] : wanted === "bottom" ? this.layers.at(-1) : undefined;
    const found = alias ?? this.layers.find((layer) => layer.toLowerCase() === wanted);
    if (!found) throw new BoardInputError(`This board has no copper layer ${name}. It has ${this.layers.join(", ")}.`);
    return found;
  }

  get pads(): BoardPad[] {
    if (this.padList) return this.padList;
    const { pcb } = this;
    const { pads } = boardCopperRecords({ layerCount: pcb.board.layerCount, placements: pcb.placements,
      padNetIds: new Map(Object.entries(pcb.padNets ?? {})), freePads: pcb.freePads, traces: [], vias: [] });
    return this.padList = pads.map((record) => {
      const ref = record.anchor.kind === "pad" ? this.ref(record.anchor.placementId) : null;
      const number = record.anchor.kind === "pad" ? record.anchor.padNumber : record.anchor.freePadId;
      return { name: ref === null ? `pad:${number}` : `${ref}.${number}`, ref, number, netId: record.netId,
        net: this.netName(record.netId), centerMm: record.center, layers: record.resolvedLayers, record };
    });
  }

  padsOf(placementId: string): BoardPad[] {
    return this.pads.filter(({ record }) => record.anchor.kind === "pad" && record.anchor.placementId === placementId);
  }

  /** "U1.3". A pin can own several copper shapes; the first is the one the footprint lists first. */
  pad(name: string): BoardPad {
    const wanted = name.trim().toLowerCase();
    const found = this.pads.find((pad) => pad.name === name.trim()) ?? this.pads.find((pad) => pad.name.toLowerCase() === wanted);
    if (found) return found;
    const dot = name.lastIndexOf(".");
    if (dot <= 0) throw new BoardInputError(`"${name}" is not a pad. Write reference.pad, e.g. U1.3.`);
    const placement = this.placement(name.slice(0, dot));
    const numbers = this.padsOf(placement.id).map((pad) => pad.number);
    throw new BoardInputError(`${placement.reference} has no pad ${name.slice(dot + 1)}. ` +
      (numbers.length ? `Its pads are ${[...new Set(numbers)].slice(0, 40).join(", ")}.` : "It has no footprint pads."));
  }

  /** The area a part of this board occupies (courtyard, else body and pads); null when its footprint says nothing. */
  courtyard(placement: PcbPlacedPart): PcbPointMm[] | null {
    const box = this.courtyards[placement.id];
    if (box) return placedCourtyardCornersMm(box, placement);
    return placementKeepoutExtentMm(placement, this.padsOf(placement.id).map((pad) => pad.record.ring));
  }

  /** The box around `courtyard`, which is larger than a round or turned part. */
  extent(placement: PcbPlacedPart): Box | null {
    const known = this.extents.get(placement.id);
    if (known !== undefined) return known;
    const ring = this.courtyard(placement);
    const box = ring ? boxOf(ring) : null;
    this.extents.set(placement.id, box);
    return box;
  }

  /** Whether all of the area it occupies lies on the board; its origin when the footprint is empty. */
  isInside(placement: PcbPlacedPart): boolean {
    const ring = this.courtyard(placement);
    return ring ? polygonInsideRegion(this.region, ring) : regionContainsPoint(this.region, placement.positionMm);
  }

  /** Whether none of that area lies on the board. */
  isOutside(placement: PcbPlacedPart): boolean {
    const ring = this.courtyard(placement);
    return ring ? !ringsOverlapPositiveArea(ring, this.region.outer) : !regionContainsPoint(this.region, placement.positionMm);
  }

  side(placement: PcbPlacedPart): Side { return placement.layer === "B.Cu" ? "bottom" : "top"; }
  isThroughHole(placement: PcbPlacedPart): boolean { return this.padsOf(placement.id).some((pad) => pad.record.drillMm > 0); }
}

/** A corner pair in any order, as the tools take areas. */
export function areaBox(area: unknown): Box | null {
  if (area === undefined || area === null) return null;
  const { x1_mm: x1, y1_mm: y1, x2_mm: x2, y2_mm: y2 } = area as Record<string, number>;
  if (![x1, y1, x2, y2].every(Number.isFinite)) throw new BoardInputError("area needs x1_mm, y1_mm, x2_mm and y2_mm.");
  return { minX: Math.min(x1!, x2!), minY: Math.min(y1!, y2!), maxX: Math.max(x1!, x2!), maxY: Math.max(y1!, y2!) };
}
