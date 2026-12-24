import type { DesignerPlacedPart } from "../../../../../sdks/designer";
import { listed, mm, xy, type BoardModel } from "./board-model";
import { byReference, type SchematicModel } from "./schematic-model";

type Fields = Record<string, unknown>;

export const MAX_ROWS = 40;
/** Beyond this the nets and the count say more than the ids. */
const MAX_COPPER_IDS = 10;

/** Items that are on both sides but differ, with each value before and after; those with the same change share a row. */
export function changedItems<T extends { id: string }>(was: readonly T[], is: readonly T[], facts: (item: T, side: "was" | "is") => Fields, label: (items: T[]) => Fields): Array<Fields | string> {
  const known = new Map(was.map((item) => [item.id, item]));
  const groups = new Map<string, { items: T[]; change: Fields }>();
  for (const item of is) {
    const old = known.get(item.id);
    if (!old) continue;
    const [from, to] = [facts(old, "was"), facts(item, "is")];
    const change = Object.fromEntries(Object.keys({ ...from, ...to }).filter((key) => JSON.stringify(from[key]) !== JSON.stringify(to[key])).map((key) => [key, { was: from[key] ?? null, is: to[key] ?? null }]));
    if (!Object.keys(change).length) continue;
    const key = JSON.stringify(change);
    const group = groups.get(key) ?? { items: [], change };
    group.items.push(item);
    groups.set(key, group);
  }
  return listed([...groups.values()].map(({ items, change }) => ({ ...label(items), ...change })), MAX_ROWS);
}

export const present = (fields: Record<string, ReadonlyArray<unknown>>): Fields => Object.fromEntries(Object.entries(fields).filter(([, rows]) => rows.length));

/** Tracks and vias whose shape, size, place or net is another one now. */
export function changedCopper(before: BoardModel, after: BoardModel): Fields {
  const label = (items: ReadonlyArray<{ id: string; netId: string | null }>) => ({ ...(items.length > MAX_COPPER_IDS ? {} : { ids: items.map(({ id }) => id) }), count: items.length, nets: [...new Set(items.map(({ netId }) => after.netName(netId) ?? "no net"))] });
  return present({
    changed_tracks: changedItems(before.pcb.traces, after.pcb.traces, (item) => ({ width_mm: mm(item.widthMm), layer: item.layer, path_mm: item.pointsNm.map(({ x, y }) => xy({ x: x / 1e6, y: y / 1e6 })), net: after.netName(item.netId) }), label),
    changed_vias: changedItems(before.pcb.vias, after.pcb.vias, (item) => ({ at_mm: xy(item.centerMm), diameter_mm: mm(item.diameterMm), drill_mm: mm(item.drillMm), protection: item.protection, layers: `${item.fromLayer}-${item.toLayer}`, net: after.netName(item.netId) }), label),
  });
}

/** Parts of the schematic with another name, value or property, or drawn in another place. */
export function changedParts(before: SchematicModel, after: SchematicModel): Fields {
  const properties = (item: DesignerPlacedPart): Fields => ({ ref: item.reference, value: item.value, ...item.propertiesJson });
  const place = (item: DesignerPlacedPart): Fields => ({ at_mm: xy({ x: item.positionNm.x / 1e6, y: item.positionNm.y / 1e6 }), rotation_deg: item.rotationDeg, mirrored: item.mirrored });
  const label = (items: readonly DesignerPlacedPart[]) => ({ refs: listed(items.map((item) => item.reference).sort(byReference), MAX_ROWS) });
  return present({ changed_properties: changedItems(before.schematic.parts, after.schematic.parts, properties, label), moved_in_schematic: changedItems(before.schematic.parts, after.schematic.parts, place, label) });
}
