/**
 * Where a ground, power or net port goes beside the pin it names: straight out
 * from the pin if there is room, else on a longer lead, else to the side. Used
 * for new connections and for ports that lost their place beside the pin.
 */
import type { DesignerPrimitive, DesignerSchematicProjection } from "../../sdks/designer/types";
import { SCHEMATIC_GRID_NM } from "../domain/editor-grid";
import { countPortClutter, rotatePoint } from "./port-extent";
import { routeWireAvoidingNets } from "./wire-obstacles";

type Point = { x: number; y: number };
type UnitDir = { x: -1 | 0 | 1; y: -1 | 0 | 1 };

/** The drawing of a port and the name it gives its net. */
export type PortSymbol = { kind: "gnd" } | { kind: "pwr"; railText: string } | { kind: "net_portal"; portalText: string };

export interface PortPlace {
  at: Point;
  rotationDeg: 0 | 180;
  /** The lead, from the pin to the port. */
  path: Point[];
}

const GROUND_NAME = /^(gnd|ground)$/i;
const POWER_NAME = /^(vcc|vdd|vbat|vbus|vin|vout|agnd|dgnd|vss|vee)$/i;
const POWER_VOLTAGE = /^[+-]?\d+(?:\.\d+)?v\d*$/i; // +5V, +3.3V, 3V3, 5V, 1V8, 0.9V

/**
 * The symbol for a net name: the ground symbol for GND, a supply symbol for a rail
 * (which keeps its own name, so AGND or VSS stay apart from GND), else a net port.
 */
export function portSymbolFor(netName: string): PortSymbol {
  const name = netName.trim();
  if (GROUND_NAME.test(name)) return { kind: "gnd" };
  if (POWER_NAME.test(name) || POWER_VOLTAGE.test(name)) return { kind: "pwr", railText: name };
  return { kind: "net_portal", portalText: name };
}

/** Lead length in grid steps, best first: short, but longer where a neighbour is in the way. */
const LEAD_STEPS = [2, 3, 4, 5, 6, 7, 8, 10, 12];
export const LONGEST_LEAD_NM = LEAD_STEPS.at(-1)! * SCHEMATIC_GRID_NM;

/** Which way an unturned symbol extends from its connection point (Y is up), for a pin without a direction. */
const BASE_OUTWARD: Record<PortSymbol["kind"], UnitDir> = {
  gnd: { x: 0, y: -1 },
  pwr: { x: 0, y: 1 },
  net_portal: { x: -1, y: 0 },
};

type PlacedPart = DesignerSchematicProjection["parts"][number];

const axisOf = ({ x, y }: Point): UnitDir | null =>
  x === 0 && y === 0 ? null : Math.abs(x) >= Math.abs(y) ? { x: x > 0 ? 1 : -1, y: 0 } : { x: 0, y: y > 0 ? 1 : -1 };

/** Away from the body, as the symbol draws the pin; for a symbol without a drawing, the side of the part the pin is on. */
function outwardDir(part: PlacedPart, pin: PlacedPart["pins"][number]): UnitDir | null {
  const isPin = ({ anchor }: { anchor: Point }) =>
    Math.max(Math.abs(anchor.x * 1e6 - pin.localPositionNm.x), Math.abs(anchor.y * 1e6 - pin.localPositionNm.y)) < SCHEMATIC_GRID_NM / 4;
  const drawn = part.symbol?.preview?.pins?.find(isPin);
  const local = drawn && { x: drawn.anchor.x - drawn.bodyEnd.x, y: drawn.anchor.y - drawn.bodyEnd.y };
  return (local && axisOf(rotatePoint({ x: part.mirrored ? -local.x : local.x, y: local.y }, part.rotationDeg))) ??
    axisOf({ x: pin.worldPositionNm.x - part.positionNm.x, y: pin.worldPositionNm.y - part.positionNm.y });
}

