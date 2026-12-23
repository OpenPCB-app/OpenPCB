import { describe, expect, test } from "bun:test";
import type { DesignerSchematicProjection, DesignerSDK } from "../../../sdks";
import {
  bootDesignerRuntime,
  dispatchOk,
  envelope,
  TEST_SESSION,
  type TestServer,
} from "./helpers/designer-runtime";

const STEP_MM = 1.27;

/** Import a drawn symbol with pin tips at the given grid steps. */
async function importSymbol(
  server: TestServer,
  name: string,
  tips: ReadonlyArray<readonly [number, number]>,
): Promise<string> {
  const response = await server.fetch(
    new Request("http://localhost/api/modules/library/imports/drawn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        drawnSymbol: {
          source: {
            name,
            unitCount: 1,
            referenceText: "U?",
            valueText: name,
            pins: tips.map(([x, y], index) => ({
              id: `pin-${index + 1}`,
              name: `P${index + 1}`,
              number: `${index + 1}`,
              electricalType: "passive",
              positionMm: { x: x * STEP_MM, y: y * STEP_MM },
              lengthMm: 1,
              rotationDeg: 0,
              unit: 1,
              hidden: false,
            })),
            graphics: [],
            warnings: [],
          },
          referencePrefix: "U",
        },
        footprintMode: "none",
        component: { name, description: "arrange test part" },
      }),
    }),
  );
  const body = (await response.json()) as { data?: { componentId?: string } };
  if (!body.data?.componentId) throw new Error(JSON.stringify(body));
  return body.data.componentId;
}

/** Nets as groups of pins, ports and labels; how they are drawn is left out. */
function circuit(projection: DesignerSchematicProjection): string[] {
  return projection.nets
    .map((net) =>
      [...net.pinIds, ...net.primitiveIds, ...net.labelIds].sort().join(" "),
    )
    .filter((group) => group.length > 0)
    .sort();
}

/** Middle of a wire's longest segment: surely on the wire, surely no corner. */
function middleOf(points: ReadonlyArray<{ x: number; y: number }>) {
  let best = { length: -1, x: 0, y: 0 };
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    if (length > best.length)
      best = {
        length,
        x: Math.round((a.x + b.x) / 2),
        y: Math.round((a.y + b.y) / 2),
      };
  }
  return { x: best.x, y: best.y };
}

const byId = <T extends { id: string }>(rows: readonly T[]) =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id));

const HEADER = [
  [-4, 3],
  [-4, 1],
  [-4, -1],
  [-4, -3],
] as const;
const TWO_PIN = [
  [-3, 0],
  [3, 0],
] as const;
const TIMER = [
  [-8, 3],
  [-8, 1],
  [-8, -1],
  [-8, -3],
  [8, -3],
  [8, -1],
  [8, 1],
  [8, 3],
] as const;

async function read(sdk: DesignerSDK, id: string) {
  const projection = await sdk.getSchematicProjection(id);
  if (!projection) throw new Error("design is gone");
  return projection;
}

/** A blinker: timer, header, resistors, LED and capacitor in one row, wired. */
async function blinker(label: string) {
  const { sdk, server } = await bootDesignerRuntime(label);
  const kinds = {
    header: await importSymbol(server, "Header", HEADER),
    two: await importSymbol(server, "TwoPin", TWO_PIN),
    timer: await importSymbol(server, "Timer", TIMER),
  };
  const design = await sdk.createDesign({ name: label });
  const place = async (kind: keyof typeof kinds, gx: number, gy: number) => {
    const { createdEntityId } = await dispatchOk(sdk, design.id, {
      type: "place_part",
      componentId: kinds[kind],
      positionNm: { x: gx * 1_270_000, y: gy * 1_270_000 },
    });
    const part = (await read(sdk, design.id)).parts.find(
      (p) => p.id === createdEntityId,
    )!;
    return part.pins.map((pin) => pin.id);
  };
  const j = await place("header", 0, 0);
  const u = await place("timer", 30, 0);
  const r1 = await place("two", 60, 10);
  const r2 = await place("two", 60, -10);
  const d = await place("two", 90, 0);
  const c = await place("two", 90, 14);
  const wire = async (sourcePinId: string, targetPinId: string) =>
    (await dispatchOk(sdk, design.id, {
      type: "create_wire",
      sourcePinId,
      targetPinId,
    })).createdEntityId!;
  const pairs: Array<[string, string]> = [
    [j[0]!, u[7]!],
    [u[7]!, r1[0]!],
    [r1[1]!, u[6]!],
    [u[6]!, r2[0]!],
    [r2[1]!, u[5]!],
    [u[5]!, u[1]!],
    [u[1]!, c[0]!],
    [c[1]!, j[1]!],
    [j[1]!, u[0]!],
    [u[2]!, d[0]!],
    [d[1]!, j[2]!],
  ];
  const wires: string[] = [];
  for (const [a, b] of pairs) wires.push(await wire(a, b));
  return { sdk, server, id: design.id, pins: { j, u, r1, r2, d, c }, wires, pairs };
}

