import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DesignerSchematicProjection } from "../../../../../sdks/designer";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

const REACH_NM = 12 * 1_270_000;

let client: Awaited<ReturnType<typeof mcpTestClient>>;
let designId: string;
beforeEach(async () => {
  client = await mcpTestClient();
  designId = String((await client.call("designer_create_design", { name: "Sheet", action_id: "create_Sheet_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  await client.call("designer_place_components", { action_id: `place_caps_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 6 }] });
});
afterEach(() => client.close());

const sheet = async () => (await client.domain.designer.getSchematicProjection(designId))!;
const connect = (args: Record<string, unknown>) => client.call("schematic_connect", args);
const pinName = (schematic: DesignerSchematicProjection, id: string) => {
  const owner = schematic.parts.find((item) => item.pins.some((pin) => pin.id === id))!;
  return `${owner.reference}.${owner.pins.find((pin) => pin.id === id)!.number}`;
};
const nets = (schematic: DesignerSchematicProjection) => Object.fromEntries(schematic.nets.filter((net) => net.pinIds.length > 1 || !net.autoNamed)
  .map((net) => [net.autoNamed ? "auto" : net.name, net.pinIds.map((id) => pinName(schematic, id)).sort().join(" ")]));
const pinAt = (schematic: DesignerSchematicProjection, name: string) => schematic.parts.flatMap((part) => part.pins).find((pin) => pinName(schematic, pin.id) === name)!.worldPositionNm;
/** The longest way from a port to the pin it is wired to. */
const farthestPort = (schematic: DesignerSchematicProjection) => Math.max(...schematic.primitives.map((port) => {
  const wire = schematic.wires.find((item) => [item.sourcePinId, item.targetPinId].includes(`primitive:${port.id}`))!;
  const pin = pinAt(schematic, pinName(schematic, wire.sourcePinId === `primitive:${port.id}` ? wire.targetPinId : wire.sourcePinId));
  return Math.abs(pin.x - port.positionNm.x) + Math.abs(pin.y - port.positionNm.y);
}));

const CIRCUIT = { nets: [{ net: "+3V3", pins: ["C1.1", "C2.1", "C3.1"] }, { net: "GND", pins: ["C1.2", "C2.2", "C3.2", "C4.2"] }, { net: "SDA", pins: ["C4.1"] }] };

describe("schematic_connect", () => {
  test("wires a circuit in one undo step, each port close to its pin", async () => {
    const before = await sheet();
    const result = await connect(CIRCUIT);
    const after = await sheet();

    expect(result.data).toMatchObject({ status: "applied", overlaps: 0, arranged: { components: 6 } });
    expect(result.data.nets.map((net: { net: string; pins: string[] }) => [net.net, net.pins.join(" ")])).toEqual([["+3V3", "C1.1 C2.1 C3.1"], ["GND", "C1.2 C2.2 C3.2 C4.2"], ["SDA", "C4.1"]]);
    expect(result.data.pins_with_another_net).toBeUndefined();
    expect(after.revision).toBe(before.revision + 1);
    expect(nets(after)).toEqual({ "+3V3": "C1.1 C2.1 C3.1", GND: "C1.2 C2.2 C3.2 C4.2", SDA: "C4.1" });
    expect(after.primitives.map((port) => port.kind).sort()).toEqual([...Array(4).fill("gnd"), "net_portal", ...Array(3).fill("pwr")]);
    expect(farthestPort(after)).toBeLessThanOrEqual(REACH_NM);

    await client.call("designer_undo", { editor: "schematic" });
    expect(await sheet()).toMatchObject({ wires: [], primitives: [] });
  });

  test("later connections leave the components where they are, unless asked", async () => {
    await connect(CIRCUIT);
    const placesOf = (schematic: DesignerSchematicProjection) => schematic.parts.map((part) => [part.reference, part.positionNm]);
    const before = await sheet();
    const added = await connect({ nets: [{ net: "sda", pins: ["C5.1"] }], wires: [{ from: "C5.2", to: "C6.1" }] });
    const after = await sheet();
    expect(added.data).toMatchObject({ status: "applied", notes: ["sda is the net SDA: upper and lower case do not make two nets."] });
    expect(added.data.arranged).toBeUndefined();
    expect(placesOf(after)).toEqual(placesOf(before));
    expect(nets(after)).toMatchObject({ SDA: "C4.1 C5.1", auto: "C5.2 C6.1" });
    expect((await connect({ nets: [{ net: "SDA", pins: ["C5.1"] }] })).data).toMatchObject({ status: "unchanged" });
    expect((await connect({ nets: [{ net: "SCL", pins: ["C6.2"] }], arrange: true })).data).toMatchObject({ status: "applied", arranged: { components: 6 } });
  });

  test("lists every problem at once and draws nothing", async () => {
    await connect(CIRCUIT);
    const before = await sheet();
    const result = await connect({ nets: [{ net: "GND", pins: ["C1.1", "C5.1", "C9.1"] }, { net: "SCL", pins: ["C5.1", "C6.7"] }], wires: [{ from: "C2.1", to: "C2.2" }, { from: "C5.2", to: "C6.2" }] });
    expect(result.isError).toBe(true);
    const message = String(result.data.errorMessage);
    for (const part of ["5 problem(s)", "C2.1 to C2.2: would short +3V3 and GND", "C1.1 is on net +3V3 already", "C9", "C5.1 is in two nets of this call", "C6"]) expect(message).toContain(part);
    expect((await sheet()).revision).toBe(before.revision);
  });

  test("a trial run stores nothing", async () => {
    const result = await connect({ ...CIRCUIT, dry_run: true });
    expect(result.data).toMatchObject({ status: "dry_run", nets: [{ net: "+3V3" }, { net: "GND" }, { net: "SDA" }] });
    expect((await sheet()).wires).toEqual([]);
  });

  test("swaps dedicated signal ports in place without deleting anything", async () => {
    await connect({ nets: [{ net: "SDA", pins: ["C1.1", "C2.1"] }, { net: "SCL", pins: ["C1.2", "C2.2"] }] });
    const before = await sheet();
    const swap = await connect({ disconnect: ["C2.1", "C2.2"], nets: [{ net: "SDA", pins: ["C2.2"] }, { net: "SCL", pins: ["C2.1"] }] });
    expect(swap.data.status).toBe("applied");
    const after = await sheet();
    expect(nets(after)).toEqual({ SDA: "C1.1 C2.2", SCL: "C1.2 C2.1" });
    expect(after.wires).toEqual(before.wires);
    expect(after.primitives.map((port) => port.id)).toEqual(before.primitives.map((port) => port.id));
  });

  test("moves a pin to another net once the user approves, and the rest stays connected", async () => {
    await connect({ nets: [{ net: "GND", pins: ["C1.2", "C2.2"] }], wires: [{ from: "C1.1", to: "C2.1" }, { from: "C2.1", to: "C3.1" }] });
    const pending = await connect({ disconnect: ["C2.1", "C1.2"], nets: [{ net: "+5V", pins: ["C2.1"] }] });
    expect(pending.data).toMatchObject({ status: "pending" });
    expect(nets(await sheet())).toEqual({ GND: "C1.2 C2.2", auto: "C1.1 C2.1 C3.1" });
    await client.proposals.approve({ proposalId: pending.data.proposalId, actor: "user", decidedBy: "desktop" });
    await client.proposals.apply({ proposalId: pending.data.proposalId, operationId: `native:${pending.data.proposalId}` });
    const after = await sheet();
    expect(nets(after)).toEqual({ GND: "C2.2", "+5V": "C2.1", auto: "C1.1 C3.1" });
    expect(after.primitives.map((port) => port.kind).sort()).toEqual(["gnd", "pwr"]);
    expect(String((await connect({ disconnect: ["C1.2"] })).data.errorMessage)).toContain("C1.2 is not connected to anything");
  });
});

describe("auto_arrange_schematic", () => {
  test("moves a nearby port off the body of its own part", async () => {
    await connect(CIRCUIT);
    const before = await sheet();
    const pin = before.parts.find((part) => part.reference === "C1")!.pins[0]!;
    const lead = before.wires.find((wire) => [wire.sourcePinId, wire.targetPinId].includes(pin.id))!;
    const port = (lead.sourcePinId === pin.id ? lead.targetPinId : lead.sourcePinId).slice("primitive:".length);
    const at = before.parts.find((part) => part.reference === "C1")!.positionNm;
    const move = await client.call("schematic_arrange", { moves: [{ items: [port], x_mm: at.x / 1e6, y_mm: at.y / 1e6 }] });
    expect(move.data.overlaps).toBeGreaterThan(0);
    const result = await connect({ nets: [{ net: "SCL", pins: ["C5.1"] }], arrange: true });
    expect(result.data.overlaps).toBe(0);
    expect(nets(await sheet())).toEqual({ ...nets(before), SCL: "C5.1" });
  });

  test("brings a port that was left far away back beside its pin", async () => {
    await connect(CIRCUIT);
    await client.call("schematic_arrange", { carry_ports: false, moves: [{ items: ["C1", "C2"], dx_mm: 508, dy_mm: 254 }] });
    const strayed = await sheet();
    expect(farthestPort(strayed)).toBeGreaterThan(400_000_000);
    const result = await connect({ nets: [{ net: "SCL", pins: ["C5.1"] }], arrange: true });
    const after = await sheet();
    expect(farthestPort(after)).toBeLessThanOrEqual(REACH_NM);
    expect(Math.max(...result.data.arranged.sheet_mm)).toBeLessThan(150);
    expect(nets(after)).toEqual({ ...nets(strayed), SCL: "C5.1" });
  });
});
