import { beforeAll, describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import type { LibraryCreateComponentInput, LibrarySDK } from "../../../sdks/library";
import { MODULE_SDK_TOKENS } from "../../../sdks";
import { boxSymbol } from "../../../modules/library/backend/import/box-symbol";
import { getSharedSqlite, resetSharedSqliteForTesting } from "../db/sqlite-client";
import { MentionRegistry } from "../mentions";
import { ModuleRuntime } from "../modules/module-loader";
import { ModuleRouterRegistry } from "../router/module-registry";
import { footprintDataJson, insertFootprintRow, overlappingPreview, PIN_HEADER_1X2, plainPreview, previewOf, PROVENANCE, rectPad } from "./helpers/footprint-qualification";

let sdk: LibrarySDK;
beforeAll(async () => {
  resetSharedSqliteForTesting();
  process.env.OPENPCB_DB_PATH = path.join(os.tmpdir(), `library-create-component-${crypto.randomUUID()}.sqlite`);
  MentionRegistry.init();
  const runtime = new ModuleRuntime({ moduleRegistry: new ModuleRouterRegistry(), workspaceRoot: path.resolve(import.meta.dir, "../../..") });
  await runtime.bootstrap();
  sdk = runtime.getSdkRegistry().resolve<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY);
});

const pin = (number: string, name = number, electricalType = "passive", more: object = {}) => ({ number, name, electricalType, ...more });
const twoPins = (name: string, footprint: string): LibraryCreateComponentInput =>
  ({ id: crypto.randomUUID(), name, description: "Two pins", referencePrefix: "R", pins: [pin("1"), pin("2")], footprint: { kind: "existing", footprint } });
const componentCount = () => getSharedSqlite().query<{ n: number }, []>("SELECT count(*) AS n FROM library_components").get()!.n;

describe("LibrarySDK.createComponent with a footprint of the library", () => {
  test("links the same row, and a dry run stores nothing", async () => {
    const id = insertFootprintRow(crypto.randomUUID(), footprintDataJson(PROVENANCE.drawn, plainPreview()), "Plain");
    const before = componentCount();
    expect((await sdk.createComponent(twoPins("Dry", "Plain"), { dryRun: true })).footprint).toMatchObject({ name: "Plain", preview: { pads: [{ number: "1" }, { number: "2" }] } });
    expect(componentCount()).toBe(before);
    const input = twoPins("Shares", "plain");
    expect((await sdk.createComponent(input)).componentId).toBe(input.id);
    expect((await sdk.resolveComponentForPlacement(input.id))!.footprint.footprintId).toBe(id);
  });

  test("refuses generated pads that overlap and KiCad pads that may be mirrored", async () => {
    insertFootprintRow(crypto.randomUUID(), footprintDataJson(PROVENANCE.template("pin-header", PIN_HEADER_1X2), overlappingPreview()), "Bad template");
    insertFootprintRow(crypto.randomUUID(), footprintDataJson(PROVENANCE.kicad, previewOf([rectPad("1", 0, -2), rectPad("2", 0, 2)])), "Old KiCad");
    const before = componentCount();
    await expect(sdk.createComponent(twoPins("A", "Bad template"))).rejects.toThrow("Bad template: ");
    await expect(sdk.createComponent(twoPins("B", "Old KiCad"))).rejects.toThrow("Old KiCad cannot be used: its KiCad pads may be stored mirrored");
    expect(componentCount()).toBe(before);
  });

  test("asks which one is meant when a name stands for different pads", async () => {
    const ids = [plainPreview(), previewOf([rectPad("1", -3, 0), rectPad("2", 3, 0)])].map((preview) => insertFootprintRow(crypto.randomUUID(), footprintDataJson(PROVENANCE.drawn, preview), "Twin"));
    const refused = await sdk.createComponent(twoPins("C", "Twin")).catch((error: Error) => error.message);
    for (const id of ids) expect(refused).toContain(id);
    const input = twoPins("C", ids[1]!);
    await sdk.createComponent(input);
    expect((await sdk.resolveComponentForPlacement(input.id))!.footprint.footprintId).toBe(ids[1]!);

    // Copies with the same pads are one choice.
    for (let copy = 0; copy < 2; copy += 1) insertFootprintRow(crypto.randomUUID(), footprintDataJson(PROVENANCE.drawn, plainPreview()), "Copy");
    expect((await sdk.createComponent(twoPins("D", "Copy"), { dryRun: true })).footprint.name).toBe("Copy");
  });
});

describe("boxSymbol", () => {
  const ends = (pins: Parameters<typeof boxSymbol>[2]) => Object.fromEntries(boxSymbol("X", "U", pins).pins.map((item) => [item.name, [item.positionMm.x, item.positionMm.y, item.rotationDeg]]));

  test("puts pins on their side, 2.54 mm apart, with a gap between groups", () => {
    // Outline 10.16 wide (the least), three slots left with the gap, both sides from the top: y = 2.54, 0, -2.54.
    expect(ends([pin("1", "A", "input", { group: "x" }), pin("2", "B", "input", { group: "y" }), pin("3", "Q", "output")])).toEqual({
      A: [-7.62, 2.54, 0], B: [-7.62, -2.54, 0], Q: [7.62, 2.54, 180],
    });
    expect(ends([pin("1", "V", "power_in", { side: "top" }), pin("2", "G", "power_in", { side: "bottom" }), pin("3", "Q", "output")])).toMatchObject({ V: [0, 7.62, 270], G: [0, -7.62, 90] });
  });

  test("halves passive pins over both sides and grows with long names", () => {
    expect(Object.values(ends(["1", "2", "3", "4"].map((number) => pin(number)))).map(([x]) => Math.sign(x!))).toEqual([-1, -1, 1, 1]);
    const { graphics } = boxSymbol("X", "U", [pin("1", "PA0/ADC0/TIMER1", "input"), pin("2", "PB0/SCK/INT", "output")]);
    // 26 letters of 1.27 x 0.62 mm, two gaps of 0.508 mm and 1.27 mm between the names: 22.76 mm at least.
    const { graphic } = graphics[0]!;
    if (graphic.kind !== "rect") throw new Error("The outline is a rectangle.");
    expect(graphic.width).toBeGreaterThan(22.75);
    expect(graphic.width / 2.54).toBeCloseTo(Math.round(graphic.width / 2.54), 9);
  });
});
