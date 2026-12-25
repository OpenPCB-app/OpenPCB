import { describe, expect, test } from "bun:test";
import type { AiTool, AiToolExecutionContext } from "agentkit/core";
import type { CoreBackendModuleContext } from "../../contracts/modules/backend-module";
import { makeLibraryResolveBomTool, makeLibrarySearchComponentsTool } from "../../../modules/assistant/backend/tools/library-tools";
import { MODULE_SDK_TOKENS, type LibraryComponent, type LibrarySDK } from "../../../sdks";

const COMPONENTS: LibraryComponent[] = [
  component("openpcb.core.ic.ne555-soic-8", "NE555 Timer SOIC-8", ["ic", "timer", "555", "soic-8"]),
  component("openpcb.core.opto.led", "LED", ["led", "opto", "diode"]),
  component("openpcb.core.transistor.npn-sot-23-ebc", "NPN Transistor SOT-23 EBC", ["transistor", "bjt", "npn", "sot-23"]),
  component("openpcb.core.passive.resistor", "Resistor", ["passive", "builtin", "system"]),
  component("openpcb.core.passive.capacitor", "Capacitor", ["passive", "builtin", "system"]),
  // Regression fixture: its name/description contain the word "resistor" so a
  // plain resistor query used to resolve here (alphabetical tie-break). It is a
  // sensor and must lose to the generic Resistor.
  component("openpcb.core.sensor.ldr", "LDR Photoresistor", ["sensor", "light", "photoresistor", "ldr"]),
  // Regression fixture (S3 smoke): led-tagged and alphabetically before "LED".
  // A plain "led" query used to tie every led-tagged part at the token score
  // (the name-exact bonus compared against the concatenated query soup) and the
  // alphabetical tie-break picked this INFRARED part over the generic LED.
  component("openpcb.core.opto.ir-led-5mm", "IR LED 5 mm", ["opto", "led", "infrared"]),
];

interface SearchOutput {
  rewrittenQuery: string;
  normalizedRequirements: Record<string, string | string[]>;
  results: Array<{ componentId: string; name: string }>;
  noLocalMatch: boolean;
}

interface BomOutput {
  readyForPlacement: boolean;
  defaults: { supplyVoltage: string; blinkRate: string; packagePreference: string };
  items: Array<{
    role: string;
    value: string | null;
    selected: { componentId: string; name: string } | null;
    attributes: Record<string, string | string[] | number | boolean>;
    status: string;
  }>;
}

