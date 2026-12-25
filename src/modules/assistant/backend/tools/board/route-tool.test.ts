import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
let designId: string;

beforeEach(async () => {
  client = await mcpTestClient();
  designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  await client.call("designer_place_components", { action_id: "place_caps_1", components: [{ componentId: client.domain.componentId, quantity: 4 }] });
  await client.call("designer_propose_schematic_edits", { action_id: "wire_caps_1", title: "Wire", summary: "Wire",
    wires: ["C1", "C2", "C3", "C4"].flatMap((ref, index) => [{ source: `${ref}.1`, target: { net: index < 2 ? "VIN" : "VOUT" } }, { source: `${ref}.2`, target: { net: "GND" } }]) });
  await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: -12, y_mm: 4 }, { ref: "C2", x_mm: 12, y_mm: 4 }, { ref: "C3", x_mm: -12, y_mm: -4 }, { ref: "C4", x_mm: 12, y_mm: -4 }] });
});
afterEach(() => client.close());

const board = async () => (await client.domain.designer.getPcbProjection(designId))!;

describe("pcb_route", () => {
  test("current sizes each layer separately and an increase is reported", async () => {
    await client.call("pcb_set_board", { layer_count: 4, copper_weight_oz: 1 });
    expect((await board()).board.layerCount).toBe(4);
    await client.call("pcb_set_rules", { classes: [{ name: "Power", current_a: 1, track_width_mm: 0.4, nets: ["VIN"] }] });
    // IPC-2221: 1 A, 10 C and 1 oz need 0.30038 mm outside, 0.78141 mm inside.
    const outer = await client.call("pcb_route", { nets: ["VIN"] });
    expect(outer.data.routing).toMatchObject({ routed: 1, width_changes: [] });
    expect(new Set((await board()).traces.map((trace) => trace.widthMm))).toEqual(new Set([0.4]));
    await client.call("pcb_set_rules", { classes: [{ name: "Power", current_a: 1.5 }] });
    const wider = await client.call("pcb_route", { nets: ["VIN"], may_remove: ["VIN"] });
    // At 1.5 A the outer width is 0.52547, rounded up to the next µm.
    expect(wider.data.routing.width_changes).toContainEqual(expect.objectContaining({ net: "VIN", layer: "F.Cu", width_mm: 0.526, class_width_mm: 0.4 }));
    expect(wider.data.summary).toContain("0.526 mm");
  });

  test("routes everything that is open in one undo step and adds no finding", async () => {
    const { revision } = await board();
    const tried = await client.call("pcb_route", { dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", routing: { routed: 5, not_routed: 0 } });
    expect((await board()).traces).toEqual([]);

    const { data, isError } = await client.call("pcb_route", { action_id: "route_all_1" });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ status: "applied", routing: { routed: 5, not_routed: 0 }, connections: { open: 0, open_before: 5 }, drc: { new_count: 0 } });
    expect(data.routing.nets.map((item: { net: string }) => item.net).sort()).toEqual(["GND", "VIN", "VOUT"]);
    expect((await board()).revision).toBe(revision + 1);
    expect(await client.domain.designer.peekHistory(designId, "undo")).not.toBeNull();
  });

  test("says what blocks a connection, and routes it once that may go", async () => {
    // A VOUT wall on the only allowed layer, from edge to edge between C1 and C2.
    const wall = await client.call("pcb_edit_copper", { tracks: [{ net: "VOUT", layer: "F.Cu", points: [[0, -14.2], [0, 14.2]] }] });
    expect(wall.isError).toBe(false);
    const blocked = await client.call("pcb_route", { nets: ["vin"], layers: ["top"] });
    expect(blocked.isError).toBe(true);
    expect(blocked.data).toMatchObject({ errorCode: "not_routed", routing: { routed: 0, not_routed: 1,
      failed: [{ net: "VIN", from: "C1.1", to: "C2.1", reason: "no-path" }] } });
    expect(blocked.data.routing.failed[0].blocked_by[0].what).toContain("(VOUT) F.Cu");

    const freed = await client.call("pcb_route", { nets: ["VIN"], layers: ["top"], may_remove: ["VOUT"] });
    expect(freed.isError).toBe(false);
    expect(freed.data.connections.changed_nets).toContainEqual({ net: "VIN", before: 1, now: 0 });
  });

  test("single pin pairs, waypoints and widths; wrong requests are explained", async () => {
    const routed = await client.call("pcb_route", { connections: [["C1.1", "C2.1"]], through: [[0, 10]], width_mm: 0.5 });
    expect(routed.data.routing).toMatchObject({ routed: 1, not_routed: 0 });
    const { traces } = await board();
    expect(traces.every((trace) => trace.widthMm === 0.5)).toBe(true);
    expect(traces.some((trace) => trace.pointsNm.some((point) => point.y >= 9.9e6))).toBe(true);
    for (const [args, reason] of [
      [{ connections: [["C1.1", "C1.2"]] }, "short circuit"], [{ nets: [] }, "empty"], [{ nets: ["VBUS"] }, "VIN"],
      [{ nets: ["VOUT"], width_mm: 0.01 }, "VOUT"], [{ through: [[0, 0]] }, "exactly one open connection"],
    ] as const) {
      const refused = await client.call("pcb_route", args);
      expect(refused.isError).toBe(true);
      expect(String(refused.data.errorMessage)).toContain(reason);
    }
  });

  test("gives existing tracks the new width of their class, or says why they stay", async () => {
    const widths = async () => [...new Set((await board()).traces.filter((item) => item.netId === vin).map((item) => item.widthMm))];
    const vin = Object.entries((await board()).netNames).find(([, name]) => name === "VIN")![0];
    await client.call("pcb_route", {});
    expect(await widths()).not.toEqual([0.8]);
    expect((await client.call("pcb_set_rules", { classes: [{ name: "Wide", nets: ["VIN"], track_width_mm: 0.8 }] })).data.status).toBe("applied");
    const { revision } = await board();

    // Without may_remove nothing is open, and with it a net that has no way keeps what it had.
    expect((await client.call("pcb_route", { nets: ["VIN"] })).data).toMatchObject({ status: "unchanged", routing: { routed: 0, already_connected: 1 } });
    expect((await client.call("pcb_route", { may_remove: ["VIN"] })).data.summary).toContain("name their nets in nets as well");
    const shut = { avoid: [{ area: { x1_mm: -1, y1_mm: -30, x2_mm: 1, y2_mm: 30 } }] };
    const kept = await client.call("pcb_route", { nets: ["VIN"], may_remove: ["VIN"], ...shut });
    expect(kept.isError).toBe(true);
    expect(kept.data.errorMessage).toContain("The old tracks of VIN stay");
    expect(kept.data.routing).toMatchObject({ routed: 0, not_routed: 0, kept_old_tracks: [{ net: "VIN", from: "C1.1", to: "C2.1", reason: "no-path" }] });
    expect(kept.data.routing.already_connected).toBeUndefined();
    expect(kept.data.routing.advice["no-path"]).toContain("Move what blocks it");
    expect((await board()).revision).toBe(revision);

    const { data } = await client.call("pcb_route", { nets: ["VIN"], may_remove: ["VIN"] });
    expect(data).toMatchObject({ status: "applied", routing: { routed: 1, not_routed: 0 }, connections: { open: 0 }, drc: { new_count: 0 } });
    expect(await widths()).toEqual([0.8]);
  });

  test("says how many old tracks stay when the list is cut", async () => {
    await client.call("designer_place_components", { action_id: "place_caps_2", components: [{ componentId: client.domain.componentId, quantity: 18 }] });
    const more = Array.from({ length: 18 }, (_, index) => ({ ref: `C${index + 5}`, x_mm: (index % 9) * 5 - 20, y_mm: index < 9 ? 10 : -10 }));
    await client.call("designer_propose_schematic_edits", { action_id: "wire_caps_2", title: "Wire", summary: "Wire", wires: more.map(({ ref }) => ({ source: `${ref}.2`, target: { net: "GND" } })) });
    await client.call("pcb_place", { moves: more });
    expect((await client.call("pcb_route", { nets: ["GND"] })).data.routing).toMatchObject({ routed: 21, not_routed: 0 });
    const { data } = await client.call("pcb_route", { nets: ["GND"], may_remove: ["GND"], width_mm: 20 });
    expect(data.routing.kept_old_tracks).toHaveLength(21);
    expect(data.routing.kept_old_tracks.at(-1)).toBe("… 1 more");
  });

  test("a retry with the same action_id answers for the first call, and routes nothing again", async () => {
    // A wall from edge to edge: each side gets its ground track, and nothing crosses.
    await client.call("pcb_edit_areas", { keepouts: [{ layers: ["top", "bottom"], forbids: ["tracks", "vias"], area: { x1_mm: -1, y1_mm: -15, x2_mm: 1, y2_mm: 15 } }] });
    const half = { action_id: "route_half_1" };
    const first = await client.call("pcb_route", half);
    expect(first.data).toMatchObject({ status: "applied", routing: { routed: 2, not_routed: 3 } });
    const { revision } = await board();
    const again = await client.call("pcb_route", half);
    expect(again).toMatchObject({ isError: false, data: { status: "already_applied", summary: expect.stringContaining("send a new action_id") } });
    expect((await board()).revision).toBe(revision);
  });

  test("tells where a track leaves its pad narrower than the class, and what that means for the current", async () => {
    // Ground pads on both sides of C1.1 and C2.1 leave room for less than the 2 mm of the class.
    await client.call("pcb_place", { moves: [{ ref: "C3", x_mm: -15.1, y_mm: 4 }, { ref: "C4", x_mm: 8.9, y_mm: 4 }] });
    await client.call("pcb_set_rules", { classes: [{ name: "Wide", nets: ["VIN"], track_width_mm: 2, current_a: 4 }] });
    const { data } = await client.call("pcb_route", { nets: ["VIN"] });
    expect(data).toMatchObject({ status: "applied", routing: { routed: 1, not_routed: 0 } });
    const necks = data.routing.narrow_at_pad;
    expect(necks.map((item: { pad: string }) => item.pad).sort()).toEqual(["C1.1", "C2.1"]);
    for (const neck of necks) {
      expect(neck).toMatchObject({ net: "VIN", layer: "F.Cu", at_mm: [expect.any(Number), 4] });
      expect(neck.width_mm).toBeLessThan(2);
      expect(neck.current_needs_mm).toBeGreaterThan(neck.width_mm);
      expect(neck.then_mm).toBeGreaterThanOrEqual(2);
      expect(neck.length_mm).toBeLessThan(3);
    }
    expect(data.summary).toContain("2 track(s) leave a pad narrower than the rest");
    expect(data.summary).toContain("the track of VIN is narrower than the current of the net needs");
    expect(Object.keys(data.drc.new_by_rule ?? {})).not.toContain("NETCLASS_TRACE_WIDTH");
    const review = await client.call("pcb_review_layout", { only: ["routing"] });
    expect(review.data.findings.map((item: { what: string }) => item.what)).not.toContain("narrower_than_net_class");
  });

  test("names an inner plane that a track had to cut", async () => {
    await client.call("pcb_set_board", { layer_count: 4 });
    await client.call("pcb_edit_areas", { zones: [{ net: "GND", layers: ["In1.Cu"], whole_board: true }] });
    const strip = { x1_mm: -1, y1_mm: -30, x2_mm: 1, y2_mm: 30 };
    const { data } = await client.call("pcb_route", { nets: ["VIN"], avoid: [{ area: strip, layers: ["top", "In2.Cu", "bottom"] }] });
    expect(data).toMatchObject({ status: "applied", routing: { routed: 1, cut_planes: [{ net: "VIN", plane: "GND", layer: "In1.Cu" }] } });
    expect(data.routing.cut_planes[0].length_mm).toBeGreaterThan(2);
    expect(data.summary).toContain("New track of VIN runs through an inner plane of another net, because no other way was found");
  });

  test("takes away old copper that a routed net no longer needs, and says so", async () => {
    // Stubs that end nowhere, one of them on the way of the new track, and a via that nothing needs.
    const old = await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.1", [-12.775, 9]] }, { points: ["C3.1", [-14, -4]] }], vias: [{ net: "VIN", x_mm: 0, y_mm: -10 }] });
    expect(old.data.status).toBe("applied");
    const { data } = await client.call("pcb_route", { may_remove: ["*"] });
    expect(data).toMatchObject({ status: "applied", drc: { new_count: 0, errors: 0 }, removed_counts: { vias: 1 } });
    expect(data.summary).toMatch(/All 5 connection\(s\) routed\. \d old track\(s\) and via\(s\) that were no longer needed went away\./);
    expect(data.drc.fixed_by_rule).toMatchObject({ TRACK_DANGLING: 2, VIA_DANGLING: 1 });
  });

  test("names loose copper and rule errors that remain in its first line", async () => {
    await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.1", [-12.775, 9]] }] });
    const { data } = await client.call("pcb_route", {});
    expect(data.summary).toContain("1 track(s) or via(s) of these nets end nowhere: track ");
    expect((await client.call("pcb_route", { nets: ["VIN"], may_remove: ["VIN"], skip_drc: true })).data.summary).toContain("The design rules were not checked.");
  });

  test("a connection that is made already is not called routed", async () => {
    await client.call("pcb_route", { nets: ["VIN"] });
    const { data } = await client.call("pcb_route", { connections: [["C1.1", "C2.1"]] });
    expect(data.summary).toContain("These connections were made already.");
    expect(data.routing).toMatchObject({ routed: 0, already_connected: 1 });
  });

  test("length and straight line belong to the same connection", async () => {
    // The new track of VIN ends on an old one that already comes close, so the way from pad to pad says nothing about it.
    await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.1", [-12.775, 9], [11.275, 9]] }] });
    const { data } = await client.call("pcb_route", { nets: ["VIN", "VOUT"] });
    const net = (name: string) => data.routing.nets.find((item: { net: string }) => item.net === name);
    expect(net("VIN").direct_mm).toBeUndefined();
    expect(net("VOUT").length_mm).toBeGreaterThanOrEqual(net("VOUT").direct_mm);
  });

  test("a new via moves the printed name it would drill away", async () => {
    const name = async () => (await client.call("pcb_edit_copper", { dry_run: true, vias: [{ net: "GND", x_mm: 0, y_mm: 0 }] })).data.names_moved;
    expect(await name()).toBeUndefined();
    await client.call("pcb_place", { moves: [{ ref: "C1", name: { x_mm: -12, y_mm: 7 } }], names: "keep" });
    const { data } = await client.call("pcb_edit_copper", { vias: [{ net: "GND", x_mm: -12, y_mm: 7, diameter_mm: 1.2, drill_mm: 0.8 }] });
    expect(data).toMatchObject({ status: "applied", names_moved: ["C1"] });
    await client.call("pcb_edit_features", { texts: [{ text: "IIIIIIII", x_mm: 0, y_mm: 0, height_mm: 2 }] });
    const covered = await client.call("pcb_edit_copper", { vias: [{ net: "GND", x_mm: 0, y_mm: 0, diameter_mm: 3, drill_mm: 2 }] });
    expect(covered.data.summary).toContain('The text "IIIIIIII" is printed over a via hole at');
  });

  test("moves a via together with its track, and lists every change with the value before", async () => {
    await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.2", [-11.225, 8]] }, { points: ["C3.2", [-11.225, -8]] }], vias: [{ net: "GND", x_mm: -11.225, y_mm: 8, diameter_mm: 0.9 }] });
    const before = await board();
    const [via] = before.vias;
    const upper = before.traces.find((trace) => trace.pointsNm.at(-1)!.y > 0)!;
    const { data } = await client.call("pcb_edit_copper", { change_vias: [{ id: via!.id, x_mm: -11.225, y_mm: 9 }], change_tracks: [{ id: upper.id, points: ["C1.2", [-11.225, 9]] }] });
    expect(data.changed_vias).toEqual([{ ids: [via!.id], count: 1, nets: ["GND"], at_mm: { was: [-11.225, 8], is: [-11.225, 9] } }]);
    expect(data.changed_tracks).toMatchObject([{ ids: [upper.id], path_mm: { was: [[-11.225, 4], [-11.225, 8]] } }]);
    expect((await board()).vias).toEqual([{ ...via!, centerMm: { x: -11.225, y: 9 } }]);

    const wider = await client.call("pcb_edit_copper", { change_tracks: before.traces.map(({ id }) => ({ id, width_mm: 0.35 })) });
    expect(wider.data.changed_tracks).toEqual([{ ids: expect.any(Array), count: 2, nets: ["GND"], width_mm: { was: upper.widthMm, is: 0.35 } }]);
  });
});
