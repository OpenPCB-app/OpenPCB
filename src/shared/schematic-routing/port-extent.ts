/**
 * The room a schematic port takes on the sheet: its glyph and its name.
 * Connection points decide what a port joins (see `connection-hazards.ts`);
 * this decides only whether the drawing can be read.
 */
import type { DesignerPrimitive, DesignerSchematicProjection } from "../../sdks/designer/types";
import { SCHEMATIC_GRID_NM } from "../domain/editor-grid";
import { PRIMITIVE_LOCAL_BOUNDS_MM } from "../rendering/schematic-port-glyphs";

export interface PortBoxNm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const NM = 1_000_000;
/** Names are drawn 1.27 mm high; a wide capital takes about this much of a line. */
const CHARACTER_MM = 0.95;
const HALF_LINE_MM = 0.8;
/** Where the name starts: left of a net portal, above a power port. */
const PORTAL_NAME_AT_MM = -5;
const POWER_NAME_AT_MM = 3.18;

export type PortOnSheet = Pick<DesignerPrimitive, "kind" | "positionNm" | "rotationDeg"> & {
  railText?: string;
  portalText?: string;
};

export function portBoxNm(port: PortOnSheet): PortBoxNm {
  let { minX, minY, maxX, maxY } = PRIMITIVE_LOCAL_BOUNDS_MM[port.kind];
  if (port.kind === "net_portal") {
    minX = PORTAL_NAME_AT_MM - (port.portalText?.length ?? 0) * CHARACTER_MM;
  } else if (port.kind === "pwr") {
    const half = ((port.railText?.length ?? 0) * CHARACTER_MM) / 2;
    minX = Math.min(minX, -half);
    maxX = Math.max(maxX, half);
    maxY = POWER_NAME_AT_MM + 2 * HALF_LINE_MM;
  }
  const quarter = (((Math.round(port.rotationDeg / 90) % 4) + 4) % 4) as 0 | 1 | 2 | 3;
  const [x1, y1, x2, y2] = (
    [
      [minX, minY, maxX, maxY],
      [-maxY, minX, -minY, maxX],
      [-maxX, -maxY, -minX, -minY],
      [minY, -maxX, maxY, -minX],
    ] as const
  )[quarter];
  return {
    minX: port.positionNm.x + Math.round(x1 * NM),
    minY: port.positionNm.y + Math.round(y1 * NM),
    maxX: port.positionNm.x + Math.round(x2 * NM),
    maxY: port.positionNm.y + Math.round(y2 * NM),
  };
}

/** Text is read from below or from the right: a name that would stand on its head is turned round. */
export function isNameTurnedRound(rotationDeg: number): boolean {
  const quarter = ((Math.round(rotationDeg / 90) % 4) + 4) % 4;
  return quarter === 2 || quarter === 3;
}

type PlacedPart = DesignerSchematicProjection["parts"][number];

/** Box through a part's pin tips, one grid step wide each side where all pins are in line. */
export const partBoxNm = (part: PlacedPart): PortBoxNm | null => pinTipBoxNm(part.pins.map((pin) => pin.worldPositionNm));

export function pinTipBoxNm(tips: readonly { x: number; y: number }[]): PortBoxNm | null {
  if (tips.length === 0) return null;
  const xs = tips.map((tip) => tip.x);
  const ys = tips.map((tip) => tip.y);
  const box = { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
  if (box.minX === box.maxX) {
    box.minX -= SCHEMATIC_GRID_NM;
    box.maxX += SCHEMATIC_GRID_NM;
  }
  if (box.minY === box.maxY) {
    box.minY -= SCHEMATIC_GRID_NM;
    box.maxY += SCHEMATIC_GRID_NM;
  }
  return box;
}

/** Where a part's reference designator stands, usually just above the symbol; null when the symbol shows none. */
function referenceBoxNm(part: PlacedPart): PortBoxNm | null {
  const label = part.symbol?.preview?.labels?.find((item) => item.role === "reference");
  if (!label) return null;
  const at = rotatePoint({ x: label.at.x * (part.mirrored ? -1 : 1) * NM, y: label.at.y * NM }, part.rotationDeg);
  const halfWidth = (part.reference.length * CHARACTER_MM * NM) / 2;
  const x = part.positionNm.x + at.x + (label.anchorX === "left" ? halfWidth : label.anchorX === "right" ? -halfWidth : 0);
  const y = part.positionNm.y + at.y + (label.anchorY.startsWith("bottom") ? HALF_LINE_MM : label.anchorY.startsWith("top") ? -HALF_LINE_MM : 0) * NM;
  return { minX: x - halfWidth, minY: y - HALF_LINE_MM * NM, maxX: x + halfWidth, maxY: y + HALF_LINE_MM * NM };
}

/** By quarter turns, counterclockwise with Y up. */
export function rotatePoint({ x, y }: { x: number; y: number }, degrees: number): { x: number; y: number } {
  switch (((Math.round(degrees / 90) % 4) + 4) % 4) {
    case 1: return { x: -y, y: x };
    case 2: return { x: -x, y: -y };
    case 3: return { x: y, y: -x };
    default: return { x, y };
  }
}

/** Overlapping boxes, and boxes with a common edge: pin tips can meet there, and pins that meet are connected. */
export const boxesMeet = (a: PortBoxNm, b: PortBoxNm): boolean =>
  a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

const overlap = (a: PortBoxNm, b: PortBoxNm) =>
  a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY;

function lineBoxes(points: readonly { x: number; y: number }[]): PortBoxNm[] {
  return points.slice(1).map((to, index) => {
    const from = points[index]!;
    // One nanometre wide, so that a wire through a box counts and one along its edge does not.
    return { minX: Math.min(from.x, to.x), minY: Math.min(from.y, to.y), maxX: Math.max(from.x, to.x) + 1, maxY: Math.max(from.y, to.y) + 1 };
  });
}

/** How many drawn things a new port and the lead to it would cover or cross; 0 = it can be read. */
export function countPortClutter(
  projection: DesignerSchematicProjection,
  port: PortOnSheet,
  lead: readonly { x: number; y: number }[],
): number {
  const own = portBoxNm(port);
  const leads = lineBoxes(lead);
  const covers = (box: PortBoxNm) => overlap(own, box) || leads.some((line) => overlap(line, box));
  const parts = projection.parts.flatMap((part) => [partBoxNm(part), referenceBoxNm(part)]);
  return (
    parts.filter((box) => box !== null && covers(box)).length +
    projection.primitives.filter((item) => item.kind !== "junction" && covers(portBoxNm(item))).length +
    projection.wires.filter((wire) => lineBoxes(wire.pointsNm).some((line) => overlap(own, line))).length
  );
}

/** Components and ports drawn over one another, as pairs of ids. */
export function overlappingItems(projection: DesignerSchematicProjection): Array<[string, string]> {
  const boxes = [
    ...projection.parts.map((part) => ({ id: part.id, box: partBoxNm(part) })),
    ...projection.primitives.filter((item) => item.kind !== "junction").map((item) => ({ id: item.id, box: portBoxNm(item) })),
  ].flatMap(({ id, box }) => (box ? [{ id, box }] : [])).sort((a, b) => a.box.minX - b.box.minX);
  const pairs: Array<[string, string]> = [];
  for (const [index, first] of boxes.entries())
    for (let next = index + 1; next < boxes.length && boxes[next]!.box.minX < first.box.maxX; next += 1)
      if (overlap(first.box, boxes[next]!.box)) pairs.push([first.id, boxes[next]!.id]);
  return pairs;
}
