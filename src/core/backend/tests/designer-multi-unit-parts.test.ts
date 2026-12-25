/**
 * Multi-unit parts from the bundled library: every gate gets its own place on
 * the sheet, so no two pins of different gates coincide and none are joined.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import type {
  DesignerPlacedPart,
  DesignerSDK,
  DesignerSchematicProjection,
  LibrarySDK,
} from "../../../sdks";
import { layOutSymbolUnits } from "../../../modules/library/backend/symbol-unit-layout";
import { bootDesignerRuntime, dispatchOk } from "./helpers/designer-runtime";

const BUNDLED_LIBRARY_DIR = path.resolve(
  import.meta.dir,
  "../../../../resources/core-library",
);

let sdk: DesignerSDK;
let library: LibrarySDK;
let previousLibraryPath: string | undefined;

beforeAll(async () => {
  previousLibraryPath = process.env.OPENPCB_BUNDLED_LIBRARY_PATH;
  process.env.OPENPCB_BUNDLED_LIBRARY_PATH = BUNDLED_LIBRARY_DIR;
  ({ sdk, library } = await bootDesignerRuntime("multi-unit-parts"));
});

afterAll(() => {
  if (previousLibraryPath === undefined)
    delete process.env.OPENPCB_BUNDLED_LIBRARY_PATH;
  else process.env.OPENPCB_BUNDLED_LIBRARY_PATH = previousLibraryPath;
});

async function componentId(name: string): Promise<string> {
  const found = await sdk.searchLibraryComponents({ query: name, limit: 5 });
  const hit = found.find((component) => component.name.includes(name));
  if (!hit) throw new Error(`${name} is not in the bundled library`);
  return hit.id;
}

async function place(
  designId: string,
  name: string,
  positionNm = { x: 0, y: 0 },
): Promise<DesignerPlacedPart> {
  const placed = await dispatchOk(sdk, designId, {
    type: "place_part",
    componentId: await componentId(name),
    positionNm,
  });
  return partOf(await read(designId), placed.createdEntityId!);
}

async function read(designId: string): Promise<DesignerSchematicProjection> {
  const projection = await sdk.getSchematicProjection(designId);
  if (!projection) throw new Error("design has no schematic");
  return projection;
}

function partOf(
  projection: DesignerSchematicProjection,
  partId: string,
): DesignerPlacedPart {
  const part = projection.parts.find((candidate) => candidate.id === partId);
  if (!part) throw new Error("part is missing");
  return part;
}

const pinNumber = (part: DesignerPlacedPart, number: string) =>
  part.pins.find((pin) => pin.number === number)!;

/** Pin numbers per net, e.g. ["1", "2,8"]. */
function nets(projection: DesignerSchematicProjection, part: DesignerPlacedPart) {
  const numberById = new Map(part.pins.map((pin) => [pin.id, pin.number]));
  return projection.nets
    .map((net) =>
      net.pinIds.flatMap((id) => numberById.get(id) ?? []).sort().join(","),
    )
    .filter((pins) => pins.length > 0)
    .sort();
}

/** Every drawn pin tip must be exactly where the electrical pin is. */
function expectDrawingToMatchPins(part: DesignerPlacedPart): void {
  const drawn = new Map(
    part.symbol.preview.pins.map((pin) => [pin.id, pin.anchor]),
  );
  for (const pin of part.pins) {
    const anchor = drawn.get(pin.originPinKey);
    expect(anchor).toBeDefined();
    expect(Math.round(anchor!.x * 1_000_000)).toBe(pin.localPositionNm.x);
    expect(Math.round(anchor!.y * 1_000_000)).toBe(pin.localPositionNm.y);
  }
}

const tips = (part: DesignerPlacedPart) =>
  new Set(part.pins.map((pin) => `${pin.worldPositionNm.x}:${pin.worldPositionNm.y}`));

