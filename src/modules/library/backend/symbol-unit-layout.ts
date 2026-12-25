import type {
  LibrarySymbolPlacementSnapshot,
  LibraryUnitPlacement,
  LibraryUnitPositions,
} from "../../../sdks/library";
import type { SymbolRenderModel } from "../../../shared/rendering";
import { buildSymbolPreviewFromParsed } from "./import/build-preview-models";

type ParsedSymbol = Parameters<typeof buildSymbolPreviewFromParsed>[0];
type ParsedSymbolPin = ParsedSymbol["pins"][number];
type SnapshotPin = LibrarySymbolPlacementSnapshot["pins"][number];
type SymbolLabel = SymbolRenderModel["labels"][number];
type Point = { readonly x: number; readonly y: number };

/** Units move in steps of the KiCad pin pitch, so every pin stays on grid. */
const UNIT_STEP_MM = 2.54;
/** Free space between two units: room for labels and for wires between them. */
const UNIT_GAP_MM = 7.62;

/** The box of two moved corners, which a quarter turn swaps. */
function moveBox(
  move: (point: Point) => Point,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
) {
  const [a, b] = [move({ x: minX, y: minY }), move({ x: maxX, y: maxY })];
  return {
    minX: Math.min(a.x, b.x),
    minY: Math.min(a.y, b.y),
    maxX: Math.max(a.x, b.x),
    maxY: Math.max(a.y, b.y),
  };
}

function moveGraphic(
  graphic: SymbolRenderModel["graphics"][number],
  move: (point: Point) => Point,
): SymbolRenderModel["graphics"][number] {
  switch (graphic.kind) {
    case "line":
      return { ...graphic, a: move(graphic.a), b: move(graphic.b) };
    case "rect": {
      const { x, y, width, height } = graphic;
      const box = moveBox(move, x, y, x + width, y + height);
      return {
        ...graphic,
        x: box.minX,
        y: box.minY,
        width: box.maxX - box.minX,
        height: box.maxY - box.minY,
      };
    }
    case "circle":
      return { ...graphic, center: move(graphic.center) };
    case "arc3":
      return {
        ...graphic,
        start: move(graphic.start),
        mid: move(graphic.mid),
        end: move(graphic.end),
      };
    case "polyline":
      return { ...graphic, points: graphic.points.map(move) };
    case "bezier":
      return {
        ...graphic,
        points: [
          move(graphic.points[0]),
          move(graphic.points[1]),
          move(graphic.points[2]),
          move(graphic.points[3]),
        ],
      };
  }
}

/** Move a whole symbol drawing: body, pins, texts and bounds together. */
export function translateSymbolModel(
  model: SymbolRenderModel,
  dx: number,
  dy: number,
): SymbolRenderModel {
  return moveSymbolModel(model, {
    positionMm: { x: dx, y: dy },
    rotationDeg: 0,
    mirrored: false,
  });
}

type Pose = Omit<LibraryUnitPlacement, "unit">;

/** Mirrored first, then turned, then moved: how a placed part is drawn. */
function movePoint(point: Point, pose: Pose): Point {
  const x = pose.mirrored ? -point.x : point.x;
  const { y } = point;
  const [turnedX, turnedY] = (
    { 0: [x, y], 90: [-y, x], 180: [-x, -y], 270: [y, -x] } as const
  )[pose.rotationDeg];
  return { x: turnedX + pose.positionMm.x, y: turnedY + pose.positionMm.y };
}

function moveSymbolModel(
  model: SymbolRenderModel,
  pose: Pose,
): SymbolRenderModel {
  const move = (point: Point) => movePoint(point, pose);
  const { bounds } = model;
  return {
    ...model,
    graphics: model.graphics.map((graphic) => moveGraphic(graphic, move)),
    pins: model.pins.map((pin) => ({
      ...pin,
      anchor: move(pin.anchor),
      bodyEnd: move(pin.bodyEnd),
      rotationDeg: moveAngle(pin.rotationDeg, pose),
    })),
    labels: model.labels.map((label) => moveLabel(label, pose)),
    bounds:
      bounds &&
      moveBox(move, bounds.minX, bounds.minY, bounds.maxX, bounds.maxY),
  };
}

function moveAngle(deg: number, { mirrored, rotationDeg }: Pose): number {
  return ((mirrored ? 180 - deg : deg) + rotationDeg + 360) % 360;
}

const OTHER_SIDE = {
  left: "right",
  center: "center",
  right: "left",
  top: "bottom",
  middle: "middle",
  bottom: "top",
  "top-baseline": "bottom-baseline",
  "bottom-baseline": "top-baseline",
} as const;

