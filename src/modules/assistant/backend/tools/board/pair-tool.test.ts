import { afterEach, describe, expect, test } from "bun:test";
import { validatePath } from "../../../../../shared/pcb-geometry/pcb-trace-geometry";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";
import { pairTool } from "./pair-tool";

/** C1 to C2 is the pair; C3 and C4 stand in its way or hang on it as another part. */
const NETS: Record<string, string> = { "C1.1": "D_P", "C2.1": "D_P", "C1.2": "D_N", "C2.2": "D_N", "C3.1": "CLK", "C4.1": "CLK", "C3.2": "DAT", "C4.2": "DAT" };
let fixture: BoardFixture;

const call = (name: string, args: Record<string, unknown>) => fixture.client.call(name, args);
const setUp = async (places: Array<[string, number, number, number]>, nets = NETS) => {
  fixture = await capacitorBoard((pad) => nets[pad]!);
  await call("pcb_place", { moves: places.map(([ref, x_mm, y_mm, rotation_deg]) => ({ ref, x_mm, y_mm, rotation_deg })) });
  await call("pcb_set_rules", { diff_pairs: [{ p: "D_P", n: "D_N", name: "D", gap_mm: 0.25, max_skew_mm: 0.5, width_mm: 0.2 }] });
};
const route = (args: Record<string, unknown> = {}) => call("pcb_route_pair", { pair: "D", stops: ["C1", "C2"], ...args });
const findings = async () => (await fixture.client.domain.designer.runDrc(fixture.designId))!.violations.filter((item) => item.severity === "error" && item.code !== "UNCONNECTED_NET" || /LENGTH|SKEW|DIFF_PAIR|DANGLING/.test(item.code)).map((item) => `${item.code}: ${item.message}`);

afterEach(() => fixture.client.close());

const ROW: Array<[string, number, number, number]> = [["C1", -15, 5, 90], ["C2", 15, 2, 90], ["C3", -15, -10, 90], ["C4", 15, -10, 90]];
const tracks = async () => (await fixture.board()).traces;
/** Tracks of CLK on both sides, so that no via leads past them. */
const wall = (points: Array<[number, number]>, layers = ["F.Cu", "B.Cu"]) => call("pcb_edit_copper", { tracks: layers.map((layer) => ({ net: "CLK", layer, points })) });

/** U1 at 0, 0 in the way of the pair: in on pins 1 and 2, out on 4 and 3 at the other side of the part. */
const addProtector = async (rotation_deg: number) => {
  const pads = [[-2.7, 0.95], [-2.7, -0.95], [2.7, -0.95], [2.7, 0.95]].map((at_mm, index) => ({ number: String(index + 1), at_mm, size_mm: [1.5, 0.6] }));
  const made = await call("library_create_component", { name: "ESD", description: "Protection of two lines", reference_prefix: "U", pins: pads.map(({ number }) => ({ number, name: `IO${number}`, type: "passive" })), footprint: { name: "ESD-4", body_mm: [3.5, 3], pads } });
  await call("designer_place_components", { action_id: "place_U1", components: [{ componentId: made.data.componentId, quantity: 1 }] });
  await call("schematic_connect", { nets: [{ net: "D_P", pins: ["U1.1", "U1.4"] }, { net: "D_N", pins: ["U1.2", "U1.3"] }] });
  await call("pcb_place", { moves: [{ ref: "U1", x_mm: 0, y_mm: 0, rotation_deg }] });
};