describe("assistant library tools", () => {
  test("search resolves color-specific LED query to generic LED", async () => {
    const tool = makeLibrarySearchComponentsTool(fakeCtx()) as unknown as AiTool<unknown, unknown>;

    const result = await tool.execute(execCtx(), { query: "LED red", limit: 3 });
    const data = result.data as SearchOutput;

    expect(result.ok).toBe(true);
    expect(data.noLocalMatch).toBe(false);
    expect(data.rewrittenQuery).toBe("led");
    expect(data.results[0]?.componentId).toBe("openpcb.core.opto.led");
    expect(data.normalizedRequirements.attributes).toContain("color:red");
  });

  test("search prefers generic LED over IR LED for a plain led query", async () => {
    const tool = makeLibrarySearchComponentsTool(fakeCtx()) as unknown as AiTool<unknown, unknown>;

    const result = await tool.execute(execCtx(), { query: "led", limit: 3 });
    const data = result.data as SearchOutput;

    expect(result.ok).toBe(true);
    expect(data.results[0]?.componentId).toBe("openpcb.core.opto.led");
  });

  test("search resolves order-insensitive transistor query", async () => {
    const tool = makeLibrarySearchComponentsTool(fakeCtx()) as unknown as AiTool<unknown, unknown>;

    const result = await tool.execute(execCtx(), { query: "transistor NPN", limit: 3 });
    const data = result.data as SearchOutput;

    expect(data.noLocalMatch).toBe(false);
    expect(data.results[0]?.componentId).toBe("openpcb.core.transistor.npn-sot-23-ebc");
  });

  test("search prefers generic Resistor over LDR Photoresistor for a resistor query", async () => {
    const tool = makeLibrarySearchComponentsTool(fakeCtx()) as unknown as AiTool<unknown, unknown>;

    const result = await tool.execute(execCtx(), { query: "220 ohm resistor", limit: 5 });
    const data = result.data as SearchOutput;

    expect(result.ok).toBe(true);
    expect(data.results[0]?.componentId).toBe("openpcb.core.passive.resistor");
    expect(data.results.some((r) => r.componentId === "openpcb.core.sensor.ldr")).toBe(false);
  });

  test("a part that the library does not have is not found", async () => {
    const search = makeLibrarySearchComponentsTool(fakeCtx()) as unknown as AiTool<unknown, unknown>;
    const resolve = makeLibraryResolveBomTool(fakeCtx()) as unknown as AiTool<unknown, unknown>;
    for (const query of ["test point", "ATtiny85", "USB-C connector"]) {
      const found = (await search.execute(execCtx(), { query, limit: 5 })).data as SearchOutput & { importGuidance: string | null };
      expect([query, found.noLocalMatch, found.results]).toEqual([query, true, []]);
      expect(found.importGuidance).toContain("No installed component matches");
    }
    // The 8 of SOIC-8 is one word in common, and no crystal.
    const crystal = (await search.execute(execCtx(), { query: "8 MHz crystal", limit: 5 })).data as SearchOutput & { importGuidance: string | null };
    expect(crystal).toMatchObject({ noLocalMatch: true, results: [{ name: "NE555 Timer SOIC-8" }] });
    expect(crystal.importGuidance).toContain("the results only have a word in common with the query");
    const bom = (await resolve.execute(execCtx(), { items: [{ role: "controller", query: "ATtiny85" }, { role: "button", query: "tactile switch" }, { role: "load", query: "10k resistor" }] })).data as BomOutput;
    expect(bom.items.map(({ status, selected }) => [status, selected?.name])).toEqual([["missing", undefined], ["missing", undefined], ["resolved", "Resistor"]]);
    expect(bom.readyForPlacement).toBe(false);
  });

  test("a part of the same kind is not passed off as the part number that was asked for", async () => {
    const resolve = makeLibraryResolveBomTool(fakeCtx()) as unknown as AiTool<unknown, unknown>;
    const { items } = (await resolve.execute(execCtx(), { items: [{ role: "driver", query: "2N2222 NPN transistor" }] })).data as { items: Array<{ status: string; assumptions: string[] }> };
    expect(items[0]).toMatchObject({ status: "generic-resolved" });
    expect(items[0]!.assumptions.join(" ")).toContain("NPN Transistor SOT-23 EBC does not mention 2n2222: it may be only the same kind of part. Check its pins, size and ratings.");
  });

  test("a size, a rating or a kind that the part does not have is named", async () => {
    const more = [
      component("header-1x02", "Pin Header 1x02 2.54mm", ["connector"]), component("header-2x03", "Pin Header 2x03 2.54mm", ["connector"]),
      component("ams1117", "AMS1117-3.3 SOT-223", ["ic", "regulator", "ldo"]), component("lm358", "LM358 Dual Op-Amp", ["ic", "op-amp", "amplifier"]),
      component("inductor", "Inductor", ["passive"]), component("diode", "Generic Diode", ["diode"]),
    ];
    const resolve = makeLibraryResolveBomTool(fakeCtx([...COMPONENTS, ...more])) as unknown as AiTool<unknown, unknown>;
    const resolved = async (query: string) => {
      const { items } = (await resolve.execute(execCtx(), { items: [{ role: "x", query }] })).data as { items: Array<{ status: string; selected: { name: string } | null; assumptions: string[] }> };
      return [items[0]!.status, items[0]!.selected?.name, ...items[0]!.assumptions.filter((line) => line.includes("does not mention"))];
    };
    expect(await resolved("pin header 2x3")).toEqual(["resolved", "Pin Header 2x03 2.54mm"]);
    expect(await resolved("pin header 1x2")).toEqual(["resolved", "Pin Header 1x02 2.54mm"]);
    expect(await resolved("pin header 2x5")).toEqual(["generic-resolved", "Pin Header 1x02 2.54mm", expect.stringContaining("Pin Header 1x02 2.54mm does not mention 2x5:")]);
    expect(await resolved("5V regulator")).toEqual(["generic-resolved", "AMS1117-3.3 SOT-223", expect.stringContaining("does not mention 5v: it may be only the same kind of part")]);
    expect(await resolved("opamp")).toEqual(["resolved", "LM358 Dual Op-Amp"]);
    expect(await resolved("10k resistor 0603")).toEqual(["resolved", "Resistor"]);
    expect(await resolved("inductor 10uH")).toEqual(["generic-resolved", "Inductor"]);
    expect(await resolved("TVS diodes")).toEqual(["generic-resolved", "Generic Diode", expect.stringContaining("Generic Diode does not mention tvs:")]);
    expect(await resolved("resistors 10 kohm for the pin headers")).toEqual(["generic-resolved", "Resistor", expect.stringContaining("Resistor does not mention pin, header")]);
    expect(await resolved("a 4.7 kohm resistor")).toEqual(["generic-resolved", "Resistor"]);
  });

  test("a large library hides no part, and a part of a word is no match", async () => {
    const crowd = (count: number, name: string, tags: string[]) => Array.from({ length: count }, (_, index) => component(`${name}-${index}`, `${name} ${String(index).padStart(2, "0")}`, tags));
    const resolved = async (components: LibraryComponent[], query: string) => {
      const tool = makeLibraryResolveBomTool(fakeCtx(components)) as unknown as AiTool<unknown, unknown>;
      return ((await tool.execute(execCtx(), { items: [{ role: "x", query }] })).data as BomOutput).items[0]!.selected?.name;
    };
    const switches = crowd(40, "Controlled Switch", ["ic"]);
    expect(await resolved(switches, "led")).toBeUndefined();
    expect(await resolved([...switches, ...COMPONENTS], "led")).toBe("LED");
    const headers = [...crowd(40, "Pin Header 1x", ["connector"]), component("h", "Pin Header 2x03 2.54mm", ["connector"])];
    expect(await resolved([...switches, ...headers], "pin header 2x3")).toBe("Pin Header 2x03 2.54mm");
    expect(await resolved([...crowd(40, "JFET Transistor", ["transistor"]), ...COMPONENTS], "npn transistor")).toBe("NPN Transistor SOT-23 EBC");
  });

  test("BOM resolver carries defaults and instance attributes", async () => {
    const tool = makeLibraryResolveBomTool(fakeCtx()) as unknown as AiTool<unknown, unknown>;

    const result = await tool.execute(execCtx(), {
      goal: "Two opposite blinking LEDs with a 555 timer",
      items: [
        { role: "timer", query: "555 timer", quantity: 1 },
        { role: "red indicator", query: "LED red", quantity: 1 },
        { role: "green indicator", query: "LED green", quantity: 1 },
        { role: "current limit", query: "330 ohm resistor", quantity: 2, value: "330Ω" },
        { role: "timing capacitor", query: "10uF capacitor", quantity: 1, value: "10µF" },
      ],
    });
    const data = result.data as BomOutput;

    expect(result.ok).toBe(true);
    expect(data.readyForPlacement).toBe(true);
    expect(data.defaults.supplyVoltage).toBe("5V");
    expect(data.defaults.blinkRate).toBe("~1Hz");
    expect(data.items.find((item) => item.role === "red indicator")?.selected?.componentId).toBe("openpcb.core.opto.led");
    expect(data.items.find((item) => item.role === "red indicator")?.attributes.color).toBe("red");
    expect(data.items.find((item) => item.role === "current limit")?.value).toBe("330Ω");
    // Regression: current-limit resistor must resolve to the generic Resistor, not the LDR.
    expect(data.items.find((item) => item.role === "current limit")?.selected?.componentId).toBe(
      "openpcb.core.passive.resistor",
    );
  });
});

