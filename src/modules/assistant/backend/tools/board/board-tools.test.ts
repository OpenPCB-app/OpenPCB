import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DESIGNER_EDITOR_SESSIONS } from "../../../../../sdks/designer";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
let designId: string;

/** Four capacitors, C1 to C4: pads 1 on VIN, pads 2 on GND. */
beforeEach(async () => {
  client = await mcpTestClient();
  designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  const placed = await client.call("designer_place_components", { action_id: `place_caps_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 4 }] });
  expect(placed.data.status).toBe("ok");
  const schematic = (await client.domain.designer.getSchematicProjection(designId))!;
  const wired = await client.call("designer_propose_schematic_edits", { action_id: `wire_caps_${designId}`, title: "Wire", summary: "Wire",
    wires: schematic.parts.flatMap((part) => [{ source: `${part.reference}.1`, target: { net: "VIN" } }, { source: `${part.reference}.2`, target: { net: "GND" } }]) });
  expect(wired.data.status).toBe("ok");
});
afterEach(() => client.close());

const board = async () => (await client.domain.designer.getPcbProjection(designId))!;
const row = async (x: number[]) => client.call("pcb_place", { moves: x.map((at, index) => ({ ref: `C${index + 1}`, x_mm: at, y_mm: 0, rotation_deg: 0 })) });

describe("board tools over the real endpoint", () => {
  test("place, dry run, route by pad name, delete and undo", async () => {
    const start = await board();
    expect(start.ratsnest.length).toBe(6);
    const placed = await row([10, 15, 20, 25]);
    expect(placed.data).toMatchObject({ status: "applied", design_revision: start.revision + 1 });
    expect(placed.data.placed[0]).toMatchObject({ ref: "C1", at_mm: [10, 0], rotation_deg: 0, side: "top" });
    expect(placed.data.drc.errors).toBeNumber();

    const tracks = [{ points: ["C1.1", [9.2, 3], [14.2, 3], "C2.1"] }];
    const before = await board();
    const tried = await client.call("pcb_edit_copper", { tracks, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", design_revision: before.revision, connections: { open: 5, open_before: 6 } });
    expect(await board()).toEqual(before);

    const drawn = await client.call("pcb_edit_copper", { tracks });
    expect(drawn.data).toMatchObject({ status: "applied", design_revision: before.revision + 1, connections: { open: 5, open_before: 6, changed_nets: [{ net: "VIN", before: 3, now: 2 }] } });
    expect(drawn.data.created.tracks).toHaveLength(1);

    const removed = await client.call("pcb_edit_copper", { remove: { nets: ["VIN"] } });
    expect(removed.data).toMatchObject({ status: "applied", removed_counts: { tracks: 1 }, connections: { open: 6, open_before: 5 } });
    expect((await board()).traces).toHaveLength(0);
    await client.domain.designer.undo(designId, DESIGNER_EDITOR_SESSIONS.pcb);
    expect((await board()).traces).toHaveLength(1);
  });

  test("much new copper is counted by net, little is listed by id; a slip of units is refused", async () => {
    await row([10, 15, 20, 25]);
    const line = (count: number, net: string, y: number) => Array.from({ length: count }, (_, index) => ({ net, layer: "F.Cu", points: [[-20, y + index], [-10, y + index]] }));
    const many = await client.call("pcb_edit_copper", { skip_drc: true, tracks: [...line(11, "VIN", 3), ...line(1, "GND", -9)], vias: [{ net: "GND", x_mm: 0, y_mm: 10 }] });
    expect(many.data.created).toEqual({ tracks: { count: 12, by_net: { VIN: 11, GND: 1 } }, vias: [(await board()).vias[0]!.id] });
    const moved = await client.call("pcb_edit_copper", { skip_drc: true, change_tracks: (await board()).traces.map(({ id }) => ({ id, layer: "B.Cu" })) });
    expect(moved.data.changed_tracks).toEqual([{ count: 12, nets: ["VIN", "GND"], layer: { was: "F.Cu", is: "B.Cu" } }]);

    const slip = await client.call("pcb_edit_copper", { tracks: [{ net: "VIN", layer: "F.Cu", points: [[0, 5_000_000], [10, 5_000_000]] }] });
    expect(slip.data.errorMessage).toBe("points has the value 5000000, but no board is larger than 2000 mm. Give lengths in millimetres. Nothing was changed.");
  });

  test("tracks and vias of a run change net in one call", async () => {
    await row([10, 15, 20, 25]);
    // Away from every pad, so the run may be on any net.
    const drawn = await client.call("pcb_edit_copper", { tracks: [{ net: "VIN", layer: "F.Cu", points: [[10, 5], [15, 5]] }, { net: "VIN", layer: "F.Cu", points: [[15, 5], [20, 5]] }],
      vias: [{ net: "VIN", x_mm: 15, y_mm: 5 }] });
    const [first, second] = drawn.data.created.tracks as string[];
    const [via] = drawn.data.created.vias as string[];
    const netsOf = async () => { const { traces, vias, netNames } = await board(); return [...traces, ...vias].map(({ netId }) => netId && netNames[netId]); };

    const alone = await client.call("pcb_edit_copper", { change_tracks: [{ id: first, net: "GND" }] });
    expect(alone.data).toMatchObject({ status: "refused", errorCode: "PCB_COPPER_ILLEGAL" });
    const whole = await client.call("pcb_edit_copper", { change_tracks: [{ id: first, net: "GND" }, { id: second, net: "GND", width_mm: 0.4 }], change_vias: [{ id: via, net: "GND" }] });
    expect(whole.data).toMatchObject({ status: "applied" });
    expect(await netsOf()).toEqual(["GND", "GND", "GND"]);
    expect((await board()).traces.find(({ id }) => id === second)!.widthMm).toBe(0.4);

    await client.call("pcb_edit_copper", { change_vias: [{ id: via, net: null }] });
    expect(await netsOf()).toEqual(["GND", "GND", null]);
  });

  test("a new net and a new path are judged together", async () => {
    await row([10, 15, 20, 25]);
    // Ends on C1.1 (VIN); it may become GND only because it moves away.
    const drawn = await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.1", [9.2, 3]] }] });
    const [id] = drawn.data.created.tracks as string[];
    const moved = await client.call("pcb_edit_copper", { change_tracks: [{ id, net: "GND", points: [[9.2, 6], [9.2, 9]] }] });
    expect(moved.data).toMatchObject({ status: "applied" });
  });
});
