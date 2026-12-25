import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DesignerSchematicProjection } from "../../../../../sdks/designer";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";

let fixture: BoardFixture;
beforeEach(async () => { fixture = await capacitorBoard(); });
afterEach(() => fixture.client.close());

const sheet = async () => (await fixture.client.domain.designer.getSchematicProjection(fixture.designId))!;
const part = (schematic: DesignerSchematicProjection, ref: string) => schematic.parts.find((item) => item.reference === ref)!;
/** The circuit without the drawing: which pins are together, and under which name. */
const circuit = (schematic: DesignerSchematicProjection) => schematic.nets.filter((net) => net.pinIds.length > 1).map((net) =>
  [net.name, ...net.pinIds.map((id) => { const owner = schematic.parts.find((item) => item.pins.some((pin) => pin.id === id))!; return `${owner.reference}.${owner.pins.find((pin) => pin.id === id)!.number}`; }).sort()].join(" ")).sort();
/** Ports by the pin they are wired to, relative to it. */
const portsBesidePins = (schematic: DesignerSchematicProjection, ref: string) => part(schematic, ref).pins.map((pin) => schematic.wires.flatMap((wire) => {
  const other = wire.sourcePinId === pin.id ? wire.targetPinId : wire.targetPinId === pin.id ? wire.sourcePinId : null;
  const port = schematic.primitives.find((item) => `primitive:${item.id}` === other);
  return port ? [[port.kind, port.positionNm.x - pin.worldPositionNm.x, port.positionNm.y - pin.worldPositionNm.y, port.rotationDeg]] : [];
}));

describe("schematic_arrange", () => {
  test("moves components with their ports in one undo step and leaves the circuit alone", async () => {
    const before = await sheet();
    const result = await fixture.client.call("schematic_arrange", { moves: [{ items: ["C1"], x_mm: 101.6, y_mm: 203.2 }, { items: ["C2", "C3"], dx_mm: 0, dy_mm: -101.6 }] });
    const after = await sheet();

    expect(result.data).toMatchObject({ status: "applied", ports_carried_along: 6, pins_with_another_net: [], overlaps: 0 });
    expect(result.data.moved).toHaveLength(9);
    expect(after.revision).toBe(before.revision + 1);
    expect(part(after, "C1").positionNm).toEqual({ x: 101_600_000, y: 203_200_000 });
    expect(part(after, "C3").positionNm).toEqual({ x: part(before, "C3").positionNm.x, y: part(before, "C3").positionNm.y - 101_600_000 });
    for (const ref of ["C1", "C2", "C3"]) expect(portsBesidePins(after, ref)).toEqual(portsBesidePins(before, ref));
    expect(circuit(after)).toEqual(circuit(before));

    await fixture.client.call("designer_undo", { editor: "schematic" });
    expect(part(await sheet(), "C1").positionNm).toEqual(part(before, "C1").positionNm);
  });

  test("two components can change places, which one move at a time cannot do", async () => {
    const before = await sheet();
    const at = (ref: string) => { const { x, y } = part(before, ref).positionNm; return { x_mm: x / 1e6, y_mm: y / 1e6 }; };
    const result = await fixture.client.call("schematic_arrange", { moves: [{ items: ["C1"], ...at("C2") }, { items: ["C2"], ...at("C1") }] });
    const after = await sheet();
    expect(result.data).toMatchObject({ status: "applied" });
    expect([part(after, "C1").positionNm, part(after, "C2").positionNm]).toEqual([part(before, "C2").positionNm, part(before, "C1").positionNm]);
    expect(circuit(after)).toEqual(circuit(before));
  });

  test("ports turn and flip with their component and stay away from its body", async () => {
    const before = await sheet();
    for (const [rotation_deg, mirrored] of [[90, false], [180, false], [270, true], [0, true]] as const) {
      const result = await fixture.client.call("schematic_arrange", { moves: [{ items: ["C1"], rotation_deg, mirrored }] });
      expect(result.data).toMatchObject({ status: "applied", pins_with_another_net: [] });
      expect(result.data.new_overlaps).toBeUndefined();
      const after = await sheet();
      expect(circuit(after)).toEqual(circuit(before));
      const { positionNm: centre, pins } = part(after, "C1");
      for (const [index, [port]] of portsBesidePins(after, "C1").entries()) {
        const pin = pins[index]!.worldPositionNm;
        const [, dx, dy] = port as [string, number, number, number];
        expect(Math.hypot(pin.x + dx - centre.x, pin.y + dy - centre.y)).toBeGreaterThan(Math.hypot(pin.x - centre.x, pin.y - centre.y));
      }
    }
    await fixture.client.call("schematic_arrange", { moves: [{ items: ["C1"], rotation_deg: part(before, "C1").rotationDeg, mirrored: false }] });
    expect(portsBesidePins(await sheet(), "C1")).toEqual(portsBesidePins(before, "C1"));
  });

  test("a move that would join nets is refused whole and says which", async () => {
    const before = await sheet();
    const [pin1, pin2] = part(before, "C1").pins.map((pin) => pin.worldPositionNm);
    const target = part(before, "C2");
    // Pin 1 (VIN) of C1 lands on pin 2 (GND) of C2.
    const goal = target.pins[1]!.worldPositionNm;
    const { x, y } = part(before, "C1").positionNm;
    const result = await fixture.client.call("schematic_arrange", { carry_ports: false, moves: [{ items: ["C4"], dx_mm: 25.4 }, { items: ["C1"], x_mm: (x + goal.x - pin1!.x) / 1e6, y_mm: (y + goal.y - pin1!.y) / 1e6 }] });
    expect(pin1).not.toEqual(pin2);
    expect(result.isError).toBe(true);
    expect(String(result.data.errorMessage)).toContain("join GND with VIN");
    expect((await sheet()).revision).toBe(before.revision);
  });

  test("says what is wrong with a move", async () => {
    const message = async (args: Record<string, unknown>) => String((await fixture.client.call("schematic_arrange", args)).data.errorMessage);
    expect(await message({ moves: [{ items: ["C9"], x_mm: 0, y_mm: 0 }] })).toContain("C1");
    expect(await message({ moves: [{ items: ["C1", "C2"], x_mm: 0, y_mm: 0 }] })).toContain("for one item");
    expect(await message({ moves: [{ items: ["C1"], x_mm: 0 }] })).toContain("belong together");
    expect(await message({ moves: [{ items: ["C1"] }] })).toContain("nothing to do");
    expect(await message({ moves: [{ items: ["C1"], dx_mm: 2.54 }, { items: ["c1"], dx_mm: 5.08 }] })).toContain("in two moves");
  });

  test("positions are rounded to the grid, and said so", async () => {
    const result = await fixture.client.call("schematic_arrange", { moves: [{ items: ["C1"], x_mm: 100, y_mm: 200 }] });
    expect(result.data.notes).toEqual(["1 position(s) were rounded to the 1.27 mm grid, where pins and wires meet."]);
    expect(part(await sheet(), "C1").positionNm).toEqual({ x: 100_330_000, y: 199_390_000 });
  });
});