describe("placing a multi-unit part", () => {
  test("74HC00 has 14 separate nets and its drawing follows its pins", async () => {
    const design = await sdk.createDesign({ name: "gates" });
    const part = await place(design.id, "74HC00");

    // One curved front per NAND gate, no second (De Morgan) outline.
    expect(part.symbol.preview.graphics.filter((g) => g.kind === "arc3")).toHaveLength(4);
    expect(tips(part).size).toBe(14);
    expect(nets(await read(design.id), part)).toHaveLength(14);
    expectDrawingToMatchPins(part);
    // KiCad pin pitch: off this grid a wire would miss the pin.
    for (const pin of part.pins) {
      expect(Math.abs(pin.localPositionNm.x % 2_540_000)).toBe(0);
      expect(Math.abs(pin.localPositionNm.y % 2_540_000)).toBe(0);
    }
    const report = await sdk.runErc(design.id);
    const codes = report!.violations.map((violation) => violation.code);
    expect(codes).not.toContain("MULTI_UNIT_SYMBOL_UNSUPPORTED");
    expect(codes).not.toContain("OUTPUT_OUTPUT_SHORT");
  });

  test("the drawings of two units do not overlap and each names its unit", async () => {
    const design = await sdk.createDesign({ name: "gate drawings" });
    const part = await place(design.id, "LM358");
    const unitX = (unit: number) => {
      const xs = part.symbol.preview.pins
        .filter((pin) => pin.unit === unit)
        .flatMap((pin) => [pin.anchor.x, pin.bodyEnd.x]);
      return { min: Math.min(...xs), max: Math.max(...xs) };
    };
    expect(unitX(1).max).toBeLessThan(unitX(2).min);
    expect(unitX(2).max).toBeLessThan(unitX(3).min);
    expect(
      part.symbol.preview.labels
        .map((label) => label.text)
        .filter((text) => text.startsWith("Unit ")),
    ).toEqual(["Unit A", "Unit B", "Unit C"]);
    expect(new Set(part.symbol.preview.labels.map((label) => label.id)).size).toBe(
      part.symbol.preview.labels.length,
    );

    // The library has no drawing for the supply unit, so it gets a box that
    // reaches from pin to pin.
    const box = part.symbol.preview.graphics.at(-1)!;
    if (box.kind !== "rect") throw new Error("expected a box");
    const supply = part.symbol.preview.pins.filter((pin) => pin.unit === 3);
    expect(supply).toHaveLength(2);
    for (const pin of supply) {
      expect(pin.bodyEnd.x).toBeGreaterThan(box.x);
      expect(pin.bodyEnd.x).toBeLessThan(box.x + box.width);
    }
    expect(supply.map((pin) => pin.bodyEnd.y).sort((a, b) => a - b)).toEqual([
      box.y,
      box.y + box.height,
    ]);
  });

  test("wiring one op-amp leaves the other alone, on the board too", async () => {
    const design = await sdk.createDesign({ name: "one op-amp" });
    const part = await place(design.id, "LM358");
    await dispatchOk(sdk, design.id, {
      type: "create_wire",
      sourcePinId: pinNumber(part, "1").id,
      targetPinId: pinNumber(part, "2").id,
    });
    const projection = await read(design.id);
    expect(nets(projection, part)).toEqual(["1,2", "3", "4", "5", "6", "7", "8"]);

    const board = await sdk.getPcbProjection(design.id);
    const placement = board!.placements.find(
      (candidate) => candidate.partId === part.id,
    )!;
    const padNet = (number: string) =>
      board!.padNets![`${placement.id}|${number}`];
    expect(padNet("1")).toBeTruthy();
    expect(padNet("2")).toBe(padNet("1")!);
    const others = ["3", "4", "5", "6", "7", "8"].flatMap(
      (number) => padNet(number) ?? [],
    );
    expect(new Set([padNet("1"), ...others]).size).toBe(others.length + 1);
  });

  test("a wire may run between two units", async () => {
    const design = await sdk.createDesign({ name: "between units" });
    const part = await place(design.id, "LM358");
    const top = await dispatchOk(sdk, design.id, {
      type: "place_pwr_port",
      positionNm: {
        x: (pinNumber(part, "1").worldPositionNm.x +
          pinNumber(part, "5").worldPositionNm.x) / 2,
        y: 30_480_000,
      },
      railText: "VREF",
    });
    const wired = await dispatchOk(sdk, design.id, {
      type: "create_wire",
      sourcePinId: pinNumber(part, "1").id,
      targetPinId: `primitive:${top.createdEntityId}`,
    });
    const wire = (await read(design.id)).wires.find(
      (candidate) => candidate.id === wired.createdEntityId,
    )!;
    expect(wire.routeStatus ?? "ok").not.toBe("colliding");
    const xs = wire.pointsNm.map((point) => point.x);
    expect(Math.max(...xs)).toBeLessThan(pinNumber(part, "5").worldPositionNm.x);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(
      pinNumber(part, "1").worldPositionNm.x,
    );
  });

  test("a wire from one unit to another goes around their bodies", async () => {
    const design = await sdk.createDesign({ name: "around units" });
    const part = await place(design.id, "LM358");
    await dispatchOk(sdk, design.id, {
      type: "create_wire",
      sourcePinId: pinNumber(part, "7").id,
      targetPinId: pinNumber(part, "3").id,
    });
    const [wire] = (await read(design.id)).wires;
    for (const unit of [1, 2]) {
      const tipsNm = part.pins
        .filter((pin) => pin.unit === unit)
        .map((pin) => pin.worldPositionNm);
      const xs = tipsNm.map((tip) => tip.x);
      const ys = tipsNm.map((tip) => tip.y);
      const crossing = wire!.pointsNm.slice(1).filter((b, index) => {
        const a = wire!.pointsNm[index]!;
        return (
          Math.max(a.x, b.x) > Math.min(...xs) &&
          Math.min(a.x, b.x) < Math.max(...xs) &&
          Math.max(a.y, b.y) > Math.min(...ys) &&
          Math.min(a.y, b.y) < Math.max(...ys)
        );
      });
      expect(crossing).toEqual([]);
    }
  });

  test("rotating, mirroring and duplicating keep every pin apart", async () => {
    const design = await sdk.createDesign({ name: "turned" });
    const part = await place(design.id, "74HC00");
    await dispatchOk(sdk, design.id, {
      type: "rotate_part",
      partId: part.id,
      rotationDeg: 90,
    });
    await dispatchOk(sdk, design.id, {
      type: "mirror_part",
      partId: part.id,
      mirrored: true,
    });
    const copy = await dispatchOk(sdk, design.id, {
      type: "duplicate_part",
      partId: part.id,
      positionNm: { x: 101_600_000, y: 0 },
    });
    const projection = await read(design.id);
    for (const id of [part.id, copy.createdEntityId!]) {
      const turned = partOf(projection, id);
      expect(tips(turned).size).toBe(14);
      expect(nets(projection, turned)).toHaveLength(14);
      expectDrawingToMatchPins(turned);
    }
  });

  test("a single-unit part with shared supply pins is placed as drawn", async () => {
    const design = await sdk.createDesign({ name: "timer" });
    const part = await place(design.id, "NE555");
    expect(new Set(part.pins.map((pin) => pin.unit))).toEqual(new Set([0, 1]));
    expect(pinNumber(part, "8").localPositionNm).toEqual({
      x: 2_540_000,
      y: 10_160_000,
    });
    expect(
      part.symbol.preview.labels.some((label) => label.text.startsWith("Unit ")),
    ).toBe(false);
    expectDrawingToMatchPins(part);
  });

  test("a caller that places units one by one gets their own origins", async () => {
    const detail = await library.resolveComponentForPlacement(
      await componentId("LM358"),
      {
        unitPositions: [1, 2].map((unit) => ({
          unit,
          positionMm: { x: 0, y: 0 },
          rotationDeg: 0,
          mirrored: false,
        })),
      },
    );
    const at = (number: string) =>
      detail!.symbol.pins.find((pin) => pin.number === number)!.localPositionMm;
    expect(at("5")).toEqual(at("3"));
    expect(at("7")).toEqual(at("1"));
  });
});

