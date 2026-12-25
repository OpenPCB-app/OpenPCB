import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { DESIGNER_EDITOR_SESSIONS } from "../../../../../sdks/designer";
import { areasTool } from "./areas-tool";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";

setDefaultTimeout(60_000);

let fixture: BoardFixture;
beforeEach(async () => { fixture = await capacitorBoard(); });
afterEach(() => fixture.client.close());

const edit = (args: Record<string, unknown>) => fixture.client.call("pcb_edit_areas", args);
const area = (x1: number, y1: number, x2: number, y2: number) => ({ x1_mm: x1, y1_mm: y1, x2_mm: x2, y2_mm: y2 });
/** The store lists zones in no fixed order. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test reads whatever the tool answered
const zoneWith = (data: Record<string, any>, key: string, value: unknown) => data.zones.find((zone: Record<string, unknown>) => zone[key] === value);
const byId = (items: ReadonlyArray<{ id: string }>) => items.toSorted((a, b) => a.id < b.id ? -1 : 1);
const undo = () => fixture.client.domain.designer.undo(fixture.designId, DESIGNER_EDITOR_SESSIONS.pcb);

describe("pcb_edit_areas", () => {
  test("a ground plane on both sides is one step, and says that the bottom one connects nothing", async () => {
    const start = await fixture.board();
    const planes = { zones: [{ net: "gnd", layers: ["F.Cu", "bottom"], whole_board: true, pad_connection: "thermal", thermal_gap_mm: 0.3 }] };
    const tried = await edit({ ...planes, dry_run: true });
    expect(tried.data.status).toBe("dry_run");
    expect(tried.data.zones[0].id).toBeUndefined();
    expect(await fixture.board()).toEqual(start);

    const { data } = await edit(planes);
    expect(data).toMatchObject({ status: "applied", design_revision: start.revision + 1, created: { zones: { length: 2 } },
      connections: { open: 3, open_before: 6, changed_nets: [{ net: "GND", before: 3, now: 0 }] }, nets: [{ net: "GND", reaches: "every pad and via of the net" }] });
    const [top, bottom] = [zoneWith(data, "layer", "F.Cu"), zoneWith(data, "layer", "B.Cu")];
    expect(top).toMatchObject({ layer: "F.Cu", region: "whole board", pad_connection: "thermal", thermal_gap_mm: 0.3, thermal_spoke_mm: 0.4, outline_mm2: 1500, islands: 1, clearance_used_mm: 0.5, min_width_used_mm: 0.2,
      connects: { pads: 4, pad_names: ["C1.2", "C2.2", "C3.2", "C4.2"], vias: 0, tracks: 0 } });
    // 49 x 29 before the clearance guard and minimum-width pass.
    expect(bottom.filled_mm2).toBeGreaterThan(1418);
    expect(bottom.filled_mm2).toBeLessThan(1421);
    expect(top.filled_mm2).toBeLessThan(bottom.filled_mm2);
    expect(bottom.connects.pads).toBe(0);
    expect(data.warnings[0]).toContain("Zone GND on B.Cu fills");
    expect(data.warnings[0]).toContain("reaches no pad of GND, so it connects nothing");
    expect(data.summary).toContain("connects nothing");

    // Two vias on GND join it, and the zone then reports them.
    await fixture.client.call("pcb_edit_copper", { vias: [{ net: "GND", x_mm: 0, y_mm: 8 }, { net: "GND", x_mm: 0, y_mm: -8 }] });
    const joined = await edit({ change_zones: [{ id: "board:B.Cu", name: "Ground bottom" }], skip_drc: true });
    expect(joined.data).toMatchObject({ warnings: [], zones: [{ name: "Ground bottom", connects: { pads: 0, vias: 2 } }], nets: [{ net: "GND", reaches: "every pad and via of the net" }] });

    await undo(); await undo(); await undo();
    expect((await fixture.board()).zones).toEqual([]);
  });

  test("polygons, cutouts, keepouts and settings; measured areas match the drawing", async () => {
    // The grid inset costs one step along both perimeters. Only minimum
    // width rounds the four outside corners (w/2 minus 1 µm, pour contract §7).
    const radius = 0.3 / 2 - 0.001;
    const filled = 10 ** 2 - 2 ** 2 - (40 + 8) * 0.0001 - (4 - Math.PI) * radius ** 2;
    const { data } = await edit({ skip_drc: true,
      zones: [{ net: "GND", layers: ["B.Cu"], area: area(10, 10, 0, 0), cutouts: [[[2, 2], [4, 2], [4, 4], [2, 4]]], name: "Pocket", clearance_mm: 0.8, min_width_mm: 0.3, priority: 2, island_removal: "never" },
        { net: "VIN", layers: ["F.Cu"], points: [[-20, -5], [-10, -5], [-10, 5], [-20, 5]] }],
      keepouts: [{ layers: ["F.Cu", "B.Cu"], forbids: ["copperPour", "vias"], area: area(-20, -12, -10, -8), name: "Antenna" }] });
    const [pocket, vin] = [zoneWith(data, "name", "Pocket"), zoneWith(data, "net", "VIN")];
    expect(data.created.zones.toSorted()).toEqual([pocket.id, vin.id].toSorted());
    expect(pocket).toMatchObject({ name: "Pocket", outline_mm2: 96, clearance_mm: 0.8, clearance_used_mm: 0.8, min_width_used_mm: 0.3, priority: 2, island_removal: "never" });
    expect(Math.abs(pocket.filled_mm2 - filled)).toBeLessThan(0.01);
    expect(vin.connects.pad_names).toEqual(["C1.1"]);
    expect(data.nets).toContainEqual({ net: "VIN", not_reached: { pads: 3, outside_outline: ["C2.1", "C3.1", "C4.1"] } });
    expect(data.nets).toContainEqual({ net: "GND", not_reached: { pads: 4, on_other_layers: ["C1.2", "C2.2", "C3.2", "C4.2"] } });
    expect(data.keepouts).toEqual([{ id: data.created.keepouts[0], name: "Antenna", layers: ["F.Cu", "B.Cu"], forbids: ["vias", "copperPour"], points_mm: [[-20, -12], [-10, -12], [-10, -8], [-20, -8]] }]);

    const stored = await fixture.board();
    const changed = await edit({ skip_drc: true, change_zones: [{ id: pocket.id, points: [[0, 0], [20, 0], [20, 10], [0, 10]], clearance_mm: 0, island_removal: "default" }, { id: vin.id, enabled: false }],
      change_keepouts: [{ id: data.created.keepouts[0], forbids: ["tracks"], locked: true }] });
    expect(changed.data).toMatchObject({ status: "applied" });
    const larger = zoneWith(changed.data, "id", pocket.id);
    expect(larger).toMatchObject({ outline_mm2: 196, clearance_used_mm: 0.5 });
    expect(larger.clearance_mm).toBeUndefined();
    expect(larger.island_removal).toBeUndefined();
    expect(zoneWith(changed.data, "id", vin.id)).toMatchObject({ enabled: false, filled_mm2: 0 });
    expect(changed.data.warnings).toContain("Zone VIN on F.Cu is switched off, so it makes no copper.");
    expect(changed.data.keepouts[0]).toMatchObject({ forbids: ["tracks"], locked: true });
    const locked = await edit({ change_keepouts: [{ id: data.created.keepouts[0], name: "x" }] });
    expect(locked).toMatchObject({ isError: true, data: { errorMessage: expect.stringContaining("is locked. Add locked: false") } });
    expect((await edit({ change_keepouts: [{ id: data.created.keepouts[0], name: "x", locked: false }], skip_drc: true })).data.keepouts[0]).toMatchObject({ name: "x" });

    await undo(); await undo();
    const back = await fixture.board();
    expect(byId(back.zones)).toEqual(byId(stored.zones));
    expect(back.keepouts).toEqual(stored.keepouts);
  });

  test("a circle is given by its centre and radius", async () => {
    const { data } = await edit({ keepouts: [{ layers: ["F.Cu"], forbids: ["vias"], points: [[10, 8]], radius_mm: 3 }] });
    expect(data.status).toBe("applied");
    const [keepout] = (await fixture.board()).keepouts;
    const read = await fixture.client.call("designer_get_pcb_state", { include: ["keepouts"] });
    expect(read.data.keepouts).toMatchObject([{ id: keepout!.id, points_mm: [[10, 8]], radius_mm: 3 }]);
    const radii = keepout!.pointsMm.map((point) => Math.hypot(point.x - 10, point.y - 8));
    expect(Math.max(...radii) - 3).toBeLessThan(0.005);
    expect((await edit({ change_keepouts: [{ id: keepout!.id, points: [[10, 8]], radius_mm: 2 }] })).data.status).toBe("applied");
    expect((await edit({ keepouts: [{ layers: ["F.Cu"], forbids: ["vias"], points: [[0, 0], [1, 1]], radius_mm: 3 }] })).data.errorMessage).toContain("a circle needs one point, its centre");
  });

  test("a keepout beside the board is called useless at once", async () => {
    const keepout = (x: number) => ({ dry_run: true, keepouts: [{ name: "antenna", layers: ["F.Cu"], forbids: ["tracks"], points: [[x, 0], [x + 5, 0], [x + 5, 5], [x, 5]] }] });
    expect((await edit(keepout(30))).data.summary).toContain("Keepout antenna lies outside the board, so it does nothing.");
    expect((await edit(keepout(22))).data.summary).not.toContain("does nothing");
  });

  test("a zone without copper is the first thing the answer says", async () => {
    const outside = await edit({ zones: [{ net: "GND", layers: ["B.Cu"], area: area(100, 0, 110, 10) }], dry_run: true, skip_drc: true });
    expect(outside.data).toMatchObject({ zones: [{ filled_mm2: 0 }], warnings: ["Zone GND on B.Cu makes no copper: its outline lies outside the board."] });
    // 0.9 x 0.9 mm is under the 1 mm² that a loose island needs.
    const small = await edit({ zones: [{ net: "GND", layers: ["B.Cu"], area: area(0, 0, 0.9, 0.9) }], dry_run: true, skip_drc: true });
    expect(small.data.zones[0]).toMatchObject({ filled_mm2: 0, islands: 0, islands_removed: 1 });
    expect(small.data.summary).toContain("were removed because no pad, via or track of GND touches them");
    const narrow = await edit({ zones: [{ net: "GND", layers: ["B.Cu"], area: area(0, 0, 10, 0.1) }], dry_run: true, skip_drc: true });
    expect(narrow.data.summary).toContain("makes no copper: nothing of its 1 mm² is left");

    // A keepout across the pour leaves C1.2 and C2.2 on two islands.
    const poured = await edit({ zones: [{ net: "GND", layers: ["F.Cu"], area: area(-20, -5, 0, 5) }], skip_drc: true });
    expect(poured.data.zones[0].connects.pad_names).toEqual(["C1.2", "C2.2"]);
    const split = await edit({ keepouts: [{ layers: ["F.Cu"], forbids: ["copperPour"], area: area(-11, -6, -9, 6) }], skip_drc: true });
    expect(split.data).toMatchObject({ zones: [{ id: poured.data.zones[0].id, islands: 2 }], nets: [{ net: "GND", separate_pieces: 2 }], connections: { open: 6, open_before: 5 } });
    expect(split.data.warnings[0]).toContain("in 2 pieces that nothing joins");
  });

  test("a zone that takes the copper of another net's plane reports that plane too", async () => {
    await edit({ zones: [{ net: "GND", layers: ["F.Cu"], whole_board: true }], skip_drc: true });
    const covered = await edit({ zones: [{ net: "VIN", layers: ["F.Cu"], area: area(-25, -15, 25, 15) }], dry_run: true, skip_drc: true });
    expect(zoneWith(covered.data, "id", "board:F.Cu")).toMatchObject({ net: "GND", filled_mm2: 0 });
    // The stored 0 is not its rank: a whole-board zone is below every polygon.
    expect(zoneWith(covered.data, "id", "board:F.Cu")).not.toHaveProperty("priority");
    expect(covered.data.warnings).toEqual([expect.stringContaining("Zone GND on F.Cu makes no copper")]);
    // A strip from edge to edge leaves C1.2 and C2.2 on one side, C3.2 and C4.2 on the other.
    const strip = await edit({ zones: [{ net: "VIN", layers: ["F.Cu"], area: area(-1, -15, 1, 15) }], dry_run: true, skip_drc: true });
    expect(zoneWith(strip.data, "id", "board:F.Cu")).toMatchObject({ islands: 2, connects: { pads: 4 } });
    expect(strip.data.nets).toContainEqual({ net: "GND", separate_pieces: 2, reaches: "every pad and via of the net" });
    // On the other layer it takes nothing.
    const apart = await edit({ zones: [{ net: "VIN", layers: ["B.Cu"], area: area(-1, -15, 1, 15) }], dry_run: true, skip_drc: true });
    expect(apart.data.zones).toHaveLength(1);
    // A zone that is switched off covers no pad: C1.1 lies outside, it is not cut off.
    const off = await edit({ zones: [{ net: "VIN", layers: ["F.Cu"], area: area(10, -5, 20, 5) }, { net: "VIN", layers: ["F.Cu"], area: area(-20, -5, -10, 5), enabled: false }], dry_run: true, skip_drc: true });
    const { not_reached: left } = off.data.nets.find((row: { net: string }) => row.net === "VIN");
    expect({ ...left, outside_outline: left.outside_outline.toSorted() }).toEqual({ pads: 3, outside_outline: ["C1.1", "C2.1", "C3.1"] });
    // Two zones of equal priority on the same ground: neither gets it, and the answer says why.
    const equal = await edit({ zones: [{ net: "VIN", layers: ["B.Cu"], area: area(0, 0, 5, 5) }, { net: "GND", layers: ["B.Cu"], area: area(0, 0, 5, 5) }], dry_run: true, skip_drc: true });
    expect(equal.data.zones.map((zone: { filled_mm2: number }) => zone.filled_mm2)).toEqual([0, 0]);
    expect(equal.data.warnings[0]).toContain("with the same or a higher priority");
  });

  test("clearance and spokes are the ones used, also on a rotated part on the bottom and a drilled pad", async () => {
    const { client } = fixture;
    const start = await fixture.board();
    const vin = Object.keys(start.netNames).find((id) => start.netNames[id] === "VIN")!;
    await fixture.dispatch({ type: "pcb_set_design_rules", netClasses: [...start.board.netClasses, { ...start.board.netClasses[0]!, id: "wide", name: "Wide", clearanceMm: 1 }], perNetClassAssignments: { [vin]: "wide" } });
    await client.call("pcb_edit_features", { skip_drc: true, pads: [{ x_mm: 0, y_mm: 8, type: "std", shape: "circle", width_mm: 3, drill_mm: 1.2, net: "GND" }] });
    const plane = { zones: [{ net: "GND", layers: ["B.Cu"], whole_board: true, pad_connection: "solid" }], dry_run: true, skip_drc: true };
    const empty = (await edit(plane)).data.zones[0];
    expect(empty).toMatchObject({ clearance_used_mm: 0.5, connects: { pads: 1 } });

    // A round 3 mm pad on VIN keeps 1 mm around it: a hole of 2.5 mm radius, 19.63 mm², and the fill's arcs stay just outside it.
    await client.call("pcb_edit_features", { skip_drc: true, pads: [{ x_mm: 0, y_mm: -8, type: "std", shape: "circle", width_mm: 3, drill_mm: 1.2, net: "VIN" }] });
    const cut = (await edit(plane)).data.zones[0];
    expect(cut.clearance_used_mm).toBe(1);
    expect(empty.filled_mm2 - cut.filled_mm2).toBeGreaterThan(19.63);
    expect(empty.filled_mm2 - cut.filled_mm2).toBeLessThan(19.95);

    // C2 on the bottom, a quarter turn: its GND pad joins the bottom plane. Spokes are never thinner than the board's 0.2 mm.
    await client.call("pcb_place", { skip_drc: true, moves: [{ ref: "C2", side: "bottom", rotation_deg: 90 }] });
    const { data } = await edit({ ...plane, zones: [{ ...plane.zones[0], pad_connection: "thermal", thermal_spoke_mm: 0.05 }] });
    expect(data.zones[0].thermal_used_mm).toEqual({ gap: 0.4, spoke: 0.2 });
    expect(data.zones[0].connects.pad_names.map((name: string) => name.startsWith("pad:") ? "pad" : name).toSorted()).toEqual(["C2.2", "pad"]);
    expect(data.nets[0].not_reached).toEqual({ pads: 3, on_other_layers: expect.arrayContaining(["C1.2", "C3.2", "C4.2"]) });
    expect(data.connections.changed_nets).toEqual([{ net: "GND", before: 4, now: 3 }]);
  });

  test("a repeated action_id answers for the first run, although the board has changed", async () => {
    const plane = { zones: [{ net: "GND", layers: ["F.Cu"], whole_board: true }], skip_drc: true, action_id: "pour_GND_1" };
    expect((await edit(plane)).data.status).toBe("applied");
    const { revision } = await fixture.board();
    expect(await edit(plane)).toMatchObject({ isError: false, data: { status: "already_applied" } });
    expect((await edit({ ...plane, action_id: "pour_GND_2" })).data.errorMessage).toContain("already has a whole-board zone");
    expect((await fixture.board()).revision).toBe(revision);
  });

  test("deleting waits for the user, and nothing of the call happens before", async () => {
    await edit({ zones: [{ net: "GND", layers: ["F.Cu"], whole_board: true }], skip_drc: true });
    const before = await fixture.board();
    const swap = { delete_zones: ["board:F.Cu"], zones: [{ net: "VIN", layers: ["F.Cu"], whole_board: true }] };
    expect((await edit({ ...swap, dry_run: true, skip_drc: true })).data.zones).toMatchObject([{ net: "VIN", connects: { pads: 4 } }]);
    const { data } = await edit(swap);
    expect(data).toMatchObject({ status: "pending", risk: "destructive", notes: [expect.stringContaining("enabled: false")] });
    expect(await fixture.board()).toEqual(before);
    expect(await fixture.approve(data.proposalId)).toMatchObject({ status: "applied" });
    const after = await fixture.board();
    expect(after.zones.map((zone) => [zone.id, after.netNames[zone.netId!]])).toEqual([["board:F.Cu", "VIN"]]);
  });

  test("arguments that do not fit the board name the problem and what exists", async () => {
    await edit({ zones: [{ net: "GND", layers: ["F.Cu"], whole_board: true }], skip_drc: true });
    const before = await fixture.board();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ zones: [{ net: "GNDA", layers: ["F.Cu"], whole_board: true }] }, "No net GNDA in this design. Did you mean: GND?"],
      [{ zones: [{ net: "GND", layers: ["In1.Cu"], whole_board: true }] }, "This board has no copper layer In1.Cu. It has F.Cu, B.Cu."],
      [{ zones: [{ net: "GND", layers: ["B.Cu"] }] }, "zones[0] needs exactly one outline"],
      [{ zones: [{ net: "GND", layers: ["B.Cu"], points: [[0, 0], [5, 5], [5, 0], [0, 5]] }] }, "zones[0]: the outline crosses itself."],
      [{ zones: [{ net: "GND", layers: ["B.Cu"], area: area(0, 0, 5, 5), cutouts: [[[4, 4], [6, 4], [6, 6], [4, 6]]] }] }, "a cutout"],
      [{ zones: [{ net: "VIN", layers: ["F.Cu"], whole_board: true }] }, "F.Cu already has a whole-board zone, board:F.Cu (GND). A layer can have one: change it with change_zones."],
      [{ zones: [{ net: null, layers: ["B.Cu"], whole_board: true }] }, "needs a net"],
      [{ zones: [{ net: "GND", layers: ["B.Cu"], area: area(0, 0, 5, 5), thermal_gap_mm: 0.3 }] }, "need pad_connection \"thermal\""],
      [{ change_zones: [{ id: "board:B.Cu", name: "x" }] }, "No zone board:B.Cu on this board. It has: board:F.Cu (GND, F.Cu)."],
      [{ change_zones: [{ id: "board:F.Cu", layer: "B.Cu" }] }, "covers its whole layer"],
      [{ delete_keepouts: ["nope"] }, "No keepout nope on this board. It has no keepouts."],
      [{ change_zones: [{ id: "board:F.Cu", name: "x" }, { id: "board:F.Cu", clearance_mm: 1 }] }, "is named twice in this call"],
      [{ delete_zones: ["board:F.Cu"], change_zones: [{ id: "board:F.Cu", name: "x" }] }, "is named twice in this call"],
      [{ zones: [{ net: "GND", layers: ["B.Cu"], whole_board: true }, { net: "GND", layers: ["B.Cu"], area: area(0, 0, 0, 5) }] }, "zones[1]: the outline"],
    ];
    for (const [args, message] of cases) {
      const answer = await edit(args);
      expect(answer).toMatchObject({ isError: true, data: { errorCode: "invalid_arguments", errorMessage: expect.stringContaining(message) } });
    }
    expect(await fixture.board()).toEqual(before);
  });

  test("schema size, and read-only mode", async () => {
    const { designId, client } = fixture;
    const tool = areasTool({ context: client.domain.ctx, readOnly: true } as never);
    expect(JSON.stringify(tool.definition.inputSchema).length).toBeLessThan(5000);
    const before = await fixture.board();
    const answer = await tool.execute({ limits: {} } as never, { designId, zones: [{ net: "GND", layers: ["F.Cu"], whole_board: true }] });
    expect(answer).toMatchObject({ ok: false, summary: expect.stringContaining("READ_ONLY") });
    expect(await fixture.board()).toEqual(before);
  });
});