/** The letters stay readable, so a text that would stand on its head is anchored on its other side. */
function moveLabel(label: SymbolLabel, pose: Pose): SymbolLabel {
  const deg = moveAngle(label.rotationDeg, pose);
  const turned = deg >= 180;
  return {
    ...label,
    at: movePoint(label.at, pose),
    rotationDeg: turned ? deg - 180 : deg,
    anchorX: turned ? OTHER_SIDE[label.anchorX] : label.anchorX,
    // A mirrored text has its top on the other side of its reading direction.
    anchorY:
      turned !== pose.mirrored ? OTHER_SIDE[label.anchorY] : label.anchorY,
  };
}

/** The symbol as it was parsed from KiCad, whose shapes know their unit. */
function parsedSymbol(raw: unknown): ParsedSymbol | null {
  const candidate = raw as Partial<ParsedSymbol> | null | undefined;
  return candidate &&
    Array.isArray(candidate.pins) &&
    Array.isArray(candidate.bodyGraphics) &&
    Array.isArray(candidate.warnings)
    ? (candidate as ParsedSymbol)
    : null;
}

/** Units are lettered as in KiCad: A..Z, then AA, AB, ... */
function unitLetter(unit: number): string {
  const rest = Math.floor((unit - 1) / 26);
  return (
    (rest > 0 ? unitLetter(rest) : "") +
    String.fromCharCode(65 + ((unit - 1) % 26))
  );
}

/** A plain box between the inner pin ends, for a unit without a drawing. */
function boxAroundPins(pins: readonly ParsedSymbolPin[]) {
  const inner = pins.map((pin) => {
    const radians = (pin.rotation * Math.PI) / 180;
    return {
      x: pin.position.x + Math.cos(radians) * pin.length,
      y: pin.position.y + Math.sin(radians) * pin.length,
    };
  });
  const xs = inner.map((point) => point.x);
  const ys = inner.map((point) => point.y);
  // An edge with pins on it runs through their inner ends; one without gets a margin.
  const margin = (edge: number) =>
    pins.some((pin) => ((pin.rotation % 360) + 360) % 360 === edge)
      ? 0
      : UNIT_STEP_MM;
  return [
    "rectangle",
    ["start", Math.min(...xs) - margin(0), Math.min(...ys) - margin(90)],
    ["end", Math.max(...xs) + margin(180), Math.max(...ys) + margin(270)],
    ["stroke", ["width", 0.254], ["type", "default"]],
    ["fill", ["type", "background"]],
  ];
}

/** One unit on its own, at the position it has in the library symbol. */
function drawUnit(
  symbol: ParsedSymbol,
  unit: number,
  ownsPin: (pin: { unit: number }) => boolean,
): SymbolRenderModel {
  // KiCad conversion 0 is shared. Project intake normalises a selected
  // alternate to 1. Never paint the De Morgan body over the default one.
  const shapes = symbol.bodyGraphics.filter(
    (graphic) => (graphic.unit === unit || graphic.unit === 0) && (graphic.convert ?? 0) <= 1,
  );
  // The historical bundled 74HC00 inherited both 74LS00 drawings without
  // conversion tags. Only repair this exact legacy sequence. The first arc
  // and polyline form the NAND body, the output pin carries the inversion.
  if (symbol.name === "74HC00" && unit <= 4 && shapes.every((g) => g.convert === undefined) &&
      shapes.map((g) => g.node[0]).join(" ") === "arc polyline arc polyline polyline arc arc polyline") {
    shapes.splice(2);
  }
  const visiblePins = symbol.pins.filter((pin) => ownsPin(pin) && !pin.hidden);
  if (shapes.length === 0 && visiblePins.length > 0) {
    shapes.push({ unit, convert: 0, node: boxAroundPins(visiblePins) });
  }
  const model = buildSymbolPreviewFromParsed({
    ...symbol,
    units: 1,
    // The builder draws unit 1 and shared pins only. Pins of the other units
    // stay in the list, hidden, because unnumbered pins are named by position.
    pins: symbol.pins.map((pin) =>
      ownsPin(pin)
        ? { ...pin, unit: Math.min(pin.unit, 1) }
        : { ...pin, unit: 1, hidden: true },
    ),
    bodyGraphics: shapes.map((graphic) => ({ ...graphic, unit: 1 })),
    properties: { ...symbol.properties, Value: `Unit ${unitLetter(unit)}` },
  });
  const ownId = (id: string) => id.replace(/^u1:/, `u${unit}:`);
  return {
    ...model,
    pins: model.pins.map((pin) =>
      pin.unit === 1 ? { ...pin, id: ownId(pin.id), unit } : pin,
    ),
    labels: model.labels.map((label) => {
      if (label.role === "value") {
        // Not the part's value any more: a fixed text under the unit.
        const { role: _role, ...unitName } = label;
        return { ...unitName, id: `u${unit}:name` };
      }
      return {
        ...label,
        id:
          label.role === "pin-name" || label.role === "pin-number"
            ? ownId(label.id)
            : `u${unit}:${label.id}`,
      };
    }),
  };
}