test("a hidden pin far from its unit keeps out of the next unit", () => {
  const pin = (unit: number, number: string, x: number, hidden = false) => ({
    unit, number, name: number, position: { x, y: 0 }, rotation: x > 0 ? 180 : 0,
    length: 2.54, electricalType: "input", hidden,
  });
  const lay = (pins: Array<ReturnType<typeof pin>>) =>
    layOutSymbolUnits(
      {
        symbolId: "s", name: "S", referencePrefix: "U", sourceHash: null,
        preview: {} as never,
        pins: pins.map(({ unit, number, position }) => ({
          originPinKey: number, number, name: number, unit,
          localPositionMm: position, electricalType: "input",
        })),
      },
      { name: "S", pins, bodyGraphics: [], properties: {}, warnings: [], units: 2 },
      (model) => model,
    );

  const { pins } = lay([
    pin(1, "1", -7.62), pin(1, "2", 20.32, true),
    pin(2, "3", -7.62), pin(2, "4", 7.62),
  ]);
  const xs = pins.map((each) => each.localPositionMm.x);
  expect(xs[1]! - xs[0]!).toBeCloseTo(27.94);
  expect(xs[2]!).toBeGreaterThan(xs[1]!);

  // Nothing drawn at all: still laid out, and no endless box.
  const unseen = lay([pin(1, "1", 0, true), pin(2, "2", 0, true)]);
  expect(unseen.pins[0]!.localPositionMm.x).toBeLessThan(
    unseen.pins[1]!.localPositionMm.x,
  );
  expect(unseen.preview.bounds).toBeNull();
});