describe("placement edits never change the circuit", () => {
  test("dragging, turning and mirroring wired parts", async () => {
    const { sdk, id, pins } = await blinker("group-move");
    const before = await read(sdk, id);
    const by = { x: -7 * 1_270_000, y: 2 * 1_270_000 };
    const moveAll = await sdk.dispatchCommand(
      id,
      envelope(id, null, {
        type: "batch_commands",
        commands: before.parts.map((part) => ({
          type: "move_part" as const,
          partId: part.id,
          positionNm: {
            x: part.positionNm.x + by.x,
            y: part.positionNm.y + by.y,
          },
        })),
      }),
    );
    expect(moveAll.ok).toBe(true);
    const moved = await read(sdk, id);
    expect(circuit(moved)).toEqual(circuit(before));
    expect(byId(moved.wires).map((wire) => wire.pointsNm)).toEqual(
      byId(before.wires).map((wire) =>
        wire.pointsNm.map((point) => ({ x: point.x + by.x, y: point.y + by.y })),
      ),
    );
    // Turn and mirror the parts with the most wires in place.
    for (const pinId of [pins.u[0]!, pins.j[0]!]) {
      const { id: partId } = before.parts.find((part) =>
        part.pins.some((pin) => pin.id === pinId),
      )!;
      await dispatchOk(sdk, id, { type: "rotate_part", partId, rotationDeg: 180 });
      expect(circuit(await read(sdk, id))).toEqual(circuit(before));
      await dispatchOk(sdk, id, { type: "mirror_part", partId, mirrored: true });
      expect(circuit(await read(sdk, id))).toEqual(circuit(before));
    }
  });
});

