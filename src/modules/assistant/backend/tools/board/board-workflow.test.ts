import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModuleDb } from "../../../../../core/backend/db/module-db-factory";
import { importOpclib } from "../../../../library/backend/sync/opclib-importer";
import { readOpclibFromPath } from "../../../../library/backend/sync/opclib-reader";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

/** What an agent does for "make me an LED blinker", with the parts OpenPCB ships and nothing else. */
const PARTS = ["ic.ne555-soic-8", "connector.pin-header-1x02-2-54mm", "passive.resistor", "passive.resistor", "passive.resistor", "opto.led", "passive.capacitor", "passive.capacitor", "passive.capacitor"];
const NETS: Record<string, string[]> = {
  GND: ["U1.1", "J1.2", "D1.1", "C1.2", "C2.2", "C3.2"], "+5V": ["U1.8", "U1.4", "J1.1", "R1.1", "C3.1"], TIMING: ["U1.2", "U1.6", "R2.2", "C1.1"],
  DISCH: ["U1.7", "R1.2", "R2.1"], CTRL: ["U1.5", "C2.1"], OUT: ["U1.3", "R3.1"], LED_A: ["R3.2", "D1.2"],
};

describe("from an empty design to a finished board over MCP", () => {
  let client: Awaited<ReturnType<typeof mcpTestClient>>;
  let designId: string;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await client.call(name, { ...args, designId });
    if (reply.isError) throw new Error(`${name}: ${JSON.stringify(reply.data)}`);
    return reply.data;
  };

  beforeAll(async () => {
    client = await mcpTestClient();
    const folder = fileURLToPath(new URL("../../../../../../resources/core-library", import.meta.url));
    const pack = await readOpclibFromPath(join(folder, readdirSync(folder).find((name) => name.endsWith(".opclib"))!));
    await importOpclib({ ...client.domain.ctx, moduleId: "library", db: createModuleDb("library") }, pack, { installOrigin: "bundled" });
    designId = (await client.domain.designer.createDesign({ name: "Blinker" })).id;
  }, 60_000);
  afterAll(() => client.close());

  test("schematic, placement and routing end without an open connection or a DRC error", async () => {
    await call("designer_propose_schematic_edits", { action_id: "parts_1", title: "Parts", summary: "Parts",
      parts: PARTS.map((id, index) => ({ componentId: `openpcb.core.${id}`, positionNm: { x: (index % 5) * 76_200_000, y: Math.floor(index / 5) * 76_200_000 } })) });
    await call("designer_propose_schematic_wires", { action_id: "wires_1", title: "Wires", summary: "Wires",
      wires: Object.entries(NETS).flatMap(([net, pins]) => pins.map((source) => ({ source, target: { net } }))) });

    // Before anything is placed, the router says so instead of blaming the pads.
    const early = await client.call("pcb_route", { designId });
    expect(early.isError).toBe(true);
    expect((early.data.routing as { failed: Array<{ reason: string }> }).failed.every((item) => item.reason === "part-not-on-board")).toBe(true);

    const placed = await call("pcb_place", { moves: [
      { ref: "J1", x_mm: -20, y_mm: 0 }, { ref: "U1", x_mm: 0, y_mm: 0 },
      { ref: "C3", near: "U1.8" }, { ref: "C2", near: "U1.5" }, { ref: "C1", near: "U1.2" }, { ref: "R2", near: "U1.6" }, { ref: "R1", near: { target: "U1.7", gap_mm: 0.5 } },
      { ref: "R3", x_mm: 10, y_mm: -6 }, { ref: "D1", x_mm: 16, y_mm: -6 },
    ] });
    // The library's real courtyards count, not the box around pads and body.
    expect(JSON.stringify(placed.drc)).not.toContain("COURTYARD");
    // And no name ends up on a pad: the capacitor stands where U1's name was.
    expect(placed.names_moved).toContain("U1");
    expect(JSON.stringify(placed.drc)).not.toContain("Silkscreen text");

    // An open connection names its pads, and the filter finds it by either of them.
    const open = await call("designer_run_drc", { refs: ["U1"], rules: ["UNCONNECTED_NET"] });
    expect(open.violations.find((item: { between: string[] }) => item.between.includes("net DISCH")).not_joined).toContainEqual(expect.stringMatching(/U1\.7/));

    const routed = await call("pcb_route");
    expect(routed.routing).toMatchObject({ routed: 17, not_routed: 0 });
    expect(routed.connections).toMatchObject({ open: 0 });

    const checked = await call("designer_run_drc");
    // Only the print of the library footprints is left, and it does not hide in a list of its own size.
    expect(checked).toMatchObject({ clean: false, counts: { errors: 0 } });
    expect(checked.summary).toContain("No errors.");
    const inside = checked.inside_footprints.rows as Array<{ rule: string; footprint: string; refs: string[]; count: number }>;
    expect(inside.reduce((sum, row) => sum + row.count, 0)).toBe(checked.counts.inside_footprints);
    expect(new Set(inside.map((row) => `${row.rule} ${row.footprint}`)).size).toBe(inside.length);
    expect(checked.violations.filter((item: { between: string[] }) => item.between.every((name) => name.includes("R1")))).toEqual([]);
    // A person can still decide otherwise, and the board does not change under the name.
    const named = await call("pcb_place", { moves: [{ ref: "U1", name: { x_mm: 0, y_mm: 0, rotation_deg: 90 } }, { ref: "D1", name: { hidden: true } }] });
    expect(named).toMatchObject({ placed: [], names_moved: ["U1"], names_hidden: ["D1"], connections: { open: 0 } });

    const { padNets, netNames, placements } = (await client.domain.designer.getPcbProjection(designId))!;
    const nets = Object.fromEntries(Object.keys(NETS).map((net) => [net, placements.flatMap((part) => Object.entries(padNets ?? {})
      .filter(([key, id]) => key.startsWith(`${part.id}|`) && id !== null && netNames[id] === net).map(([key]) => `${part.reference}.${key.split("|")[1]}`)).sort()]));
    expect(nets).toEqual(Object.fromEntries(Object.entries(NETS).map(([net, pins]) => [net, [...pins].sort()])));
  }, 60_000);
});
