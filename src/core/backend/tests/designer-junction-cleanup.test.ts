/**
 * What deleting wires, parts and junction dots leaves behind. A junction node
 * has no symbol, so one that outlives its wires is an invisible connection.
 */
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type {
  DesignerCommand,
  DesignerPrimitive,
  DesignerSDK,
  DesignerSchematicProjection,
  DesignerWire,
} from "../../../sdks";
import { deriveNetsAndJunctions } from "../../../modules/designer/backend/projection-world";
import {
  bootDesignerRuntime,
  dispatchOk,
  TEST_SESSION,
} from "./helpers/designer-runtime";

const NM = 1_270_000;
let sdk: DesignerSDK;
let designId: string;

beforeAll(async () => {
  ({ sdk } = await bootDesignerRuntime("junction-cleanup"));
});

const read = async (): Promise<DesignerSchematicProjection> =>
  (await sdk.getSchematicProjection(designId))!;
const run = (command: DesignerCommand) => dispatchOk(sdk, designId, command);
const remove = (
  entityKind: "wire" | "primitive" | "part",
  entityId: string,
): DesignerCommand & { type: "delete_entity" } => ({
  type: "delete_entity",
  entityKind,
  entityId,
});
const junctionNodes = (projection: DesignerSchematicProjection) =>
  projection.primitives.filter((primitive) => primitive.kind === "junction");
const portal = async (portalText: string, x: number, y: number) => {
  const placed = await run({
    type: "place_net_portal",
    positionNm: { x: x * NM, y: y * NM },
    portalText,
  });
  return `primitive:${placed.createdEntityId}`;
};
const wireBetween = (projection: DesignerSchematicProjection, pinId: string) =>
  projection.wires.find(
    (wire) => wire.sourcePinId === pinId || wire.targetPinId === pinId,
  )!;

let left: string;
let right: string;
let below: string;
let nodeId: string;

/** left ──●── right, with a branch from the dot down to `below`. */
beforeEach(async () => {
  designId = (await sdk.createDesign({ name: "junctions" })).id;
  left = await portal("L", 0, 0);
  right = await portal("R", 20, 0);
  below = await portal("B", 10, -10);
  const wire = await run({
    type: "create_wire",
    sourcePinId: left,
    targetPinId: right,
    pointsNm: [
      { x: 0, y: 0 },
      { x: 20 * NM, y: 0 },
    ],
  });
  await run({
    type: "create_wire_junction",
    sourcePinId: below,
    wireId: wire.createdEntityId!,
    targetPointNm: { x: 10 * NM, y: 0 },
    pointsNm: [
      { x: 10 * NM, y: -10 * NM },
      { x: 10 * NM, y: 0 },
    ],
  });
  const projection = await read();
  expect(projection.wires).toHaveLength(3);
  nodeId = junctionNodes(projection)[0]!.id;
});

const STRAIGHT = [
  { x: 0, y: 0 },
  { x: 20 * NM, y: 0 },
];

function expectOneStraightWire(projection: DesignerSchematicProjection) {
  expect(junctionNodes(projection)).toEqual([]);
  expect(projection.wires).toHaveLength(1);
  const [wire] = projection.wires;
  expect([wire!.sourcePinId, wire!.targetPinId].sort()).toEqual(
    [left, right].sort(),
  );
  const points = [...wire!.pointsNm].sort((a, b) => a.x - b.x);
  expect(points).toEqual(STRAIGHT);
}

describe("deleting around a junction", () => {
  test("deleting the branch restores one wire; undo brings all three back", async () => {
    const before = await read();
    const original = wireBetween(before, left).id;
    await run(remove("wire", wireBetween(before, below).id));
    const after = await read();
    expectOneStraightWire(after);
    expect(after.wires[0]!.id).toBe(original);

    expect((await sdk.undo(designId, TEST_SESSION)).ok).toBe(true);
    const undone = await read();
    expect(undone.wires).toHaveLength(3);
    expect(junctionNodes(undone).map((node) => node.id)).toEqual([nodeId]);
  });

  test("deleting a half leaves a corner, still one wire", async () => {
    await run(remove("wire", wireBetween(await read(), right).id));
    const after = await read();
    expect(junctionNodes(after)).toEqual([]);
    expect(after.wires).toHaveLength(1);
    expect(after.wires[0]!.pointsNm).toHaveLength(3);
  });

  test("deleting every wire in one go leaves no node behind", async () => {
    const { wires } = await read();
    await run({
      type: "batch_commands",
      commands: wires.map((wire) => remove("wire", wire.id)),
    });
    const after = await read();
    expect(after.wires).toEqual([]);
    expect(junctionNodes(after)).toEqual([]);
  });

  test("deleting the port at the end of a branch tidies the node as well", async () => {
    await run(remove("primitive", below.slice("primitive:".length)));
    expectOneStraightWire(await read());
  });

  test("deleting the dot keeps the wire that runs through it", async () => {
    await run(remove("primitive", nodeId));
    expectOneStraightWire(await read());
  });

  test("a selection holding the dot and its wires deletes all of them", async () => {
    const { wires } = await read();
    await run({
      type: "batch_commands",
      commands: [
        remove("primitive", nodeId),
        ...wires.map((wire) => remove("wire", wire.id)),
      ],
    });
    const after = await read();
    expect(after.wires).toEqual([]);
    expect(junctionNodes(after)).toEqual([]);
  });

  test("a node that still connects a wire passing over it stays", async () => {
    const top = await portal("T", 10, 10);
    const crossing = await portal("X", 10, -20);
    await run({
      type: "create_wire",
      sourcePinId: top,
      targetPinId: crossing,
      pointsNm: [
        { x: 10 * NM, y: 10 * NM },
        { x: 10 * NM, y: -20 * NM },
      ],
    });
    const joined = (projection: DesignerSchematicProjection) =>
      projection.nets.find((net) =>
        net.wireIds.includes(wireBetween(projection, top).id),
      )!;
    await run(remove("wire", wireBetween(await read(), below).id));
    const after = await read();
    expect(junctionNodes(after)).toHaveLength(1);
    expect(joined(after).wireIds).toContain(wireBetween(after, left).id);
  });
});

describe("a leftover node in an existing design", () => {
  const wire = (
    id: string,
    a: [number, number],
    b: [number, number],
  ): DesignerWire => ({
    id,
    sourcePinId: `${id}:a`,
    targetPinId: `${id}:b`,
    pointsNm: [
      { x: a[0] * NM, y: a[1] * NM },
      { x: b[0] * NM, y: b[1] * NM },
    ],
  });
  const node: DesignerPrimitive = {
    id: "node",
    kind: "junction",
    positionNm: { x: 0, y: 0 },
    rotationDeg: 0,
  };
  const crossing = [wire("h", [-5, 0], [5, 0]), wire("v", [0, -5], [0, 5])];

  test("does not connect two wires that cross over it, and shows no dot", () => {
    const derived = deriveNetsAndJunctions([], crossing, [], [node]);
    expect(derived.nets.map((net) => net.wireIds).sort()).toEqual([
      ["h"],
      ["v"],
    ]);
    expect(derived.junctions).toEqual([]);
  });

  test("a wire that ends on the node makes it connect again", () => {
    const branch = {
      ...wire("b", [0, 0], [3, 0]),
      sourcePinId: "primitive:node",
    };
    const derived = deriveNetsAndJunctions(
      [],
      [...crossing, branch],
      [],
      [node],
    );
    expect(derived.nets).toHaveLength(1);
    expect(derived.junctions).toContainEqual({ xNm: 0, yNm: 0 });
  });
});
