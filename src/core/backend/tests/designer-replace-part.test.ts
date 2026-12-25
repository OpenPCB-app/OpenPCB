import { afterEach, describe, expect, test } from "bun:test";
import type { DesignerReplacePartCommand, DesignerSchematicProjection, DesignerSDK } from "../../../sdks/designer";
import { resetSharedSqliteForTesting } from "../db/sqlite-client";
import { bootDesignerRuntime, dispatchOk, envelope, postCommand, TEST_SESSION, type TestServer } from "./helpers/designer-runtime";

const previousPath = process.env.OPENPCB_DB_PATH;
afterEach(() => {
  resetSharedSqliteForTesting();
  if (previousPath === undefined) delete process.env.OPENPCB_DB_PATH;
  else process.env.OPENPCB_DB_PATH = previousPath;
});

type PinSpec = [number: string, name: string, type: string, x: number, y: number];

/** A component as the wizard commits it; pads 1 x 0.6 mm in a row, 1.5 mm apart. */
async function component(server: TestServer, name: string, pins: PinSpec[], pads = pins.map(([number]) => number)): Promise<string> {
  const response = await server.fetch(new Request("http://localhost/api/modules/library/imports/drawn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      drawnSymbol: { referencePrefix: "U", source: { name, unitCount: 1, referenceText: "U?", valueText: name, graphics: [], warnings: [],
        pins: pins.map(([number, pin, electricalType, x, y]) => ({ id: `p${number}`, name: pin, number, electricalType, positionMm: { x, y }, lengthMm: 2.54, rotationDeg: 0, unit: 1, hidden: false })) } },
      footprintMode: "drawn",
      drawnFootprint: { metadata: { name: `${name}_FP`, mountType: "smd", packageCode: { imperial: null, metric: null }, tags: [] },
        source: { name: `${name}_FP`, graphics: [], labels: [], warnings: [], pads: pads.map((number, index) => (
          { id: `pad${number}`, number, shape: "rect", centerMm: { x: index * 1.5, y: 0 }, widthMm: 1, heightMm: 0.6, rotationDeg: 0, layer: "F.Cu" })) } },
      component: { name, description: `${name} description` },
    }),
  }));
  expect(response.status).toBe(201);
  return ((await response.json()) as { data: { componentId: string } }).data.componentId;
}

const OLD: PinSpec[] = [["1", "IN", "power_in", -7.62, 2.54], ["2", "GND", "power_in", -7.62, -2.54], ["3", "OUT", "power_out", 7.62, 2.54], ["4", "FB", "input", 7.62, -2.54]];
/** The same functions on other numbers and in other places, and one pin more. */
const NEW: PinSpec[] = [["1", "GND", "power_in", 0, -10.16], ["2", "OUT", "power_out", 10.16, 0], ["3", "IN", "power_in", -10.16, 0], ["4", "FB", "input", 10.16, -5.08], ["5", "PG", "output", 10.16, 5.08]];
const LOAD: PinSpec[] = [["1", "~", "passive", 0, 2.54], ["2", "~", "passive", 0, -2.54]];