function component(id: string, name: string, tags: string[]): LibraryComponent {
  return {
    id,
    name,
    description: `${name} component.`,
    symbolId: `${id}.symbol`,
    footprintId: `${id}.footprint`,
    tags,
    isBuiltin: id.includes("passive"),
  };
}

function fakeCtx(components = COMPONENTS): CoreBackendModuleContext {
  const library: Pick<LibrarySDK, "searchComponents"> = {
    async searchComponents(params) {
      const query = params.query?.trim().toLowerCase() ?? "";
      const tags = params.tags ?? [];
      const filtered = components.filter((component) => {
        const text = `${component.name} ${component.description} ${component.tags.join(" ")}`.toLowerCase();
        if (!query.split(/\s+/).every((word) => text.includes(word))) return false;
        for (const tag of tags) {
          if (!component.tags.includes(tag)) return false;
        }
        return true;
      });
      return filtered.slice(0, params.limit ?? 25);
    },
  };
  return {
    sdk: {
      get(token: string) {
        return token === MODULE_SDK_TOKENS.LIBRARY ? library : null;
      },
    },
  } as unknown as CoreBackendModuleContext;
}

function execCtx(): AiToolExecutionContext {
  return {
    runId: "run_test",
    chatId: "chat_test",
    bindings: [],
    limits: { profile: "medium", maxBytes: 64_000, maxItems: 200 },
  };
}