describe("pcb_route_pair", () => {
  test("side by side at the gap from pads to pads, the same on both nets, as one undo step", async () => {
    await setUp(ROW);
    const { revision } = await fixture.board();
    expect((await route({ dry_run: true })).data).toMatchObject({ status: "dry_run", routing: { pair: "D", width_mm: 0.2, gap_mm: 0.25 } });
    expect(await tracks()).toEqual([]);
    const { data } = await route({ action_id: "pair_D_1" });
    expect(data).toMatchObject({ status: "applied", warnings: [], drc: { new_count: 0 }, connections: { open: 2, open_before: 4 } });
    expect(data.routing.legs).toHaveLength(1);
    expect(data.routing.legs[0]).toMatchObject({ from: "C1.1 / C1.2", to: "C2.1 / C2.2", layers: ["F.Cu"], vias: 0, difference_mm: 0 });
    expect(data.routing.legs[0].uncoupled_mm).toBeLessThan(1);
    expect(data.routing.whole_pair).toMatchObject({ difference_mm: 0, target_gap_mm: 0.25, smallest_gap_mm: 0.25, off_target_mm: 0 });
    expect((await fixture.board()).revision).toBe(revision + 1);
    const laid = await tracks();
    expect(laid.map((trace) => trace.widthMm)).toEqual([0.2, 0.2]);
    for (const trace of laid) expect(validatePath(trace.pointsNm, "manhattan-45")).toBeNull();
    expect(await findings()).toEqual([]);

    expect((await route({ action_id: "pair_D_1" })).isError).toBe(false);
    expect((await route()).data.errorMessage).toContain("C1.1 and C2.1, C1.2 and C2.2 are joined already, by copper on the board or by the legs before: one more way makes a loop. Leave this leg out, or set replace_existing");
    const again = await route({ replace_existing: true, through: [[0, 10]] });
    expect(again.data).toMatchObject({ status: "applied", drc: { new_count: 0 } });
    const moved = await tracks();
    expect(moved).toHaveLength(2);
    expect(moved.every((trace) => trace.pointsNm.some(({ y }) => y > 9.5e6))).toBe(true);
    expect(await findings()).toEqual([]);
    await call("designer_undo", { editor: "pcb", steps: 2 });
    expect(await tracks()).toEqual([]);
  });

  test("on the bottom side, around the tracks of another net", async () => {
    await setUp(ROW);
    await call("pcb_place", { moves: ["C1", "C2"].map((ref) => ({ ref, side: "bottom" })) });
    await wall([[0, -14], [0, 10]], ["B.Cu"]);
    const { data } = await route({ layers: ["B.Cu"] });
    expect(data).toMatchObject({ status: "applied", routing: { legs: [{ layers: ["B.Cu"], vias: 0 }] } });
    expect(data.routing.legs[0].uncoupled_mm).toBeLessThan(1);
    expect((await findings()).filter((item) => !item.startsWith("TRACK_DANGLING"))).toEqual([]);
  });

  test("changes layer with two vias side by side where the way is closed", async () => {
    await setUp(ROW);
    await wall([[0, -14.2], [0, 14.2]], ["F.Cu"]);
    const closed = await route({ layers: ["F.Cu"] });
    expect(closed.data).toMatchObject({ ok: false, errorCode: "no_way", blocked_by: [{ layer: "F.Cu" }] });
    expect(closed.data.errorMessage).toContain("allow another layer");
    const { data } = await route();
    expect(data).toMatchObject({ status: "applied", routing: { legs: [{ layers: ["F.Cu", "B.Cu"], vias: 4 }] } });
    expect(JSON.stringify(data.warnings)).toContain("put ground vias beside each place");
    expect((await findings()).filter((item) => !item.startsWith("TRACK_DANGLING"))).toEqual([]);
    expect(data.routing.whole_pair.difference_mm).toBeLessThan(0.5);
  });

  test("goes round a closed layer on the other side of the board, not through the planes", async () => {
    await setUp(ROW);
    await call("pcb_set_board", { layer_count: 4 });
    await call("pcb_edit_areas", { zones: [{ net: "DAT", layers: ["In1.Cu", "In2.Cu"], whole_board: true }] });
    await wall([[0, -14.2], [0, 14.2]], ["F.Cu"]);
    const outside = (await route()).data;
    expect(outside).toMatchObject({ status: "applied", routing: { legs: [{ layers: ["F.Cu", "B.Cu"], vias: 4 }] } });
    expect(JSON.stringify(outside.warnings)).not.toContain("Part of the pair lies on");
  });

  test("over an inner layer: says that the two lengths can no longer be compared", async () => {
    await setUp(ROW);
    await call("pcb_set_board", { layer_count: 4 });
    await wall([[0, -14.2], [0, 14.2]]);
    const { data } = await route();
    expect(data).toMatchObject({ status: "applied", routing: { legs: [{ layers: ["F.Cu", "In1.Cu"], vias: 4, difference_mm: 0 }] } });
    expect(JSON.stringify(data.warnings)).toContain("Part of the pair lies on In1.Cu.");
    expect(await findings()).toEqual(expect.arrayContaining([expect.stringContaining("NET_LENGTH_UNDEFINED")]));
    const tuned = await call("pcb_tune_length", { pair: "D" });
    expect(tuned.isError).toBe(true);
    expect(tuned.data.errorMessage).toContain("D_P has no length: it changes to an inner layer");
  });

  test("pads the other way round: says so, and changes sides at two vias when allowed", async () => {
    await setUp([["C1", -15, 5, 90], ["C2", 15, 2, 270], ["C3", -15, -10, 90], ["C4", 15, -10, 90]]);
    const around = (await route()).data;
    expect(around).toMatchObject({ status: "applied", routing: { legs: [{ vias: 0 }] } });
    expect(JSON.stringify(around.warnings)).toMatch(/P and N lie the other way round at C2\.1 \/ C2\.2, seen from C1\.1 \/ C1\.2, so the pair goes around the pads .*; with may_swap P and N change sides at two vias/);
    expect((await call("pcb_tune_length", { pair: "D" })).data.status).toBe("applied");
    expect(await findings()).toEqual([]);

    const swapped = (await route({ replace_existing: true, may_swap: true })).data;
    expect(swapped).toMatchObject({ status: "applied", routing: { legs: [{ vias: 4, layers: ["F.Cu", "B.Cu"] }] } });
    expect(swapped.routing.legs[0].layer_changes.filter((change: Record<string, unknown>) => change.p_and_n_change_sides)).toHaveLength(1);
    expect(swapped.routing.legs[0].length_mm[0]).toBeLessThan(around.routing.legs[0].length_mm[0]);
    // Where one net passes the via of the other, the gap is wider for a moment; the result says so.
    expect((await findings()).filter((item) => !item.startsWith("DIFF_PAIR_GAP"))).toEqual([]);
    expect(swapped.routing.whole_pair.off_target_mm).toBeLessThan(0.5);
    expect(JSON.stringify(swapped.warnings)).toContain("The design rule check reports that as DIFF_PAIR_GAP");
  });

  test("does not let P and N cross in silence where that is the only way", async () => {
    await setUp([["C1", -10, 0, 90], ["C2", 10, 0, 270], ["C3", -15, -10, 90], ["C4", 15, -10, 90]]);
    await wall([[-12, -2], [12, -2], [12, 2], [-12, 2], [-12, -2]]);
    const refused = await route();
    expect(refused.data).toMatchObject({ ok: false, errorCode: "pair_must_cross" });
    expect(refused.data.errorMessage).toMatch(/P and N lie the other way round at C1\.1 \/ C1\.2 and C2\.1 \/ C2\.2: .* set may_swap: then they change sides at two vias near \[/);
    const { data } = await route({ may_swap: true });
    expect(data).toMatchObject({ status: "applied", routing: { legs: [{ vias: 4 }] } });
    expect((await findings()).filter((item) => !/^(DIFF_PAIR_GAP|TRACK_DANGLING)/.test(item))).toEqual([]);
  });

  test("one leg after the other over an ESD part", async () => {
    await setUp([["C1", -15, 5, 90], ["C3", 0, 0, 90], ["C2", 15, -5, 90], ["C4", 15, -10, 90]], { ...NETS, "C3.1": "D_P", "C3.2": "D_N" });
    const { data } = await route({ stops: ["C1", ["C3.2", "C3.1"], "C2"] });
    expect(data.routing.legs).toHaveLength(2);
    expect((await findings()).filter((item) => !item.includes("(multi-terminal)"))).toEqual([]);
  });

  test("runs straight through a part whose pins face away, and the other legs go around it", async () => {
    await setUp(ROW);
    await addProtector(180);
    const { data } = await route({ stops: ["C1", ["U1.1", "U1.2"], ["U1.4", "U1.3"], "C2"] });
    expect(data).toMatchObject({ status: "applied", routing: { legs: [{ from: "C1.1 / C1.2" }, { from: "U1.1 / U1.2", to: "U1.4 / U1.3", vias: 0, length_mm: [5.4, 5.4] }, { to: "C2.1 / C2.2" }] } });
    expect((await findings()).filter((item) => !item.includes("(multi-terminal)"))).toEqual([]);
    const tuned = await call("pcb_tune_length", { pair: "D" });
    expect(JSON.stringify(tuned.data.warnings)).toContain("More than two pads on D_P, D_N: the length is that of all tracks of the net together, and the design rule check does not compare the two nets of such a pair.");
  });

  test("no leg runs on top of an earlier one, which would be a loop past the part", async () => {
    await setUp([["C1", -8, 0, 90], ...ROW.slice(1)]);
    await addProtector(180);
    // Leg 1 takes the middle of the part, and a wide track closes the way around it.
    await call("pcb_edit_copper", { tracks: [{ net: "CLK", layer: "F.Cu", width_mm: 2, points: [[-12, 13], [-12, -13], [0, -13], [0, -2.8]] }] });
    const { data } = await route({ stops: ["C1", ["U1.1", "U1.2"], ["U1.4", "U1.3"], "C2"], layers: ["F.Cu"] });
    expect(data).toMatchObject({ ok: false, errorCode: "no_way" });
    expect(data.errorMessage).toMatch(/At U1\.4 \/ U1\.3 the pair .* has no way out of the pads: .* Leg 1 of this call closes the way: turn the part, or name its stops in the other order\./);
    expect(await tracks()).toHaveLength(1);
  });

  test("names what is in the way when there is no way", async () => {
    await setUp(ROW);
    await wall([[0, -14.2], [0, 14.2]]);
    const { data } = await route();
    expect(data).toMatchObject({ ok: false, errorCode: "no_way" });
    expect(data.errorMessage).toContain("There is no way for the pair (2 x 0.2 mm, gap 0.25 mm) from C1.1 / C1.2 to C2.1 / C2.2. In the way: track");
    expect(data.blocked_by[0].what).toContain("(CLK)");
    expect((await tracks()).length).toBe(2);

    await call("designer_undo", { editor: "pcb" });
    await wall([[-16.6, 2], [-13.4, 2], [-13.4, 8], [-16.6, 8], [-16.6, 2]], ["F.Cu"]);
    const shut = (await route()).data;
    expect(shut.errorMessage).toContain("At C1.1 / C1.2 the pair (2 x 0.2 mm, gap 0.25 mm) has no way out of the pads");
    expect(shut.blocked_by).toHaveLength(1);
    expect(shut.blocked_by[0].what).toContain("(CLK)");
  });

  test("refuses what cannot be a pair, with the way out", async () => {
    await setUp(ROW);
    for (const [args, reason] of [
      [{ pair: "USB" }, "No differential pair USB. This board has: D."],
      [{ stops: ["C1", "C3"] }, "C3 has no pad on D_P and no pad on D_N. Give a component that is on both nets."],
      [{ stops: ["C1", ["C2.1", "C3.1"]] }, "C2.1 is on D_P and C3.1 is on CLK. A stop needs one pad on D_P and one on D_N."],
      [{ stops: ["C1", "C2", "C1"], through: [[0, 0]] }, "through goes with two stops."],
      [{ stops: ["C1", "C1"] }, "Stops 1 and 2 have the same pad C1.1. A leg goes from two pads to two others."],
      [{ stops: ["C1", "C2", "C1"], replace_existing: true }, "C2.1 and C1.1, C2.2 and C1.2 are joined already, by copper on the board or by the legs before: one more way makes a loop. Leave this leg out."],
      [{ gap_mm: 0.05 }, "A gap of 0.05 mm is less than the 0.25 mm clearance between D_P and D_N."],
      [{ layers: ["B.Cu"] }, "C1.1 / C1.2: these pads are on F.Cu. Allow that layer."],
    ] as const) {
      const { isError, data } = await route(args);
      expect(isError).toBe(true);
      expect(String(data.errorMessage)).toContain(reason);
    }
    // The same point twice is one point.
    expect((await route({ through: [[0, 8], [0, 8]], dry_run: true })).data.status).toBe("dry_run");
    const inPad = (await route({ through: [[-15, -10.7]], layers: ["F.Cu"] })).data;
    expect(inPad).toMatchObject({ errorCode: "no_way" });
    expect(inPad.errorMessage).toMatch(/At through\[0\] there is no room for the pair .* In the way: pad C3\./);
    expect(await tracks()).toEqual([]);
  });

  test("the schema stays small", () => {
    expect(JSON.stringify(pairTool({} as never).definition.inputSchema).length).toBeLessThan(5_000);
  });
});