/** What is close enough to the pin to matter for a port there: its reach, and the longest names around it. */
const SURROUNDINGS_NM = LONGEST_LEAD_NM + 45_000_000;

function surroundings(projection: DesignerSchematicProjection, at: Point): DesignerSchematicProjection {
  const isNear = (points: readonly Point[]) => {
    const [xs, ys] = [points.map((point) => point.x), points.map((point) => point.y)];
    return Math.min(...xs) <= at.x + SURROUNDINGS_NM && Math.max(...xs) >= at.x - SURROUNDINGS_NM &&
      Math.min(...ys) <= at.y + SURROUNDINGS_NM && Math.max(...ys) >= at.y - SURROUNDINGS_NM;
  };
  return { ...projection,
    parts: projection.parts.filter((part) => isNear([part.positionNm, ...part.pins.map((pin) => pin.worldPositionNm)])),
    wires: projection.wires.filter((wire) => isNear(wire.pointsNm)),
    primitives: projection.primitives.filter((item) => isNear([item.positionNm])),
    labels: projection.labels.filter((label) => isNear([label.positionNm])) };
}

/** True where a port may stand: nothing of another net is at this point. */
function isFree(projection: DesignerSchematicProjection, at: Point, ownNetIds: ReadonlySet<string>): boolean {
  const own = projection.nets.filter((net) => ownNetIds.has(net.id));
  const isOwn = (key: "pinIds" | "wireIds" | "labelIds" | "primitiveIds", id: string) => own.some((net) => net[key].includes(id));
  const near = (point: Point) => Math.max(Math.abs(point.x - at.x), Math.abs(point.y - at.y)) < SCHEMATIC_GRID_NM;
  return !(
    projection.parts.some((part) => part.pins.some((pin) => near(pin.worldPositionNm) && !isOwn("pinIds", pin.id))) ||
    projection.primitives.some((item) => near(item.positionNm) && !isOwn("primitiveIds", item.id)) ||
    projection.labels.some((item) => near(item.positionNm) && !isOwn("labelIds", item.id)) ||
    projection.wires.some((wire) => !isOwn("wireIds", wire.id) && wire.pointsNm.some((point, index) => {
      const next = wire.pointsNm[index + 1] ?? point;
      return near({ x: Math.min(Math.max(at.x, Math.min(point.x, next.x)), Math.max(point.x, next.x)),
        y: Math.min(Math.max(at.y, Math.min(point.y, next.y)), Math.max(point.y, next.y)) });
    }))
  );
}

/** Ground and power symbols stay upright, as on any schematic. A net port points at its pin, with its name on the far side. */
function turnsOf(kind: PortSymbol["kind"], outward: UnitDir): Array<0 | 180> {
  if (kind !== "net_portal" || outward.x === -1) return [0];
  return outward.x === 1 ? [180] : [0, 180];
}

/**
 * The best place for a port at a pin, or null when there is none. Never where the port or its lead would
 * touch another net; and if it can be avoided, not where the port or its name would cover something.
 * `ownNetIds` are the nets the port may touch.
 */
