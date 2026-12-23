import type { LibrarySymbolPlacementSnapshot } from "../../../sdks/library";
import type { SymbolRenderModel } from "../../../shared/rendering";
import { buildSymbolPreviewFromParsed } from "./import/build-preview-models";

type ParsedSymbol = Parameters<typeof buildSymbolPreviewFromParsed>[0];
type ParsedSymbolPin = ParsedSymbol["pins"][number];
type SnapshotPin = LibrarySymbolPlacementSnapshot["pins"][number];

/** Units move in steps of the KiCad pin pitch, so every pin stays on grid. */
const UNIT_STEP_MM = 2.54;
/** Free space between two units: room for labels and for wires between them. */
const UNIT_GAP_MM = 7.62;

function translateGraphic(
  graphic: SymbolRenderModel["graphics"][number],
  dx: number,
  dy: number,
): SymbolRenderModel["graphics"][number] {
  const move = (point: { x: number; y: number }) => ({
    x: point.x + dx,
    y: point.y + dy,
  });
  switch (graphic.kind) {
    case "line":
      return { ...graphic, a: move(graphic.a), b: move(graphic.b) };
    case "rect":
      return { ...graphic, x: graphic.x + dx, y: graphic.y + dy };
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
  return {
    ...model,
    graphics: model.graphics.map((graphic) =>
      translateGraphic(graphic, dx, dy),
    ),
    pins: model.pins.map((pin) => ({
      ...pin,
      anchor: { x: pin.anchor.x + dx, y: pin.anchor.y + dy },
      bodyEnd: { x: pin.bodyEnd.x + dx, y: pin.bodyEnd.y + dy },
    })),
    labels: model.labels.map((label) => ({
      ...label,
      at: { x: label.at.x + dx, y: label.at.y + dy },
    })),
    bounds: model.bounds
      ? {
          minX: model.bounds.minX + dx,
          minY: model.bounds.minY + dy,
          maxX: model.bounds.maxX + dx,
          maxY: model.bounds.maxY + dy,
        }
      : null,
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
  const shapes = symbol.bodyGraphics.filter(
    (graphic) => graphic.unit === unit || graphic.unit === 0,
  );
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
 * Lay the units of a multi-unit symbol out side by side.
 *
 * Every unit is drawn around the same origin in a library symbol, because KiCad
 * places units one by one. Placed as one part their pins would coincide, and
 * pins that coincide are connected: the inputs and outputs of all gates would be
 * joined. Pins and drawing move together, in whole grid steps, and the row is
 * centred on the origin so the part still turns and mirrors about its middle.
 *
 * `align` corrects a drawing whose origin differs from that of the pins.
 */
export function layOutSymbolUnits(
  symbol: LibrarySymbolPlacementSnapshot,
  raw: unknown,
  align: (model: SymbolRenderModel) => SymbolRenderModel,
): LibrarySymbolPlacementSnapshot {
  const units = [
    ...new Set(symbol.pins.map((pin) => pin.unit).filter((unit) => unit > 0)),
  ].sort((a, b) => a - b);
  const parsed = parsedSymbol(raw);
  if (units.length < 2 || !parsed) return symbol;

  // Pins shared by all units exist once, with the first unit.
  const unitOf = (pin: { unit: number }) =>
    pin.unit > 0 ? pin.unit : units[0]!;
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
  const dxByUnit = new Map(
    placed.map(({ unit, dx }) => [unit, dx - centre] as const),
  );
  const models = placed.map(({ unit, model }) =>
    translateSymbolModel(model, dxByUnit.get(unit)!, 0),
  );
  const bounds = models.flatMap((model) =>
    model.bounds ? [model.bounds] : [],
  );

  return {
    ...symbol,
    pins: symbol.pins.map(
      (pin): SnapshotPin => ({
        ...pin,
        localPositionMm: {
          x: pin.localPositionMm.x + dxByUnit.get(unitOf(pin))!,
          y: pin.localPositionMm.y,
        },
      }),
    ),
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
