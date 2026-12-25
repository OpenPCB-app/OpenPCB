import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DESIGNER_EDITOR_SESSIONS, type DesignerPcbSetDesignRulesCommand } from "../../../../../sdks/designer";
import { mcpTestClient } from "../../agentkit/mcp-test-client";
import type { BoardToolDeps } from "./board-edit";
import { rulesTool } from "./rules-tool";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
let designId: string;

const NETS = { "C1.1": "VIN", "C2.1": "VIN", "C3.1": "USB_DP", "C4.1": "USB_DM", "C1.2": "GND", "C2.2": "GND", "C3.2": "GND", "C4.2": "GND" };

/** Four capacitors on the nets above. By their names VIN is in class Power, GND in class GND and the two USB nets in the default class. */
beforeEach(async () => {
  client = await mcpTestClient();
  designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  await client.call("designer_place_components", { action_id: `place_caps_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 4 }] });
  const wired = await client.call("designer_propose_schematic_edits", { action_id: `wire_caps_${designId}`, title: "Wire", summary: "Wire", wires: Object.entries(NETS).map(([source, net]) => ({ source, target: { net } })) });
  expect(wired.data.status).toBe("ok");
});
afterEach(() => client.close());

const board = async () => (await client.domain.designer.getPcbProjection(designId))!;
const undo = () => client.domain.designer.undo(designId, DESIGNER_EDITOR_SESSIONS.pcb);
const setRules = (args: Record<string, unknown>) => client.call("pcb_set_rules", args);
const change = (data: Record<string, any>, what: string) => data.changes.find((item: { what: string }) => item.what === what);
const classRow = (data: Record<string, any>, name: string) => data.classes.find((item: { class: string }) => item.class === name);

describe("pcb_set_rules", () => {
  test("creates and changes classes, assigns nets by pattern and counts the copper that no longer fits", async () => {
    await client.call("pcb_edit_copper", { skip_drc: true, tracks: [{ net: "VIN", layer: "F.Cu", width_mm: 0.5, points: [[-20, 10], [-10, 10]] }, { net: "VIN", layer: "F.Cu", width_mm: 1, points: [[-20, 12], [-10, 12]] }],
      vias: [{ net: "VIN", x_mm: -15, y_mm: -10 }] });
    const before = await board();
    const set = await setRules({
      classes: [{ name: "USB", track_width_mm: 0.3, nets: ["USB_*"] }, { name: "power", track_width_mm: 0.8, via_diameter_mm: 1, via_drill_mm: 0.5, nets: ["USB_DM", "VIN"] }],
    });
    expect(set.data).toMatchObject({ status: "applied", design_revision: before.revision + 1 });
    expect(change(set.data, "class Power track_width_mm")).toEqual({ what: "class Power track_width_mm", before: 0.5, after: 0.8 });
    // What was left out comes from the default class.
    expect(change(set.data, "class USB")).toEqual({ what: "class USB", before: null, after: { track_width_mm: 0.3, clearance_mm: 0.25, via_diameter_mm: 0.8, via_drill_mm: 0.4, via_protection: "tented" } });
    expect(set.data.assigned).toMatchObject([{ nets: "USB_*", class: "USB", matched: 2 }, { nets: "USB_DM", class: "Power", matched: 1, names: ["USB_DM"] }, { nets: "VIN", class: "Power", matched: 1 }]);
    expect(set.data.matched_more_than_once).toEqual([{ net: "USB_DM", patterns: ["USB_* → USB", "USB_DM → Power"], now: "Power" }]);
    expect(set.data.moved_nets).toEqual({ "Default → USB": ["USB_DP"], "Default → Power": ["USB_DM"] });
    // One of the two tracks is 0.5 mm wide, and the via was made 0.8 / 0.4 mm.
    expect(classRow(set.data, "Power")).toMatchObject({ nets: 2, tracks_narrower: 1, vias_smaller: 1 });
    expect(classRow(set.data, "GND")).toMatchObject({ nets: 1, names: ["GND"], tracks_narrower: 0, vias_smaller: 0 });
    expect(set.data.weakened_checks).toBeUndefined();

    await undo();
    expect((await board()).board).toEqual(before.board);
  });

  test("a dry run stores nothing, and rules that hold already are reported as unchanged", async () => {
    const before = await board();
    const tried = await setRules({ clearances: { copper_to_copper_mm: 0.3, via_to_via_mm: 0.35 }, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", design_revision: before.revision });
    expect(change(tried.data, "clearances.track_to_pad_mm")).toMatchObject({ before: 0.25, after: 0.3 });
    expect(change(tried.data, "clearances.via_to_via_mm")).toMatchObject({ before: 0.3, after: 0.35 });
    expect(await board()).toEqual(before);
    expect((await setRules({ classes: [{ name: "auto", nets: ["nothing", "VIN"] }] })).isError).toBe(true);
    expect((await setRules({ classes: [{ name: "Power", track_width_mm: 0.5 }, { name: "auto", nets: ["VIN"] }] })).data).toMatchObject({ status: "unchanged", assigned: [{ nets: "VIN", matched: 1 }], changes: [] });
  });

  test("a class in use goes only with a replacement", async () => {
    await setRules({ classes: [{ name: "USB", track_width_mm: 0.3, nets: ["USB_*"] }], scoped_rules: [{ name: "USB apart", kind: "clearance", value_mm: 0.4, classes: ["USB"] }] });
    const before = await board();
    const refused = await setRules({ remove: { classes: ["USB"] } });
    expect(refused.data.errorMessage).toContain("Class USB is in use by 2 net(s): ");
    expect(refused.data.errorMessage).toContain("scoped rule(s) USB apart. Say which class takes over: move_nets_to.");
    expect((await setRules({ remove: { classes: ["Default"], move_nets_to: "Power" } })).data.errorMessage).toContain("Default is the default class");
    expect(await board()).toEqual(before);

    const removed = await setRules({ remove: { classes: ["USB"], move_nets_to: "Power" } });
    expect(removed.data.moved_nets).toEqual({ "USB → Power": expect.arrayContaining(["USB_DP", "USB_DM"]) });
    const after = (await board()).board;
    expect(after.netClasses.map((item) => item.name)).toEqual(["Default", "Power", "GND"]);
    expect(after.drcRules![0]!.scopes).toEqual([{ kind: "netClass", netClassIds: ["power"] }]);
    await undo();
    expect((await board()).board).toEqual(before.board);
  });

  test("says which checks an edit made weaker", async () => {
    const set = await setRules({ minimums: { track_width_mm: 0.05 }, severities: { track_dangling: "ignore" },
      scoped_rules: [{ name: "Tight", kind: "clearance", value_mm: 0.12, area: { x1_mm: 0, y1_mm: 0, x2_mm: 5, y2_mm: 5 } }] });
    expect(set.data.status).toBe("applied");
    expect(set.data.weakened_checks).toEqual([
      expect.stringMatching(/^minimums\.track_width_mm is 0\.05 mm; JLCPCB.* makes 0\.1 mm at the least\.$/),
      expect.stringContaining("TRACK_DANGLING is turned off"),
      expect.stringContaining("scoped rule Tight lets clearance go down to 0.12 mm where the board asks for up to"),
    ]);
    expect((await board()).board).toMatchObject({ drcSeverityOverrides: { TRACK_DANGLING: "ignore" }, drcRules: [{ name: "Tight", scopes: [{ kind: "area", polygonMm: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }, { x: 0, y: 5 }] }] }] });
    // Said once, when it happens; a later edit that weakens nothing does not repeat it.
    const back = await setRules({ severities: { TRACK_DANGLING: "default" } });
    expect(back.data.weakened_checks).toBeUndefined();
    expect((await board()).board.drcSeverityOverrides ?? {}).toEqual({});
  });

  test("a differential pair gets its width in a class of its own, and a gap that DRC would refuse is stopped", async () => {
    const before = await board();
    const pair = { p: "USB_DP", n: "USB_DM", name: "USB", gap_mm: 0.2, width_mm: 0.3, max_skew_mm: 0.1 };
    const wide = { name: "wide", kind: "clearance", value_mm: 0.3, nets: ["USB_DP"] };
    const byRule = await setRules({ diff_pairs: [pair], scoped_rules: [wide] });
    expect(byRule.data.errorMessage).toContain("its gap 0.2 mm is below the 0.3 mm that scoped rule wide asks for");
    const byFloor = await setRules({ diff_pairs: [{ ...pair, gap_mm: 0.09 }] });
    expect(byFloor.data.errorMessage).toContain("its gap 0.09 mm is below the 0.1 mm that minimums.clearance_floor_mm asks for");
    expect(await board()).toEqual(before);

    // Below the 0.25 mm clearance of the board and the class.
    const set = await setRules({ diff_pairs: [pair] });
    expect(set.data.status).toBe("applied");
    expect(classRow(set.data, "USB")).toMatchObject({ track_width_mm: 0.3, nets: 2 });
    expect((await board()).board.diffPairs).toMatchObject([{ name: "USB", gapMm: 0.2, maxSkewMm: 0.1 }]);
    // The pair is found by its nets in either order, and its class is changed, not made again.
    const wider = await setRules({ diff_pairs: [{ p: "USB_DP", n: "USB_DM", width_mm: 0.35 }] });
    expect(wider.data.changes).toEqual([{ what: "class USB track_width_mm", before: 0.3, after: 0.35 }]);
    // The class of the pair follows its gap.
    const spread = await setRules({ diff_pairs: [{ p: "USB_DP", n: "USB_DM", gap_mm: 0.25 }] });
    expect(spread.data.changes).toEqual([{ what: "class USB pair_gap_mm", before: 0.2, after: 0.25 }, { what: "pair USB gap_mm", before: 0.2, after: 0.25 }]);
    const gone = await setRules({ remove: { pairs: ["usb"] } });
    expect(gone.data.status).toBe("applied");
    expect((await board()).board.diffPairs ?? []).toEqual([]);
  });

  test("length groups and class currents", async () => {
    expect((await setRules({ length_groups: [{ name: "Data", nets: ["USB_*"] }] })).data.errorMessage).toContain("needs nets and tolerance_mm");
    const set = await setRules({ length_groups: [{ name: "Data", nets: ["USB_*"], tolerance_mm: 0.5 }], classes: [{ name: "Power", current_a: 2, voltage_v: 12 }], temperature_rise_c: 10 });
    expect(change(set.data, "length group Data")).toMatchObject({ after: { target_mm: "longest", tolerance_mm: 0.5 } });
    expect(change(set.data, "temperature_rise_c")).toMatchObject({ after: 10 });
    await setRules({ length_groups: [{ name: "data", target_mm: 40 }], classes: [{ name: "Power", voltage_min_v: -5, voltage_max_v: 12 }] });
    const after = (await board()).board;
    expect(after.lengthMatchGroups).toMatchObject([{ name: "Data", target: { kind: "absolute", mm: 40 }, toleranceMm: 0.5 }]);
    const power = after.netClasses.find((item) => item.name === "Power")!;
    expect(power).toMatchObject({ currentA: 2, voltageMinV: -5, voltageMaxV: 12 });
    expect(power.voltageV).toBeUndefined();
  });

  test("refuses rules that contradict each other, and names a rule without effect", async () => {
    const before = await board();
    for (const [args, reason] of [
      [{ classes: [{ name: "Power", via_diameter_mm: 0.8, via_drill_mm: 0.8 }] }, "the via drill 0.8 mm is not smaller than the via diameter 0.8 mm"],
      [{ classes: [{ name: "Power", track_width_mm: 0.15 }] }, "track_width_mm 0.15 mm is below the board minimum 0.2 mm"],
      [{ minimums: { via_diameter_mm: 0.9 } }, "class Default: via_diameter_mm 0.8 mm is below the board minimum 0.9 mm"],
      [{ classes: [{ name: "Power", voltage_v: 5, voltage_min_v: 0, voltage_max_v: 5 }] }, "a constant voltage_v or a range, not both"],
    ] as const) {
      const reply = await setRules(args);
      expect(reply.isError).toBe(true);
      expect(reply.data.errorMessage).toContain(reason);
    }
    expect(await board()).toEqual(before);
    // Both values together are fine.
    expect((await setRules({ minimums: { track_width_mm: 0.15 }, classes: [{ name: "Power", track_width_mm: 0.15 }] })).data.status).toBe("applied");
    const idle = await setRules({ classes: [{ name: "GND", clearance_mm: 0.15 }] });
    expect(idle.data.weakened_checks).toBeUndefined();
    expect(idle.data.rules_without_effect).toEqual(["class GND clearance_mm 0.15: the board clearances ask for 0.25 mm or more, and the larger one counts. To relax the board clearance for this class, use a scoped clearance rule. The board floor still applies."]);
    // The board floor is 0.1 mm, which is also what the preset makes.
    const floored = await setRules({ clearances: { via_to_via_mm: 0.05 } });
    expect(floored.data.rules_without_effect).toEqual(["clearances.via_to_via_mm 0.05: minimums.clearance_floor_mm is 0.1 mm, and nothing goes below it."]);
    expect(floored.data.weakened_checks).toHaveLength(1);
  });

  test("one call replaces a pair, a group or a scoped rule of the same name", async () => {
    await setRules({ diff_pairs: [{ p: "USB_DP", n: "VIN", name: "USB" }], length_groups: [{ name: "Data", nets: ["USB_*"], tolerance_mm: 1 }], scoped_rules: [{ name: "Apart", kind: "clearance", value_mm: 0.4, nets: ["VIN"] }] });
    const replaced = await setRules({ remove: { pairs: ["USB"], groups: ["Data"], rules: ["Apart"] }, diff_pairs: [{ p: "USB_DP", n: "USB_DM", name: "USB" }],
      length_groups: [{ name: "Data", nets: ["VIN", "GND"], tolerance_mm: 2 }], scoped_rules: [{ name: "Apart", kind: "clearance", value_mm: 0.5, classes: ["GND"] }] });
    expect(replaced.data.status).toBe("applied");
    const { diffPairs, lengthMatchGroups, drcRules } = (await board()).board;
    expect(diffPairs).toMatchObject([{ name: "USB" }]);
    expect((await board()).netNames[diffPairs![0]!.nNetId]).toBe("USB_DM");
    expect(lengthMatchGroups).toMatchObject([{ name: "Data", toleranceMm: 2 }]);
    expect(drcRules).toMatchObject([{ name: "Apart", constraint: { mm: 0.5 }, scopes: [{ kind: "netClass", netClassIds: ["gnd"] }] }]);
  });

  test("two of the same name, as the editor can store them, are told apart by id", async () => {
    const { revision, netNames } = await board();
    const netIds = Object.keys(netNames).slice(0, 2);
    const command: DesignerPcbSetDesignRulesCommand = { type: "pcb_set_design_rules", lengthMatchGroups: ["first", "other"].map((start) => ({ id: `${start}${"-group".repeat(6)}`.slice(0, 36), name: "Group 2", netIds, target: { kind: "longest" }, toleranceMm: 1 })) };
    expect(await client.domain.designer.dispatchCommand(designId, { commandId: crypto.randomUUID(), sessionId: DESIGNER_EDITOR_SESSIONS.pcb, aggregateId: designId, baseRevision: revision, issuedAt: Date.now(), command })).toMatchObject({ ok: true });
    const [first, other] = command.lengthMatchGroups!;
    expect((await setRules({ length_groups: [{ name: "Group 2", tolerance_mm: 3 }] })).data.errorMessage).toContain(`Group 2 is not unique: 2 carry it. Use an id: ${first!.id}, ${other!.id}.`);
    await setRules({ length_groups: [{ name: other!.id, tolerance_mm: 3 }], remove: { groups: [first!.id] } });
    expect((await board()).board.lengthMatchGroups).toMatchObject([{ id: other!.id, name: "Group 2", toleranceMm: 3 }]);
  });

  test("0 takes a current or a pair gap away, and a value DRC cannot use is named", async () => {
    await setRules({ classes: [{ name: "Power", current_a: 2, pair_gap_mm: 0.3 }] });
    const cleared = await setRules({ classes: [{ name: "Power", current_a: 0, pair_gap_mm: 0 }] });
    expect(cleared.data.changes).toEqual([{ what: "class Power pair_gap_mm", before: 0.3, after: null }, { what: "class Power current_a", before: 2, after: null }]);
    expect((await setRules({ classes: [{ name: "Power", current_a: 0, pair_gap_mm: 0 }] })).data.status).toBe("unchanged");
    const huge = await setRules({ classes: [{ name: "Power", current_a: 1e9 }], dry_run: true });
    expect(huge.data.rules_without_effect).toEqual([expect.stringMatching(/^Power\.currentA: .*no trace of this class is judged/)]);
  });

  test("a scoped rule below the clearance of a class is a weaker check, and making it stricter is not", async () => {
    const relaxed = await setRules({ classes: [{ name: "Power", clearance_mm: 2 }], scoped_rules: [{ name: "Tight", kind: "clearance", value_mm: 0.3, nets: ["USB_*"] }] });
    expect(relaxed.data.weakened_checks).toEqual(["scoped rule Tight lets clearance go down to 0.3 mm where the board asks for up to 2 mm (class Power)."]);
    expect((await setRules({ scoped_rules: [{ name: "Tight", value_mm: 0.4 }] })).data.weakened_checks).toBeUndefined();
    await setRules({ minimums: { track_width_mm: 0.05 } });
    expect((await setRules({ minimums: { track_width_mm: 0.08 } })).data.weakened_checks).toBeUndefined();
    expect((await setRules({ minimums: { track_width_mm: 0.06 } })).data.weakened_checks).toEqual([expect.stringContaining("minimums.track_width_mm is 0.06 mm")]);
    // Lower than before is weaker, also where the factory could make it.
    await setRules({ minimums: { track_width_mm: 0.3 }, classes: [{ name: "Default", track_width_mm: 0.3 }] });
    expect((await setRules({ minimums: { track_width_mm: 0.2 } })).data.weakened_checks).toEqual(["minimums.track_width_mm is now 0.2 mm (was 0.3 mm), so DRC accepts less than before."]);
  });

  test("a contradiction that was there before does not block a rename or a step in the right direction", async () => {
    // The editor stores a class below the board minimum of 0.2 mm.
    const { revision, board: { netClasses } } = await board();
    const command: DesignerPcbSetDesignRulesCommand = { type: "pcb_set_design_rules", netClasses: netClasses.map((item) => item.name === "Power" ? { ...item, traceWidthMm: 0.12 } : item) };
    expect(await client.domain.designer.dispatchCommand(designId, { commandId: crypto.randomUUID(), sessionId: DESIGNER_EDITOR_SESSIONS.pcb, aggregateId: designId, baseRevision: revision, issuedAt: Date.now(), command })).toMatchObject({ ok: true });
    expect((await setRules({ classes: [{ name: "Power", new_name: "Supply" }] })).data.status).toBe("applied");
    expect((await setRules({ classes: [{ name: "Supply", track_width_mm: 0.15 }] })).data.status).toBe("applied");
    expect((await setRules({ classes: [{ name: "Supply", track_width_mm: 0.14 }] })).data.errorMessage).toContain("class Supply: track_width_mm 0.14 mm is below the board minimum 0.2 mm");
  });

  test("a net whose name holds a * is found by that name", async () => {
    await client.call("designer_place_components", { action_id: `place_more_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 1 }] });
    await client.call("designer_propose_schematic_edits", { action_id: `wire_more_${designId}`, title: "Wire", summary: "Wire", wires: [{ source: "C5.1", target: { net: "CS*" } }, { source: "C5.2", target: { net: "CS_A" } }] });
    expect((await setRules({ classes: [{ name: "Power", nets: ["CS*"] }], dry_run: true })).data.moved_nets).toEqual({ "Default → Power": ["CS*"] });
    expect((await setRules({ classes: [{ name: "Power", nets: ["C?_A"] }], dry_run: true })).data.moved_nets).toEqual({ "Default → Power": ["CS_A"] });
  });

  test("null takes the voltage of a class away; 0 V stays a voltage", async () => {
    const voltage = async () => (await board()).board.netClasses.map(({ name, voltageV, voltageMinV, voltageMaxV }) => ({ name, voltageV, voltageMinV, voltageMaxV })).find(({ name }) => name === "Power")!;
    await setRules({ skip_drc: true, classes: [{ name: "Power", voltage_v: 0 }] });
    expect(await voltage()).toMatchObject({ voltageV: 0 });
    const cleared = await setRules({ skip_drc: true, classes: [{ name: "Power", voltage_v: null }] });
    expect(change(cleared.data, "class Power voltage_v")).toEqual({ what: "class Power voltage_v", before: 0, after: null });
    expect((await voltage()).voltageV).toBeUndefined();
    await setRules({ skip_drc: true, classes: [{ name: "Power", voltage_min_v: -5, voltage_max_v: 48 }] });
    expect(await voltage()).toMatchObject({ voltageMinV: -5, voltageMaxV: 48 });
    await setRules({ skip_drc: true, classes: [{ name: "Power", voltage_v: null }] });
    expect(await voltage()).toEqual({ name: "Power", voltageV: undefined, voltageMinV: undefined, voltageMaxV: undefined });
  });

  test("many classes: a call has a limit, and the answer stays short", async () => {
    const classes = (count: number, from = 0) => Array.from({ length: count }, (_, index) => ({ name: `Class ${from + index}`, track_width_mm: 0.3 }));
    expect(JSON.stringify(await setRules({ classes: classes(101) }).catch((error: Error) => error.message))).toContain("classes");
    expect((await board()).board.netClasses.length).toBeLessThan(10);
    const many = await setRules({ skip_drc: true, classes: classes(100) });
    expect(many.data.classes).toHaveLength(40);
    expect(many.data.classes_left_out).toBe((await board()).board.netClasses.length - 40);
  });

  test("explains unknown names", async () => {
    for (const [args, reason] of [
      [{ classes: [{ name: "Powr", nets: ["USB_*"] }] }, "No net class Powr."],
      [{ classes: [{ name: "Power", nets: ["SPI_*"] }] }, "SPI_*"],
      [{ classes: [{ name: "GND", new_name: "power" }] }, "There is a class Power already."],
      [{ classes: [{ name: "Powr", new_name: "Supply" }] }, "No net class Powr to rename."],
      [{ classes: [{ name: "GND", new_name: "Auto" }] }, "a class cannot be called that"],
      [{ classes: [{ name: "GND", voltage_min_v: 50, voltage_max_v: 5 }] }, "voltage_min_v 50 is above voltage_max_v 5"],
      [{ diff_pairs: [{ p: "VIN", n: "vin" }] }, "A pair needs two nets"],
      [{ diff_pairs: [{ p: "USB_DP", n: "USB_DM", name: "X" }, { p: "VIN", n: "GND", name: "x" }] }, "There is a pair X already."],
      [{ scoped_rules: [{ name: "New", kind: "clearance", value_mm: 1, nets: [] }] }, "nets is empty, so the rule would hold nowhere"],
      [{ classes: [{ name: "Power", nets: [""] }] }, "A net name is empty. This board has: "],
      [{ diff_pairs: [{ p: "", n: "USB_DM" }] }, "A net name is empty."],
      [{ classes: [{ name: "Power", track_width_mm: 800_000 }] }, "track_width_mm has the value 800000, but no board is larger than 2000 mm. Give lengths in millimetres."],
      [{ remove: { move_nets_to: "GND" } }, "remove.move_nets_to needs remove.classes"],
      [{ severities: { DANGLING_TRACK: "warning" } }, "Did you mean: TRACK_DANGLING"],
      [{ diff_pairs: [{ p: "USB_DP", n: "USB_DN" }] }, "USB_DN"],
      [{ minimums: { trace_width_mm: 0.2 } }, "minimums has no trace_width_mm. It takes: track_width_mm, "],
      [{ classes: [{ name: " ", track_width_mm: 1 }] }, "A name is empty."],
      [{ severities: { NET_SHORT_CIRCUIT: "ignore" } }, "NET_SHORT_CIRCUIT always stays an error"],
      [{ remove: { rules: ["Tight"] } }, "No scoped rule Tight."],
      [{ scoped_rules: [{ name: "New" }] }, "needs kind and value_mm"],
    ] as const) {
      const reply = await setRules(args);
      expect(reply.isError).toBe(true);
      expect(reply.data.errorMessage).toContain(reason);
    }
    // The schema refuses what cannot be a length before the tool runs.
    expect(JSON.stringify((await setRules({ minimums: { track_width_mm: -1 } }).catch((error: Error) => error.message)))).toMatch(/track_width_mm|minimum/);
  });

  test("is refused in read-only mode and keeps its schema small", async () => {
    const tool = rulesTool({ context: client.domain.ctx, readOnly: true } as unknown as BoardToolDeps);
    const reply = await tool.execute({ limits: {} } as never, { designId, minimums: { track_width_mm: 0.3 } });
    expect(reply.ok).toBe(false);
    expect(JSON.stringify(reply)).toContain("READ_ONLY");
    const { tools } = (await client.rpc("tools/list")).result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
    const { inputSchema } = tools.find((item) => item.name === "pcb_set_rules")!;
    expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(JSON.stringify(inputSchema).length).toBeLessThan(5_000);
  });
});
