import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getSharedSqlite } from "../../../../../core/backend/db/sqlite-client";
import { MODULE_SDK_TOKENS } from "../../../../../sdks";
import { DESIGNER_EDITOR_SESSIONS, type DesignerCommand, type DesignerPcbProjection, type DesignerSchematicProjection } from "../../../../../sdks/designer";
import type { LibrarySDK } from "../../../../../sdks/library";
import { commitDrawnImport } from "../../../../library/backend/import/commit-drawn";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
let designId: string;

/** Two capacitors, C1 and C2: pins 1 on VIN, pins 2 on GND. */
beforeEach(async () => {
  client = await mcpTestClient();
  designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  await client.call("designer_place_components", { action_id: `place_caps_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 2 }] });
  const wired = await client.call("designer_propose_schematic_edits", { action_id: `wire_caps_${designId}`, title: "Wire", summary: "Wire",
    wires: ["C1", "C2"].flatMap((ref) => [{ source: `${ref}.1`, target: { net: "VIN" } }, { source: `${ref}.2`, target: { net: "GND" } }]) });
  expect(wired.data.status).toBe("ok");
});
afterEach(() => client.close());

const board = async () => (await client.domain.designer.getPcbProjection(designId))!;
const schematic = async () => (await client.domain.designer.getSchematicProjection(designId))!;
/** Everything a schematic says, without the revision and the order rows come in, which an undo may change. */
const content = ({ revision: _revision, ...rest }: DesignerSchematicProjection | (DesignerPcbProjection & { ratsnest: never[] })) => Object.fromEntries(Object.entries(rest).map(([key, value]) =>
  [key, Array.isArray(value) ? value.map((item) => JSON.stringify(item, (_name, inner) => Array.isArray(inner) && typeof inner[0] === "string" ? [...inner].sort() : inner)).sort() : value]));
const layout = (pcb: DesignerPcbProjection) => content({ ...pcb, ratsnest: [] });
const byUser = async (session: "pcb" | "schematic", command: DesignerCommand) => {
  const result = await client.domain.designer.dispatchCommand(designId, { commandId: crypto.randomUUID(), sessionId: DESIGNER_EDITOR_SESSIONS[session],
    aggregateId: designId, baseRevision: null, issuedAt: Date.now(), command });
  expect(result.ok).toBe(true);
};


type PinSpec = [number: string, name: string, type: string];
type PadSpec = [number: string, x: number, y: number, width?: number];
/** A component as the wizard draws it: pins down the left side, 5.08 mm apart, and 1 x 0.6 mm pads. */
function addComponent(name: string, pins: PinSpec[], pads: PadSpec[]): string {
  return commitDrawnImport(client.domain.ctx, { footprintMode: "drawn", component: { name, description: name },
    drawnSymbol: { referencePrefix: "U", source: { name, unitCount: 1, referenceText: "U?", valueText: name, graphics: [], warnings: [],
      pins: pins.map(([number, pin, electricalType], index) => ({ id: `p${number}`, name: pin, number, electricalType, positionMm: { x: -7.62, y: index * -5.08 }, lengthMm: 2.54, rotationDeg: 0, unit: 1, hidden: false })) } },
    drawnFootprint: { metadata: { name: `${name}_FP`, mountType: "smd", packageCode: { imperial: null, metric: null }, tags: [] },
      source: padSource(`${name}_FP`, pads) },
  }).componentId;
}
const place = async (componentId: string) => {
  const placed = await client.call("designer_place_components", { action_id: `place_${componentId.replaceAll("-", "")}_1`, components: [{ componentId, quantity: 1 }] });
  expect(placed.data.status).toBe("ok");
};
const wire = async (wires: Array<{ source: string; target: { net: string } | string }>) => {
  const wired = await client.call("designer_propose_schematic_edits", { title: "Wire", summary: "Wire", wires });
  expect(wired.data.status).toBe("ok");
};
const padSource = (name: string, pads: PadSpec[]) => ({ name, graphics: [], labels: [], warnings: [], pads: pads.map(([number, x, y, width = 1]) =>
  ({ id: `pad${number}`, number, shape: "rect" as const, centerMm: { x, y }, widthMm: width, heightMm: 0.6, rotationDeg: 0, layer: "F.Cu" })) });
const library = () => client.domain.ctx.sdk.get<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY)!;
const addFootprint = async (componentId: string, name: string, imperial: string | null, pads: PadSpec[], setDefault = false) =>
  (await library().addComponentFootprint(componentId, { mode: "drawn", setDefault, source: { source: padSource(name, pads), metadata: { name, mountType: "smd", packageCode: { imperial, metric: null } } } }))!.footprintId;
const REGULATOR: PinSpec[] = [["1", "IN", "power_in"], ["2", "GND", "power_in"], ["3", "EN", "input"], ["4", "NC", "no_connect"], ["5", "OUT", "power_out"]];
const SOT23_5: PadSpec[] = [["1", -1.1, 0.95], ["2", -1.1, 0], ["3", -1.1, -0.95], ["4", 1.1, -0.95], ["5", 1.1, 0.95]];

test("refusing a short does not arrange the sheet", async () => {
  const before = await schematic();
  const result = await client.call("designer_propose_schematic_wires", {
    title: "Short", summary: "Short", wires: [{ source: "C1.1", target: "C2.2" }],
  });
  expect(result.data.status).not.toBe("ok");
  expect(await schematic()).toEqual(before);
});

test("rejects fractional nanometres before any update", async () => {
  const before = await schematic();
  const result = await client.call("designer_propose_schematic_updates", {
    title: "Move", summary: "Move", partUpdates: [{ ref: "C1", value: "10u" }, { ref: "C2", positionNm: { x: 25.4, y: 0 } }],
  });
  expect(JSON.stringify(result)).toContain("25400000");
  expect(await schematic()).toEqual(before);
});

describe("designer_undo", () => {
  test("takes back several agent steps, redoes them, and says what each one was", async () => {
    const start = await board();
    await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 10, y_mm: 0 }, { ref: "C2", x_mm: 20, y_mm: 0 }] });
    await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.2", [10.8, 4], [20.8, 4], "C2.2"] }] });
    const routed = await board();

    const listed = await client.call("designer_undo", { editor: "pcb", steps: 2, dry_run: true });
    expect(listed.data).toMatchObject({ status: "dry_run", design_revision: routed.revision, steps: [{ did: "pcb_commit_route of GND", made_by: "agent" }, { did: expect.stringContaining("pcb_move_placements of C1, C2"), made_by: "agent" }] });
    expect(await board()).toEqual(routed);

    const undone = await client.call("designer_undo", { editor: "pcb", steps: 2, expected_revision: routed.revision });
    expect(undone.data).toMatchObject({ status: "undone", design_revision: routed.revision + 2, connections: { open: 2, open_before: 1 },
      changed: { removed_counts: { tracks: 1 }, components_moved: ["C1", "C2"] }, left: { undo: 0, redo: 2 } });
    expect(undone.data.steps.map((step: { revision_after: number }) => step.revision_after)).toEqual([routed.revision + 1, routed.revision + 2]);
    expect(layout(await board())).toEqual(layout(start));

    const again = await client.call("designer_undo", { editor: "pcb", steps: 2, expected_revision: routed.revision });
    expect(again.isError).toBe(true);
    expect(again.data.errorMessage).toContain("already carried out");

    const redone = await client.call("designer_undo", { editor: "pcb", steps: 2, redo: true });
    expect(redone.data).toMatchObject({ status: "redone", changed: { created: { tracks: [routed.traces[0]!.id] } }, connections: { open: 1, open_before: 2 } });
    expect(layout(await board())).toEqual(layout(routed));
  });

  test("leaves a step of the user alone unless told otherwise", async () => {
    await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 10, y_mm: 0 }] });
    await byUser("pcb", { type: "pcb_move_placement", placementId: (await board()).placements.find((item) => item.reference === "C2")!.id, positionMm: { x: 30, y: 0 } });
    await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 12, y_mm: 0 }] });
    const before = await board();
    const refused = await client.call("designer_undo", { editor: "pcb", steps: 2 });
    expect(refused.isError).toBe(true);
    expect(refused.data.errorMessage).toMatch(/Step 2 back is the user's own \(pcb_move_placement of C2: position_mm \[30, 0\]\)\. The 1 before it can be taken alone\..*Nothing was changed/);
    expect(await board()).toEqual(before);
    const taken = await client.call("designer_undo", { editor: "pcb", steps: 2, include_user_steps: true });
    expect(taken.data).toMatchObject({ status: "undone", steps: [{ made_by: "agent" }, { did: "pcb_move_placement of C2: position_mm [30, 0]", made_by: "user" }], changed: { components_moved: ["C1", "C2"] } });
  });

  test("keeps the editors apart, and names what the schematic lost", async () => {
    const empty = await client.call("designer_undo", { editor: "pcb" });
    expect(empty.data.errorMessage).toContain("The pcb editor has nothing to undo. The other editor keeps its own history.");
    // The call that wired the capacitors.
    const undone = await client.call("designer_undo", { editor: "schematic" });
    expect(undone.data).toMatchObject({ status: "undone", steps: [{ made_by: "agent" }], changed: { pins_with_another_net: [
      { pin: "C1.1", net_before: "VIN", net: null }, { pin: "C1.2", net_before: "GND", net: null }, { pin: "C2.1", net_before: "VIN", net: null }, { pin: "C2.2", net_before: "GND", net: null }] } });
    expect((await schematic()).wires).toEqual([]);
  });

  test("takes one tool call back as one step, also one that stored a command for every item", async () => {
    await place(client.domain.componentId);
    const before = await schematic();
    await wire([{ source: "C3.1", target: { net: "AUX" } }, { source: "C3.2", target: { net: "GND" } }]);
    const wired = await schematic();
    expect(wired.revision).toBeGreaterThan(before.revision + 1);
    const listed = await client.call("designer_undo", { editor: "schematic", dry_run: true });
    expect(listed.data).toMatchObject({ steps: [{ made_by: "agent", did: expect.stringContaining("create_wire"), made_revision: wired.revision }] });
    const undone = await client.call("designer_undo", { editor: "schematic" });
    // Three calls came before this one: two that placed parts, one that wired C1 and C2.
    expect(undone.data).toMatchObject({ status: "undone", left: { undo: 3, redo: 1 } });
    expect(undone.data.steps).toHaveLength(1);
    expect(content(await schematic())).toEqual(content(before));
    expect((await client.call("designer_undo", { editor: "schematic", steps: 4 })).data.errorMessage).toContain("The schematic editor has 3 step(s) to undo, not 4.");
    await client.call("designer_undo", { editor: "schematic", redo: true });
    expect(content(await schematic())).toEqual(content(wired));
  });

  test("tells a changed footprint from a moved component", async () => {
    await addFootprint(client.domain.componentId, "C_0402", "0402", [["1", -0.48, 0, 0.5], ["2", 0.48, 0, 0.5]]);
    await client.call("designer_set_footprint", { changes: [{ refs: ["C2"], footprint: "0402" }] });
    const undone = await client.call("designer_undo", { editor: "schematic" });
    expect(undone.data.changed).toMatchObject({ footprints_changed: ["C2"] });
    expect(undone.data.changed.components_moved).toBeUndefined();
  });

  test("gives new widths, values, names and rules with what was before", async () => {
    await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 10, y_mm: 0 }, { ref: "C2", x_mm: 20, y_mm: 0 }] });
    await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.2", [10.8, 4], [20.8, 4], "C2.2"] }] });
    const [track] = (await board()).traces;
    await client.call("pcb_edit_copper", { change_tracks: [{ id: track!.id, width_mm: 0.35 }] });
    const wide = await client.call("designer_undo", { editor: "pcb" });
    expect(wide.data.steps[0].did).toBe("pcb_update_trace of GND: width_mm 0.35");
    expect(wide.data.changed.changed_tracks).toEqual([{ ids: [track!.id], count: 1, nets: ["GND"], width_mm: { was: 0.35, is: track!.widthMm } }]);

    await client.call("pcb_set_rules", { classes: [{ name: "Thick", track_width_mm: 0.8, nets: ["VIN"] }] });
    const ruled = await client.call("designer_undo", { editor: "pcb" });
    expect(ruled.data.changed.moved_nets).toEqual({ "Thick → Power": ["VIN"] });
    expect(ruled.data.changed.settings).toContainEqual(expect.objectContaining({ what: "class Thick", after: null }));

    const part = (await schematic()).parts.find((item) => item.reference === "C1")!;
    await byUser("schematic", { type: "update_part_properties", partId: part.id, reference: "C9", value: "4u7" });
    const listed = await client.call("designer_undo", { editor: "schematic", include_user_steps: true, dry_run: true });
    expect(listed.data.steps[0].did).toBe("update_part_properties of C9: reference C9, value 4u7");
    const named = await client.call("designer_undo", { editor: "schematic", include_user_steps: true });
    expect(named.data.changed).toMatchObject({ changed_properties: [{ refs: ["C1"], ref: { was: "C9", is: "C1" }, value: { was: "4u7", is: part.value } }], pins_with_another_net: [] });
    expect(named.data.changed.components_added).toBeUndefined();
  });

  test("is refused without writes", async () => {
    await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 10, y_mm: 0 }] });
    const before = await board();
    client.settings.mcpAllowWrites = false;
    await expect(client.call("designer_undo", { editor: "pcb" })).rejects.toThrow();
    expect(await board()).toEqual(before);
  });
});

describe("designer_run_erc", () => {
  test("names what is affected, and where it is on the sheet", async () => {
    await place(addComponent("Regulator", REGULATOR, SOT23_5));
    await wire([{ source: "U1.IN", target: { net: "VIN" } }, { source: "U1.GND", target: { net: "GND" } }]);
    const { data } = await client.call("designer_run_erc");
    expect(data).toMatchObject({ clean: false, counts: { errors: 2, warnings: 2, infos: 0 }, by_rule: { UNDRIVEN_POWER_PIN: 2, UNCONNECTED_INPUT_PIN: 1, UNCONNECTED_PIN: 1 } });
    expect(data.violations.map((item: { severity: string }) => item.severity)).toEqual(["error", "error", "warning", "warning"]);
    const enable = (await schematic()).parts.find((part) => part.reference === "U1")!.pins.find((pin) => pin.number === "3")!.worldPositionNm;
    expect(data.violations.find((item: { rule: string }) => item.rule === "UNCONNECTED_INPUT_PIN").at)
      .toEqual([{ what: "pin U1.3", x_mm: enable.x / 1e6, y_mm: enable.y / 1e6 }]);
    expect(JSON.stringify(data.violations)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  test("lists what was asked for and still counts everything", async () => {
    await place(addComponent("Regulator", REGULATOR, SOT23_5));
    const all = (await client.call("designer_run_erc")).data;
    const some = (await client.call("designer_run_erc", { refs: ["u1"], severity: "warning", rules: ["UNCONNECTED_PIN"], limit: 1 })).data;
    expect(some.counts).toEqual(all.counts);
    const rows = Array.isArray(some.violations) ? some.violations : some.violations.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rule: "UNCONNECTED_PIN", severity: "warning", at: [{ what: expect.stringMatching(/^pin U1\./) }] });
    expect((await client.call("designer_run_erc", { refs: ["U9"] })).data.errorMessage).toContain("U1");
  });
});

describe("designer_set_pin_intent", () => {
  test("marks many pins in one step and reports what the electrical check says then", async () => {
    await place(addComponent("Regulator", REGULATOR, SOT23_5));
    await wire([{ source: "U1.IN", target: { net: "VIN" } }, { source: "U1.GND", target: { net: "GND" } }]);
    const before = await schematic();
    // By hand: VIN and GND have a power input and no source (2 errors), EN and OUT are open (2 warnings).
    expect((await client.call("designer_run_erc")).data.counts).toMatchObject({ errors: 2, warnings: 2 });

    const args = { no_connect: ["U1.3"], power_source: ["C1.1", "U1.GND"] };
    const tried = await client.call("designer_set_pin_intent", { ...args, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", erc: { errors: 0, warnings: 1, errors_before: 2, warnings_before: 2 } });
    expect(await schematic()).toEqual(before);

    const marked = await client.call("designer_set_pin_intent", args);
    expect(marked.data).toMatchObject({ status: "applied", design_revision: before.revision + 1, pins_with_another_net: [],
      pins: [{ pin: "U1.3", name: "EN", type: "input", intent: "no_connect" }, { pin: "C1.1", intent: "power_source" }, { pin: "U1.2", name: "GND", intent: "power_source" }],
      erc: { errors: 0, warnings: 1, errors_before: 2, warnings_before: 2 } });
    expect(marked.data.erc.fixed_findings).toContainEqual({ rule: "UNCONNECTED_INPUT_PIN", at: ["pin U1.3"] });
    expect(marked.data.erc.new_findings).toBeUndefined();
    expect(marked.data.drc).toBeUndefined();

    const cleared = await client.call("designer_set_pin_intent", { clear: ["U1.3", "U1.1"] });
    expect(cleared.data).toMatchObject({ status: "applied", pins: [{ pin: "U1.3", intent: null }], notes: ["1 pin(s) had that mark already."],
      erc: { warnings: 2, new_findings: [{ rule: "UNCONNECTED_INPUT_PIN", at: ["pin U1.3"] }] } });

    await client.call("designer_undo", { editor: "schematic", steps: 2 });
    expect(content(await schematic())).toEqual(content(before));
  });

  test("refuses a mark that contradicts the circuit, and pins that do not exist", async () => {
    await place(addComponent("Regulator", REGULATOR, SOT23_5));
    const before = await schematic();
    const reason = async (args: Record<string, unknown>) => {
      const result = await client.call("designer_set_pin_intent", args);
      expect(result.isError).toBe(true);
      return String(result.data.errorMessage);
    };
    expect(await reason({ no_connect: ["U1.3", "C1.1"] })).toContain("C1.1 is connected to VIN, so it cannot be a no-connect.");
    expect(await reason({ power_source: ["U1.NC"] })).toContain("U1.4 (NC) is a no-connect pin of the component itself");
    expect(await reason({ no_connect: ["U1.9"] })).toContain("No pin \"9\" on U1. There is: 1 (IN), 2 (GND), 3 (EN), 4 (NC), 5 (OUT).");
    expect(await reason({ no_connect: ["U7.1"] })).toContain("No part with reference \"U7\". There is: C1, C2, U1.");
    expect(await reason({ no_connect: ["U1.3"], clear: ["U1.EN"] })).toContain("U1.3 is in two lists.");
    expect(await reason({})).toContain("Give pins in");
    expect(await schematic()).toEqual(before);
  });
});

describe("designer_set_footprint", () => {
  test("changes the footprint of several parts, keeps their place and says which tracks lost their pad", async () => {
    // The capacitor of the fixture is a 0603 with pad centres at ±0.775 mm; these pads end at ±0.73 mm.
    await addFootprint(client.domain.componentId, "C_0402", "0402", [["1", -0.48, 0, 0.5], ["2", 0.48, 0, 0.5]]);
    await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 5, y_mm: 5, rotation_deg: 90 }, { ref: "C2", x_mm: 5, y_mm: -5 }] });
    expect((await client.call("pcb_edit_copper", { tracks: [{ net: "VIN", layer: "top", points: ["C1.1", "C2.1"] }] })).data.status).toBe("applied");
    const before = await board();
    const circuit = await schematic();
    const args = { changes: [{ refs: ["C1", "C2"], footprint: "0402" }] };

    const tried = await client.call("designer_set_footprint", { ...args, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", footprints: [{ ref: "C1", footprint: "C_0402" }, { ref: "C2", footprint: "C_0402" }] });
    expect(await board()).toEqual(before);

    const changed = await client.call("designer_set_footprint", args);
    expect(changed.data).toMatchObject({ status: "applied", design_revision: before.revision + 1, tracks_left_behind: { count: 1 } });
    const c1 = changed.data.placed.find((item: { ref: string }) => item.ref === "C1");
    // Turned by 90 degrees, pad 1 at (-0.48, 0) lands below the centre.
    expect(c1).toMatchObject({ at_mm: [5, 5], rotation_deg: 90, side: "top", pads: { 1: { at_mm: [5, 4.52], net: "VIN" }, 2: { at_mm: [5, 5.48], net: "GND" } } });
    expect((await schematic()).nets.map((net) => [net.name, [...net.pinIds].sort()])).toEqual(circuit.nets.map((net) => [net.name, [...net.pinIds].sort()]));

    const again = await client.call("designer_set_footprint", args);
    expect(again.data).toMatchObject({ status: "unchanged", notes: ["C1 had C_0402 already.", "C2 had C_0402 already."] });

    await client.call("designer_undo", { editor: "schematic" });
    expect(layout(await board())).toEqual(layout(before));
    expect(content(await schematic())).toEqual(content(circuit));
  });

  test("refuses a footprint without a pad for a connected pin, and one the component does not have", async () => {
    const regulator = addComponent("Regulator", REGULATOR, SOT23_5);
    await addFootprint(regulator, "REG_SHORT", null, SOT23_5);
    getSharedSqlite().query("UPDATE library_footprints SET data_json = replace(data_json, '\"number\":\"5\"', '\"number\":\"6\"') WHERE name = 'REG_SHORT'").run();
    await place(regulator);
    await wire([{ source: "U1.OUT", target: { net: "VIN" } }, { source: "U1.GND", target: { net: "GND" } }]);
    const before = await schematic();
    const short = await client.call("designer_set_footprint", { changes: [{ refs: ["U1"], footprint: "REG_SHORT" }] });
    expect(short.isError).toBe(true);
    expect(short.data.errorMessage).toContain("U1 is connected at U1.5, and the new footprint has no pad for that.");
    expect(short.data.errorMessage).toContain("The component has: Regulator_FP (5 pads), REG_SHORT (5 pads).");
    const unknown = await client.call("designer_set_footprint", { changes: [{ refs: ["C1"], footprint: "0201" }] });
    expect(unknown.data.errorMessage).toContain('The component of C1 has no footprint "0201". It has: C_0603_1608Metric (0603, metric 1608, 2 pads).');
    const absent = await client.call("designer_set_footprint", { changes: [{ refs: ["C9"], footprint: "0603" }] });
    expect(absent.data.errorMessage).toContain('No part "C9". There is: C1, C2, U1.');
    expect(await schematic()).toEqual(before);
  });
});

describe("designer_replace_part", () => {
  /** The functions of REGULATOR on other numbers, enable under another name, no NC pin. */
  const SOT89: PinSpec[] = [["1", "GND", "power_in"], ["2", "OUT", "power_out"], ["3", "IN", "power_in"], ["4", "SHDN", "input"]];
  const SOT89_PADS: PadSpec[] = [["1", -3, 2], ["2", -3, 0], ["3", -3, -2], ["4", 3, 0]];

  test("swaps a regulator with another pinout, keeps circuit and board position, and undoes it", async () => {
    await place(addComponent("Regulator", REGULATOR, SOT23_5));
    const other = addComponent("LDO-89", SOT89, SOT89_PADS);
    getSharedSqlite().query("UPDATE library_components SET manufacturer_part_number = 'LDO89-33' WHERE id = ?").run(other);
    await wire([{ source: "U1.IN", target: { net: "VIN" } }, { source: "U1.GND", target: { net: "GND" } }, { source: "U1.EN", target: { net: "VIN" } }, { source: "U1.OUT", target: { net: "+3V3" } }]);
    await client.call("pcb_place", { moves: [{ ref: "U1", x_mm: 5, y_mm: -5, rotation_deg: 90 }] });
    const [before, circuit] = [await board(), await schematic()];

    const refused = await client.call("designer_replace_part", { replacements: [{ refs: ["U1"], component: "ldo-89" }] });
    expect(refused.isError).toBe(true);
    // Pin 3 (EN) must not take over IN's number, which is taken; nothing is called EN.
    expect(refused.data.errorMessage).toBe("Nothing was changed. U1: LDO-89 has no matching pin for 3 (EN) on VIN; its pins: 1 (GND), 2 (OUT), 3 (IN), 4 (SHDN). Say which pin takes over with pin_map, or remove that connection first.");

    const args = { replacements: [{ refs: ["U1"], component: "LDO-89", pin_map: { EN: "SHDN" } }] };
    const tried = await client.call("designer_replace_part", { ...args, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", replaced: [{ ref: "U1", component: "LDO-89" }] });
    expect([await board(), await schematic()]).toEqual([before, circuit]);

    const swapped = await client.call("designer_replace_part", args);
    expect(swapped.data).toMatchObject({ status: "applied", design_revision: circuit.revision + 1,
      replaced: [{ ref: "U1", component: "LDO-89", component_before: "Regulator", footprint: "LDO-89_FP", footprint_before: "Regulator_FP", pin_changes: [
        { was: "1 (IN)", is: "3 (IN)", net: "VIN", matched_by: "name" }, { was: "2 (GND)", is: "1 (GND)", net: "GND", matched_by: "name" },
        { was: "3 (EN)", is: "4 (SHDN)", net: "VIN", matched_by: "request" }, { was: "5 (OUT)", is: "2 (OUT)", net: "+3V3", matched_by: "name" }] }] });
    expect(swapped.data.replaced[0].check_pins).toBeUndefined();
    // Turned by 90 degrees: pad 3 at (-3, -2) lands at (2, -3) from the centre.
    expect(swapped.data.placed).toMatchObject([{ ref: "U1", at_mm: [5, -5], rotation_deg: 90, side: "top", pads: { 3: { at_mm: [7, -8], net: "VIN" }, 1: { net: "GND" }, 2: { net: "+3V3" }, 4: { net: "VIN" } } }]);
    expect((await client.domain.designer.getBomProjection(designId))!.rows.find((row) => row.refdesList === "U1")).toMatchObject({ manufacturerPartNumber: "LDO89-33" });

    await client.call("designer_undo", { editor: "schematic" });
    expect(layout(await board())).toEqual(layout(before));
    expect(content(await schematic())).toEqual(content(circuit));
  });

  test("replaces several parts in one step, says what was matched by number only, and names unknown components", async () => {
    const other = addComponent("Cap2", [["1", "PLUS", "passive"], ["2", "MINUS", "passive"], ["3", "TAB", "passive"]], [["1", -2, 0], ["2", 2, 0], ["3", 0, 2]]);
    const { revision } = await schematic();
    const swapped = await client.call("designer_replace_part", { replacements: [{ refs: ["C1", "C2"], component: other }] });
    expect(swapped.data).toMatchObject({ status: "applied", design_revision: revision + 1, replaced: [{ ref: "C1", component_before: "Parity Capacitor", open_pins: ["3 (TAB)"] }, { ref: "C2" }] });
    expect(swapped.data.replaced[0].check_pins).toContain("is now 1 (PLUS)");
    expect((await schematic()).nets.filter((net) => net.pinIds.length > 1).map((net) => [net.name, net.pinIds.length]).sort()).toEqual([["GND", 2], ["VIN", 2]]);

    const unknown = await client.call("designer_replace_part", { replacements: [{ refs: ["C1"], component: "Cap" }] });
    expect(unknown.data.errorMessage).toContain(`The library has no component "Cap". Did you mean: `);
    expect(unknown.data.errorMessage).toContain(`Cap2 (${other})`);
    const twice = await client.call("designer_replace_part", { replacements: [{ refs: ["C1", "C1"], component: other }] });
    expect(twice.data.errorMessage).toContain("C1 is named twice.");
    client.settings.mcpAllowWrites = false;
    await expect(client.call("designer_replace_part", { replacements: [{ refs: ["C1"], component: other }] })).rejects.toThrow();
  });
});

describe("designer_set_footprint and designer_replace_part", () => {
  const CAP2: [PinSpec[], PadSpec[]] = [[["1", "PLUS", "passive"], ["2", "MINUS", "passive"], ["3", "TAB", "passive"]], [["1", -2, 0], ["2", 2, 0], ["3", 0, 2]]];

  test("say that an action_id was used for something else", async () => {
    const other = addComponent("Cap2", ...CAP2);
    await addFootprint(client.domain.componentId, "C_0402", "0402", [["1", -0.48, 0, 0.5], ["2", 0.48, 0, 0.5]]);
    const change = (refs: string[]) => client.call("designer_set_footprint", { changes: [{ refs, footprint: "0402" }], action_id: "size_caps_1" });
    const swap = (refs: string[]) => client.call("designer_replace_part", { replacements: [{ refs, component: other }], action_id: "swap_caps_1" });
    for (const call of [change, swap]) {
      expect((await call(["C1"])).data.status).toBe("applied");
      const before = await schematic();
      const reused = await call(["C2"]);
      expect(reused.isError).toBe(true);
      expect(JSON.stringify(reused.data)).toMatch(/OPERATION_IDENTITY_CONFLICT.*This action_id was already used by designer_(set_footprint|replace_part) with other arguments\. Use a new one\./);
      expect(await schematic()).toEqual(before);
    }
  });

  test("refuse in a real run as in a dry run, when a new pin would touch another net", async () => {
    const other = addComponent("Cap2", ...CAP2);
    const args = { replacements: [{ refs: ["C1"], component: other }] };
    await client.call("designer_replace_part", args);
    const tab = (await schematic()).parts.find((part) => part.reference === "C1")!.pins.find((pin) => pin.number === "3")!.worldPositionNm;
    await client.call("designer_undo", { editor: "schematic" });
    await byUser("schematic", { type: "place_gnd_port", positionNm: tab });
    const before = await schematic();
    const tried = await client.call("designer_replace_part", { ...args, dry_run: true });
    expect(tried.data).toMatchObject({ status: "refused", errorCode: "INVALID_WIRE_PATH", errorMessage: expect.stringContaining("Move the component to a free place in the schematic") });
    expect((await client.call("designer_replace_part", args)).data).toEqual(tried.data);
    expect(await schematic()).toEqual(before);
  });

  test("take the reference as it is written when another differs only in case", async () => {
    const parts = (await schematic()).parts;
    // The editor refuses this today; designs from before that, and imported ones, can have it.
    getSharedSqlite().query("UPDATE designer_schematic_parts SET reference = 'c1' WHERE id = ?").run(parts.find((part) => part.reference === "C2")!.id);
    const [upper, lower] = ["C1", "c1"].map((ref) => parts.find((part) => part.reference === (ref === "C1" ? "C1" : "C2"))!.id);
    const other = addComponent("Cap2", ...CAP2);
    const swapped = await client.call("designer_replace_part", { replacements: [{ refs: ["C1"], component: other }] });
    expect(swapped.data).toMatchObject({ status: "applied", replaced: [{ ref: "C1" }] });
    const now = (await schematic()).parts;
    expect(now.find((part) => part.id === upper)!.componentId).toBe(other);
    expect(now.find((part) => part.id === lower)!.componentId).toBe(client.domain.componentId);
  });

  test("put the pads of a through-hole part on the bottom where the new footprint has them", async () => {
    const connector = async (name: string, pins: PinSpec[], pads: Array<[string, number, number]>) => String((await client.call("library_create_component", { name, description: name, reference_prefix: "J",
      pins: pins.map(([number, pin, type]) => ({ number, name: pin, type })), footprint: { name: `${name}_FP`, pads: pads.map(([number, x, y]) => ({ number, at_mm: [x, y], size_mm: [1.7, 1.7], shape: "circle", drill_mm: 1 })) } })).data.componentId);
    await place(await connector("CONN3", [["1", "V", "passive"], ["2", "G", "passive"]], [["1", 0, 0], ["2", 2.54, 0]]));
    await connector("CONN4", [["1", "G", "passive"], ["2", "V", "passive"]], [["1", -3, 1], ["2", -1, 1]]);
    await wire([{ source: "J1.V", target: { net: "VIN" } }, { source: "J1.G", target: { net: "GND" } }]);
    await client.call("pcb_place", { moves: [{ ref: "J1", x_mm: 5, y_mm: -5, rotation_deg: 90, side: "bottom" }] });
    const swapped = await client.call("designer_replace_part", { replacements: [{ refs: ["J1"], component: "CONN4" }] });
    // By hand: seen from below x is mirrored, (-3, 1) becomes (3, 1); turned by 90 degrees that is (-1, 3) from the centre.
    expect(swapped.data.placed).toMatchObject([{ ref: "J1", at_mm: [5, -5], rotation_deg: 90, side: "bottom", pads: { 1: { at_mm: [4, -2], net: "GND" }, 2: { at_mm: [4, -4], net: "VIN" } } }]);
  });
});

describe("designer_rename_design", () => {
  test("changes the name only, and says so when another design has it", async () => {
    const before = await schematic();
    const renamed = await client.call("designer_rename_design", { name: " Motor driver rev B " });
    expect(renamed.data).toMatchObject({ status: "renamed", designId, name: "Motor driver rev B", name_before: "Board" });
    expect((await client.domain.designer.getDesign(designId))!.head.name).toBe("Motor driver rev B");
    expect(await schematic()).toEqual(before);
    expect((await client.call("designer_rename_design", { name: "Motor driver rev B" })).data.status).toBe("unchanged");

    const other = await client.domain.designer.createDesign({ name: "Other" });
    const twin = await client.call("designer_rename_design", { designId: other.id, name: "motor driver rev b" });
    expect(twin.data.notes[0]).toContain(designId);
    expect((await client.call("designer_rename_design", { name: "  " })).data.errorMessage).toContain("The name is empty. Nothing was changed.");
    expect((await client.call("designer_rename_design", { name: "Motor\ndriver" })).data.errorMessage).toContain("line break");
    client.settings.mcpAllowWrites = false;
    await expect(client.call("designer_rename_design", { name: "X" })).rejects.toThrow();
    expect((await client.domain.designer.getDesign(designId))!.head.name).toBe("Motor driver rev B");
  });
});