describe("designer_rename_nets", () => {
  test("renames every port of the net at once; class, tracks and connections stay", async () => {
    await fixture.client.call("pcb_set_rules", { classes: [{ name: "Supply", track_width_mm: 0.5, nets: ["VIN"] }] });
    const routed = await fixture.client.call("pcb_route", { nets: ["VIN"] });
    expect(routed.data).toMatchObject({ status: "applied" });
    const before = await fixture.board();
    const findings = async () => (await fixture.client.call("designer_run_drc", {})).data.by_rule;
    const drcBefore = await findings();

    const result = await fixture.client.call("designer_rename_nets", { nets: [{ net: "vin", name: "V_IN" }] });
    expect(result.data).toMatchObject({ status: "applied", nets: [{ net: "V_IN", net_before: "VIN", pins: 4, class: "Supply" }], connections: { open: before.ratsnest.length } });
    const after = await fixture.board();
    expect(circuit(await sheet())).toEqual(["GND C1.2 C2.2 C3.2 C4.2", "V_IN C1.1 C2.1 C3.1 C4.1"]);
    expect(after.traces.map((trace) => after.netNames[trace.netId!])).toEqual(before.traces.map(() => "V_IN"));
    expect(await findings()).toEqual(drcBefore);

    await fixture.client.call("designer_undo", { editor: "schematic" });
    expect(circuit(await sheet())).toEqual(["GND C1.2 C2.2 C3.2 C4.2", "VIN C1.1 C2.1 C3.1 C4.1"]);
  });

  test("a net without a name of its own gets a label", async () => {
    const { client, designId } = fixture;
    await client.call("designer_place_components", { action_id: `place_more_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 2 }] });
    await client.call("designer_propose_schematic_wires", { action_id: `wire_more_${designId}`, title: "Wire", summary: "Wire", wires: [{ source: "C5.1", target: "C6.1" }] });
    const auto = (await sheet()).nets.find((net) => net.pinIds.length === 2)!;
    const result = await client.call("designer_rename_nets", { nets: [{ net: auto.name, name: "SENSE" }] });
    expect(result.data).toMatchObject({ status: "applied", nets: [{ net: "SENSE", net_before: auto.name, pins: 2 }] });
    expect(circuit(await sheet())).toContain("SENSE C5.1 C6.1");
  });

  test("refuses names that would join nets, and to rename ground", async () => {
    const message = async (nets: unknown) => String((await fixture.client.call("designer_rename_nets", { nets })).data.errorMessage);
    expect(await message([{ net: "VIN", name: "gnd" }])).toContain("there is a net GND already");
    expect(await message([{ net: "GND", name: "AGND" }])).toContain("ground symbols");
    expect(await message([{ net: "VOUT", name: "X" }])).toContain("No net VOUT");
    expect(await message([{ net: "VIN", name: " " }])).toContain("empty");
  });
});