describe("arrange redraws a circuit and never changes it", () => {
  test("connecting pins by id yields exactly those nets", async () => {
    const { sdk, id, pairs } = await blinker("connect-exact");
    const groups: Array<Set<string>> = [];
    for (const [a, b] of pairs) {
      const hit = groups.filter((g) => g.has(a) || g.has(b));
      const merged = new Set([a, b, ...hit.flatMap((g) => [...g])]);
      for (const g of hit) groups.splice(groups.indexOf(g), 1);
      groups.push(merged);
    }
    const nets = (await read(sdk, id)).nets
      .filter((net) => net.pinIds.length > 1)
      .map((net) => [...net.pinIds].sort().join(" "))
      .sort();
    expect(nets).toEqual(groups.map((g) => [...g].sort().join(" ")).sort());
  });

  test("wires, labels, flags and touching pins keep their nets", async () => {
    const { sdk, server, id, pins, wires } = await blinker("arrange-circuit");
    const at = async (pinId: string) =>
      (await read(sdk, id)).parts
        .flatMap((part) => part.pins)
        .find((pin) => pin.id === pinId)!.worldPositionNm;
    // A label in the middle of a wire, and one right on a pin.
    const path = (await read(sdk, id)).wires.find((w) => w.id === wires[9])!;
    await dispatchOk(sdk, id, {
      type: "upsert_label",
      text: "LED_K",
      positionNm: middleOf(path.pointsNm),
    });
    await dispatchOk(sdk, id, {
      type: "upsert_label",
      text: "VBAT",
      positionNm: await at(pins.j[0]!),
    });
    // A ground flag dropped straight on a pin, without a wire.
    await dispatchOk(sdk, id, {
      type: "place_gnd_port",
      positionNm: await at(pins.u[0]!),
    });
    // A part whose pin touches a free header pin: connected by contact only.
    const free = await at(pins.j[3]!);
    await dispatchOk(sdk, id, {
      type: "place_part",
      componentId: await importSymbol(server, "TestPoint", TWO_PIN),
      positionNm: { x: free.x - 3 * 1_270_000, y: free.y },
    });

    const before = await read(sdk, id);
    expect(before.nets.some((net) => net.name === "LED_K")).toBe(true);
    await dispatchOk(sdk, id, { type: "auto_arrange_schematic" });
    const after = await read(sdk, id);

    expect(after.parts.map((p) => p.positionNm)).not.toEqual(
      before.parts.map((p) => p.positionNm),
    );
    expect(circuit(after)).toEqual(circuit(before));
    expect(after.nets.map((net) => net.name).sort()).toEqual(
      before.nets.map((net) => net.name).sort(),
    );

    // Arranging twice is as safe as once, and one undo brings everything back.
    await dispatchOk(sdk, id, { type: "auto_arrange_schematic" });
    expect(circuit(await read(sdk, id))).toEqual(circuit(before));
    await sdk.undo(id, TEST_SESSION);
    await sdk.undo(id, TEST_SESSION);
    const restored = await read(sdk, id);
    expect(byId(restored.wires)).toEqual(byId(before.wires));
    expect(byId(restored.labels)).toEqual(byId(before.labels));
    expect(byId(restored.primitives)).toEqual(byId(before.primitives));
  });

  test("a junction node moves to what it joins", async () => {
    const { sdk, id, pins, wires } = await blinker("arrange-junction");
    const wire = (await read(sdk, id)).wires.find((w) => w.id === wires[0])!;
    await dispatchOk(sdk, id, {
      type: "create_wire_junction",
      sourcePinId: pins.u[3]!,
      wireId: wire.id,
      targetPointNm: middleOf(wire.pointsNm),
    });
    const before = await read(sdk, id);
    expect(before.primitives.some((p) => p.kind === "junction")).toBe(true);
    // The tap joined the free pin to that wire's net and to nothing else.
    const tapped = before.nets.find((n) => n.wireIds.includes(wire.id))!;
    expect(tapped.pinIds).toContain(pins.u[3]!);
    expect(tapped.pinIds.length).toBe(4);
    await dispatchOk(sdk, id, {
      type: "auto_arrange_schematic",
      originNm: { x: 400_000_000, y: 400_000_000 },
    });
    const after = await read(sdk, id);
    expect(circuit(after)).toEqual(circuit(before));
    const junction = after.primitives.find((p) => p.kind === "junction")!;
    const pinXs = after.parts.flatMap((p) =>
      p.pins.map((pin) => pin.worldPositionNm.x),
    );
    expect(junction.positionNm.x).toBeGreaterThanOrEqual(Math.min(...pinXs));
    expect(junction.positionNm.x).toBeLessThanOrEqual(Math.max(...pinXs));
  });

  test("moving a part takes its wire's label along", async () => {
    const { sdk, id, pins, wires } = await blinker("move-label");
    const path = (await read(sdk, id)).wires.find((w) => w.id === wires[9])!;
    await dispatchOk(sdk, id, {
      type: "upsert_label",
      text: "LED_K",
      positionNm: middleOf(path.pointsNm),
    });
    const before = await read(sdk, id);
    const led = before.parts.find((p) =>
      p.pins.some((pin) => pin.id === pins.d[0]),
    )!;
    const moved = await sdk.dispatchCommand(
      id,
      envelope(id, null, {
        type: "move_part",
        partId: led.id,
        positionNm: { x: 90 * 1_270_000, y: -60 * 1_270_000 },
      }),
    );
    expect(moved.ok).toBe(true);
    const after = await read(sdk, id);
    expect(circuit(after)).toEqual(circuit(before));
    expect(
      after.nets.find((net) => net.pinIds.includes(pins.d[0]!))!.name,
    ).toBe("LED_K");
  });
});
