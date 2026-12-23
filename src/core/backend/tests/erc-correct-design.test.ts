/**
 * A small correct design drawn with parts from the bundled library: supply
 * header, regulator, NE555 blinker and LED. ERC must find nothing to say about
 * it, or people learn to ignore the list.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import type { DesignerCommand, DesignerSDK } from "../../../sdks";
import { bootDesignerRuntime, dispatchOk } from "./helpers/designer-runtime";

const NM = 1_270_000;
let sdk: DesignerSDK;
let previousLibraryPath: string | undefined;

beforeAll(async () => {
  previousLibraryPath = process.env.OPENPCB_BUNDLED_LIBRARY_PATH;
  process.env.OPENPCB_BUNDLED_LIBRARY_PATH = path.resolve(
    import.meta.dir,
    "../../../../resources/core-library",
  );
  ({ sdk } = await bootDesignerRuntime("erc-correct-design"));
});

afterAll(() => {
  if (previousLibraryPath === undefined)
    delete process.env.OPENPCB_BUNDLED_LIBRARY_PATH;
  else process.env.OPENPCB_BUNDLED_LIBRARY_PATH = previousLibraryPath;
});

/** Library part, then the net of each pin by number. */
const PARTS: ReadonlyArray<readonly [string, Record<string, string>]> = [
  ["Pin Header 1x02", { 1: "VIN", 2: "GND" }],
  ["AMS1117", { 1: "GND", 2: "+3V3", 3: "VIN" }],
  ["Capacitor", { 1: "VIN", 2: "GND" }],
  ["Capacitor", { 1: "+3V3", 2: "GND" }],
  [
    "NE555",
    {
      1: "GND",
      2: "TIMING",
      3: "BLINK",
      4: "+3V3",
      5: "CONTROL",
      6: "TIMING",
      7: "DISCHARGE",
      8: "+3V3",
    },
  ],
  ["Resistor", { 1: "+3V3", 2: "DISCHARGE" }],
  ["Resistor", { 1: "DISCHARGE", 2: "TIMING" }],
  ["Capacitor", { 1: "TIMING", 2: "GND" }],
  ["Capacitor", { 1: "CONTROL", 2: "GND" }],
  ["Resistor", { 1: "BLINK", 2: "LED_A" }],
  ["LED", { 1: "GND", 2: "LED_A" }],
];

test("a correct small design has no ERC findings", async () => {
  const { id } = await sdk.createDesign({ name: "blinker" });
  const run = (command: DesignerCommand) => dispatchOk(sdk, id, command);
  const read = async () => (await sdk.getSchematicProjection(id))!;

  for (const [index, [name, nets]] of PARTS.entries()) {
    const [component] = await sdk.searchLibraryComponents({
      query: name,
      limit: 1,
    });
    const placed = await run({
      type: "place_part",
      componentId: component!.id,
      positionNm: { x: (index % 4) * 40 * NM, y: Math.floor(index / 4) * 40 * NM },
    });
    const part = (await read()).parts.find(
      (each) => each.id === placed.createdEntityId,
    )!;
    expect(part.pins.map((pin) => pin.number).sort()).toEqual(
      Object.keys(nets).sort(),
    );
    for (const pin of part.pins) {
      const net = nets[pin.number!]!;
      const positionNm = pin.worldPositionNm;
      if (net === "GND") await run({ type: "place_gnd_port", positionNm });
      else if (net === "+3V3")
        await run({ type: "place_pwr_port", positionNm, railText: net });
      else await run({ type: "upsert_label", text: net, positionNm });
    }
  }

  // The supply arrives through a header, which ERC cannot know by itself.
  const undriven = (await sdk.runErc(id))!;
  expect(undriven.violations.map(({ code }) => code)).toEqual([
    "UNDRIVEN_POWER_PIN",
    "UNDRIVEN_POWER_PIN",
  ]);
  const header = (await read()).parts[0]!;
  for (const pin of header.pins)
    await run({
      type: "set_pin_electrical_intent",
      pinId: pin.id,
      intent: "power_source",
    });
  expect((await sdk.runErc(id))!.violations).toEqual([]);
});