/** U1 (old regulator, turned by 90 degrees): IN labelled VIN, OUT to U2.1, GND on a flag that sits on the pin, FB marked open. */
async function setup() {
  const { sdk, server } = await bootDesignerRuntime("replace-part");
  const ids = { old: await component(server, "OldReg", OLD), next: await component(server, "NewReg", NEW), load: await component(server, "Load", LOAD) };
  const { id: designId } = await sdk.createDesign();
  const u1 = (await dispatchOk(sdk, designId, { type: "place_part", componentId: ids.old, positionNm: { x: 0, y: 0 }, rotationDeg: 90 })).createdEntityId!;
  const u2 = (await dispatchOk(sdk, designId, { type: "place_part", componentId: ids.load, positionNm: { x: 50_800_000, y: 0 } })).createdEntityId!;
  const pin = async (partId: string, number: string) =>
    (await sdk.getSchematicProjection(designId))!.parts.find((part) => part.id === partId)!.pins.find((item) => item.number === number)!;
  await dispatchOk(sdk, designId, { type: "upsert_label", text: "VIN", positionNm: (await pin(u1, "1")).worldPositionNm });
  await dispatchOk(sdk, designId, { type: "place_gnd_port", positionNm: (await pin(u1, "2")).worldPositionNm, rotationDeg: 0 });
  await dispatchOk(sdk, designId, { type: "create_wire", sourcePinId: (await pin(u1, "3")).id, targetPinId: (await pin(u2, "1")).id });
  await dispatchOk(sdk, designId, { type: "set_pin_electrical_intent", pinId: (await pin(u1, "4")).id, intent: "no_connect" });
  await dispatchOk(sdk, designId, { type: "update_part_properties", partId: u1, value: "3V3 / 1 A", propertiesJson: { manufacturerPartNumber: "OLD-1", dnp: true } });
  const pcb = (await sdk.getPcbProjection(designId))!;
  await dispatchOk(sdk, designId, { type: "pcb_move_placement", placementId: pcb.placements.find((item) => item.partId === u1)!.id, positionMm: { x: 3, y: -4 } });
  return { sdk, server, designId, u1, u2, ids };
}

/** Net name to pins as "part.pinName", for nets with more than a lone pin. Numbers in automatic names may change. */
function circuit(schematic: DesignerSchematicProjection): Record<string, string[]> {
  const names = new Map(schematic.parts.flatMap((part) => part.pins.map((pin) => [pin.id, `${part.reference}.${pin.name === "~" ? pin.number : pin.name}`])));
  return Object.fromEntries(schematic.nets.filter((net) => net.pinIds.length + net.labelIds.length + net.primitiveIds.length > 1)
    .map((net) => [net.autoNamed ? "auto" : net.name, net.pinIds.map((id) => names.get(id)!).sort()]));
}
const rows = (items: readonly object[]) => items.map((item) => JSON.stringify(item)).sort();
async function everything(sdk: DesignerSDK, designId: string) {
  const [schematic, pcb] = [(await sdk.getSchematicProjection(designId))!, (await sdk.getPcbProjection(designId))!];
  return { parts: rows(schematic.parts), wires: rows(schematic.wires), labels: rows(schematic.labels), primitives: rows(schematic.primitives),
    nets: circuit(schematic), ids: schematic.nets.filter((net) => net.wireIds.length + net.labelIds.length + net.primitiveIds.length).map((net) => net.id).sort(), placements: rows(pcb.placements), padNets: pcb.padNets };
}
const replace = (partId: string, componentId: string, pinMap?: Record<string, string>): DesignerReplacePartCommand =>
  ({ type: "replace_part", replacements: [{ partId, componentId, ...(pinMap ? { pinMap } : {}) }] });