export function findPortPlace(
  sheet: DesignerSchematicProjection, pinId: string, symbol: PortSymbol, ownNetIds: ReadonlySet<string>,
): PortPlace | null {
  const part = sheet.parts.find((item) => item.pins.some((pin) => pin.id === pinId));
  const partPin = part?.pins.find((item) => item.id === pinId);
  const pin = partPin?.worldPositionNm ?? sheet.primitives.find((item) => `primitive:${item.id}` === pinId)?.positionNm;
  if (!pin) return null;
  const projection = surroundings(sheet, pin);
  const outward = (part && partPin && outwardDir(part, partPin)) ?? BASE_OUTWARD[symbol.kind];
  const sideways: UnitDir[] = outward.x === 0 ? [{ x: 1, y: 0 }, { x: -1, y: 0 }] : [{ x: 0, y: 1 }, { x: 0, y: -1 }];
  let best: { place: PortPlace; badness: number } | null = null;
  for (const direction of [outward, ...sideways]) {
    for (const steps of LEAD_STEPS) {
      const at = { x: pin.x + direction.x * steps * SCHEMATIC_GRID_NM, y: pin.y + direction.y * steps * SCHEMATIC_GRID_NM };
      if (!isFree(projection, at, ownNetIds)) continue;
      const route = routeWireAvoidingNets(projection, { source: pin, target: at, sourcePinId: pinId, targetPinId: "primitive:planned" });
      if (route.joinsForeignNet) continue;
      for (const rotationDeg of turnsOf(symbol.kind, outward)) {
        const clutter = countPortClutter(projection, { ...symbol, positionNm: at, rotationDeg }, route.points);
        const badness = 2 * clutter + (route.clean && route.points.length === 2 ? 0 : 1);
        if (!best || badness < best.badness) best = { place: { at, rotationDeg, path: route.points }, badness };
        if (badness === 0) return best.place;
      }
    }
  }
  return best?.place ?? null;
}

type Net = DesignerSchematicProjection["nets"][number];

/** The nets as they will be once those in `isJoined` are one, with `added` on it. A name given by hand wins. */
function joinedNets(
  projection: DesignerSchematicProjection, isJoined: (net: Net) => boolean, added: Pick<Net, "pinIds" | "wireIds" | "primitiveIds">, name?: string,
): Net[] {
  const joined = projection.nets.filter(isJoined);
  const first = joined.find((net) => !net.autoNamed) ?? joined[0];
  const all = (key: "pinIds" | "wireIds" | "labelIds" | "primitiveIds") => joined.flatMap((net) => net[key]);
  const net = { ...first, id: first?.id ?? `planned:${name ?? added.wireIds[0]}`, name: first && !first.autoNamed ? first.name : name ?? first?.name ?? "",
    autoNamed: first?.autoNamed !== false && !name, pinIds: [...new Set([...all("pinIds"), ...added.pinIds])], wireIds: [...all("wireIds"), ...added.wireIds],
    labelIds: all("labelIds"), primitiveIds: [...all("primitiveIds"), ...added.primitiveIds] } as Net;
  return [...projection.nets.filter((item) => !isJoined(item)), net];
}

function plannedWire(projection: DesignerSchematicProjection, sourcePinId: string, targetPinId: string, pointsNm: Point[]): DesignerSchematicProjection["wires"][number] {
  return { id: `planned-wire-${projection.wires.length}`, sourcePinId, targetPinId, pointsNm };
}

/** The schematic as it will be once the port and its lead exist, to plan the next step against. */
export function withPort(
  projection: DesignerSchematicProjection, pinId: string, symbol: PortSymbol, netName: string, place: PortPlace,
): DesignerSchematicProjection {
  const id = `planned-${projection.primitives.length}`;
  const port = { id, positionNm: place.at, rotationDeg: place.rotationDeg, ...symbol } as DesignerPrimitive;
  const wire = plannedWire(projection, pinId, `primitive:${id}`, place.path);
  const isJoined = (net: Net) => net.name.toLowerCase() === netName.toLowerCase() || net.pinIds.includes(pinId);
  return { ...projection, primitives: [...projection.primitives, port], wires: [...projection.wires, wire],
    nets: joinedNets(projection, isJoined, { pinIds: [pinId], wireIds: [wire.id], primitiveIds: [id] }, netName) };
}

/** The schematic as it will be with a wire between two pins. */
export function withWire(projection: DesignerSchematicProjection, sourcePinId: string, targetPinId: string, path: Point[]): DesignerSchematicProjection {
  const wire = plannedWire(projection, sourcePinId, targetPinId, path);
  const ends = [sourcePinId, targetPinId];
  const nets = joinedNets(projection, (net) => ends.some((id) => net.pinIds.includes(id)), { pinIds: ends, wireIds: [wire.id], primitiveIds: [] });
  return { ...projection, wires: [...projection.wires, wire], nets };
}