/**
 * Lay the units of a multi-unit symbol out side by side, or at given positions.
 *
 * Every unit is drawn around the same origin in a library symbol, because KiCad
 * places units one by one. Placed as one part their pins would coincide, and
 * pins that coincide are connected: the inputs and outputs of all gates would be
 * joined. Pins and drawing move together, in whole grid steps, and the row is
 * centred on the origin so the part still turns and mirrors about its middle.
 *
 * `align` corrects a drawing whose origin differs from that of the pins.
 *
 * With `positions` the units go where an imported schematic has them.
 */
export function layOutSymbolUnits(
  symbol: LibrarySymbolPlacementSnapshot,
  raw: unknown,
  align: (model: SymbolRenderModel) => SymbolRenderModel,
  positions: LibraryUnitPositions = "side-by-side",
): LibrarySymbolPlacementSnapshot {
  const units = [
    ...new Set(symbol.pins.map((pin) => pin.unit).filter((unit) => unit > 0)),
  ].sort((a, b) => a - b);
  const parsed = parsedSymbol(raw);
  if (units.length < 2 || !parsed) return symbol;

  // Pins shared by all units exist once, with the first unit.
  const first = positions === "side-by-side" ? units[0]! : positions[0]!.unit;
  const unitOf = (pin: { unit: number }) => (pin.unit > 0 ? pin.unit : first);
  if (positions !== "side-by-side") {
    return joinUnits(
      symbol,
      positions.map((pose) => ({
        pose,
        model: align(drawUnit(parsed, pose.unit, (pin) => unitOf(pin) === pose.unit)),
      })),
      unitOf,
    );
  }
  const steps = (mm: number, round: (value: number) => number) =>
    round(mm / UNIT_STEP_MM) * UNIT_STEP_MM;

  let right = -UNIT_GAP_MM;
  const placed = units.map((unit) => {
    const model = align(drawUnit(parsed, unit, (pin) => unitOf(pin) === unit));
    // Hidden pins are not drawn, so not in the bounds, but still connect.
    const xs = symbol.pins
      .filter((pin) => unitOf(pin) === unit)
      .map((pin) => pin.localPositionMm.x);
    if (model.bounds) xs.push(model.bounds.minX, model.bounds.maxX);
    const dx = steps(right + UNIT_GAP_MM - Math.min(...xs), Math.ceil);
    right = Math.max(...xs) + dx;
    return { unit, model, dx };
  });
  const centre = steps(right / 2, Math.round);
  return joinUnits(
    symbol,
    placed.map(({ unit, model, dx }) => ({
      pose: {
        unit,
        positionMm: { x: dx - centre, y: 0 },
        rotationDeg: 0,
        mirrored: false,
      },
      model,
    })),
    unitOf,
  );
}

/** One symbol from the drawings of its units, each moved to its place. */
function joinUnits(
  symbol: LibrarySymbolPlacementSnapshot,
  units: ReadonlyArray<{ pose: LibraryUnitPlacement; model: SymbolRenderModel }>,
  unitOf: (pin: { unit: number }) => number,
): LibrarySymbolPlacementSnapshot {
  const poseByUnit = new Map(units.map(({ pose }) => [pose.unit, pose]));
  const models = units.map(({ pose, model }) => moveSymbolModel(model, pose));
  const bounds = models.flatMap((model) =>
    model.bounds ? [model.bounds] : [],
  );

  return {
    ...symbol,
    pins: symbol.pins.flatMap((pin): SnapshotPin[] => {
      const unit = unitOf(pin);
      const pose = poseByUnit.get(unit);
      if (!pose) return [];
      return [
        { ...pin, unit, localPositionMm: movePoint(pin.localPositionMm, pose) },
      ];
    }),
    preview: {
      ...symbol.preview,
      graphics: models.flatMap((model) => model.graphics),
      pins: models.flatMap((model) => model.pins),
      labels: models.flatMap((model) => model.labels),
      bounds:
        bounds.length > 0
          ? {
              minX: Math.min(...bounds.map((b) => b.minX)),
              minY: Math.min(...bounds.map((b) => b.minY)),
              maxX: Math.max(...bounds.map((b) => b.maxX)),
              maxY: Math.max(...bounds.map((b) => b.maxY)),
            }
          : null,
    },
  };
}