describe("replace_part", () => {
  test("keeps the circuit, the place and the board position; undo and redo are exact", async () => {
    const { sdk, designId, u1, ids } = await setup();
    const before = await everything(sdk, designId);
    await dispatchOk(sdk, designId, replace(u1, ids.next));

    const schematic = (await sdk.getSchematicProjection(designId))!;
    const part = schematic.parts.find((item) => item.id === u1)!;
    expect(part).toMatchObject({ componentId: ids.next, reference: "U1", value: "3V3 / 1 A", rotationDeg: 90, positionNm: { x: 0, y: 0 } });
    expect(part.propertiesJson).toEqual({ dnp: true, description: "NewReg description" });
    // Turned by 90 degrees a pin at (x, y) lands on (-y, x).
    expect(Object.fromEntries(part.pins.map((pin) => [pin.name, pin.worldPositionNm]))).toEqual({
      GND: { x: 10_160_000, y: 0 }, OUT: { x: 0, y: 10_160_000 }, IN: { x: 0, y: -10_160_000 }, FB: { x: 5_080_000, y: 10_160_000 }, PG: { x: -5_080_000, y: 10_160_000 } });
    expect(circuit(schematic)).toEqual(before.nets);
    expect(before.nets).toMatchObject({ VIN: ["U1.IN"], GND: ["U1.GND"] });
    expect(part.pins.filter((pin) => pin.electricalIntent).map((pin) => pin.name)).toEqual(["FB"]);
    // The label and the flag sat on their pins and still do; the wire ends on the new pin.
    expect(schematic.labels[0]!.positionNm).toEqual({ x: 0, y: -10_160_000 });
    expect(schematic.primitives[0]!.positionNm).toEqual({ x: 10_160_000, y: 0 });
    expect(schematic.wires.map((wire) => wire.pointsNm[0])).toEqual([{ x: 0, y: 10_160_000 }]);

    const placement = (await sdk.getPcbProjection(designId))!.placements.find((item) => item.partId === u1)!;
    expect(placement).toMatchObject({ componentId: ids.next, reference: "U1", positionMm: { x: 3, y: -4 }, footprint: { name: "NewReg_FP" } });
    const after = await everything(sdk, designId);
    // Tracks refer to nets by id.
    expect(after.ids).toEqual(before.ids);
    // By name: IN is pad 3 now, GND pad 1, OUT pad 2.
    const net = (name: string) => schematic.nets.find((item) => item.name === name)!.id;
    expect(after.padNets![`${placement.id}|3`]).toBe(net("VIN"));
    expect(after.padNets![`${placement.id}|1`]).toBe(net("GND"));

    expect((await sdk.undo(designId, TEST_SESSION)).ok).toBe(true);
    expect(await everything(sdk, designId)).toEqual(before);
    expect((await sdk.redo(designId, TEST_SESSION)).ok).toBe(true);
    expect(await everything(sdk, designId)).toEqual(after);
  });

  test("a port on a lead stays beside its pin, and undo puts it back", async () => {
    const { sdk, server, designId, u2, ids } = await setup();
    const tall = await component(server, "TallLoad", [["1", "~", "passive", 0, 12.7], ["2", "~", "passive", 0, -12.7]]);
    const pinAt = async () => (await sdk.getSchematicProjection(designId))!.parts.find((part) => part.id === u2)!.pins.find((pin) => pin.number === "2")!;
    const old = await pinAt();
    const at = { x: old.worldPositionNm.x, y: old.worldPositionNm.y - 2_540_000 };
    const portId = (await dispatchOk(sdk, designId, { type: "place_gnd_port", positionNm: at, rotationDeg: 0,
      lead: { pinId: old.id, pointsNm: [old.worldPositionNm, at] } })).createdEntityId!;
    const before = await everything(sdk, designId);

    await dispatchOk(sdk, designId, replace(u2, tall));
    const schematic = (await sdk.getSchematicProjection(designId))!;
    const pin = await pinAt();
    expect(pin.worldPositionNm.y).toBe(-12_700_000);
    // On a straight lead that leaves the pin as its line is drawn: from the body to the left.
    const port = schematic.primitives.find((item) => item.id === portId)!;
    expect(port.positionNm).toEqual({ x: 48_260_000, y: -12_700_000 });
    const lead = schematic.wires.find((wire) => [wire.sourcePinId, wire.targetPinId].includes(`primitive:${portId}`))!;
    expect(lead.pointsNm).toHaveLength(2);
    expect(lead.pointsNm).toContainEqual(port.positionNm);
    expect(lead.pointsNm).toContainEqual(pin.worldPositionNm);
    expect(circuit(schematic)).toEqual(before.nets);
    expect((await sdk.undo(designId, TEST_SESSION)).ok).toBe(true);
    expect(await everything(sdk, designId)).toEqual(before);

    // The same component again: nothing moves.
    await dispatchOk(sdk, designId, replace(u2, ids.load));
    expect((await sdk.getSchematicProjection(designId))!.primitives.find((item) => item.id === portId)!.positionNm).toEqual(at);
  });

  test("refuses without a counterpart, without a pad and with a bad request, and leaves no trace", async () => {
    const { sdk, server, designId, u1, u2, ids } = await setup();
    const short = await component(server, "Short", [["1", "IN", "power_in", 0, 0], ["2", "GND", "power_in", 0, -5.08]]);
    const before = await everything(sdk, designId);
    const send = async (command: DesignerReplacePartCommand) =>
      sdk.dispatchCommand(designId, envelope(designId, (await sdk.getSchematicProjection(designId))!.revision, command));

    const missing = await send(replace(u1, short));
    expect(missing).toMatchObject({ ok: false, code: "INVALID_PIN_MAP", partId: u1 });
    expect(JSON.stringify(missing)).toContain("Short has no matching pin for 3 (OUT) on ");
    expect(await send(replace(u1, ids.next, { "8": "1" }))).toMatchObject({ code: "INVALID_PIN_MAP" });
    expect(await send(replace(u1, "nope"))).toEqual({ ok: false, code: "COMPONENT_NOT_FOUND", componentId: "nope" });
    expect(await send(replace("nope", short))).toMatchObject({ code: "ENTITY_NOT_FOUND", entityId: "nope" });
    // The second replacement fails, so the first one does not happen either.
    expect(await send({ type: "replace_part", replacements: [{ partId: u2, componentId: ids.load }, { partId: u1, componentId: short }] }))
      .toMatchObject({ code: "INVALID_PIN_MAP", partId: u1 });
    expect(await everything(sdk, designId)).toEqual(before);

    // The open pin PG would land on a label of another net.
    await dispatchOk(sdk, designId, { type: "upsert_label", text: "OTHER", positionNm: { x: -5_080_000, y: 10_160_000 } });
    const labelled = await everything(sdk, designId);
    expect(await send(replace(u1, ids.next))).toMatchObject({ ok: false, code: "INVALID_WIRE_PATH" });
    expect(await everything(sdk, designId)).toEqual(labelled);
  });

  test("two parts in one step over HTTP, with pins the caller matched", async () => {
    const { sdk, server, designId, u1, u2, ids } = await setup();
    const before = await everything(sdk, designId);
    const { revision } = (await sdk.getSchematicProjection(designId))!;
    const other = await component(server, "Other", [["A", "VI", "power_in", -5.08, 0], ["B", "VO", "power_out", 5.08, 0], ["C", "VSS", "power_in", 0, -5.08]]);
    const command = { type: "replace_part", replacements: [{ partId: u1, componentId: other, pinMap: { "1": "A", OUT: "VO", "2": "VSS" } }, { partId: u2, componentId: ids.load, pinMap: { "1": "2" } }] };
    const post = (body: unknown) => postCommand(server, designId, { commandId: crypto.randomUUID(), sessionId: TEST_SESSION, aggregateId: designId, baseRevision: revision, issuedAt: Date.now(), command: body });
    expect((await post({ type: "replace_part", replacements: [] })).status).toBe(400);
    expect((await post({ type: "replace_part", replacements: [command.replacements[0], command.replacements[0]] })).status).toBe(400);
    expect((await post({ type: "replace_part", replacements: [{ partId: u1, componentId: other, pinMap: { "1": 3 } }] })).status).toBe(400);
    expect((await post(command)).status).toBe(200);

    const schematic = (await sdk.getSchematicProjection(designId))!;
    expect(schematic.revision).toBe(revision + 1);
    expect(circuit(schematic)).toMatchObject({ VIN: ["U1.VI"], GND: ["U1.VSS"] });
    expect(Object.values(circuit(schematic))).toContainEqual(["U1.VO", "U2.2"]);
    expect((await sdk.undo(designId, TEST_SESSION)).ok).toBe(true);
    expect(await everything(sdk, designId)).toEqual(before);
  });
});
