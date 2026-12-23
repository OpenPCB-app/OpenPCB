import { describe, expect, test } from "bun:test";
import { deriveNetsAndJunctions } from "../../../modules/designer/backend/projection-world";
import { autoRouteWirePointsDetailed } from "../../../shared/schematic-routing/wire-obstacles";
import { planPinMove } from "../../../shared/schematic-routing/move-plan";
import { isManhattanPath } from "../../../shared/schematic-routing/manhattan";
import type {
  DesignerLabel,
  DesignerPlacedPart,
  DesignerPrimitive,
  DesignerSchematicProjection,
  DesignerWire,
} from "../../../sdks/designer";

const GRID = 1_270_000;

/** Pin tips in grid steps from the part origin, as KiCad-style symbols have. */
const SYMBOLS = {
  /** Two pins in line, 6 steps apart (resistor, LED). */
  twoPin: [
    [-3, 0],
    [3, 0],
  ],
  /** One-sided connector with pins 2 steps apart. */
  header4: [
    [-4, 3],
    [-4, 1],
    [-4, -1],
    [-4, -3],
  ],
  /** Pins on both sides (SOIC-8 timer or op-amp drawn as a box). */
  box8: [
    [-8, 3],
    [-8, 1],
    [-8, -1],
    [-8, -3],
    [8, -3],
    [8, -1],
    [8, 1],
    [8, 3],
  ],
  /** Transistor: base left, collector top, emitter bottom. */
  bjt: [
    [-4, 0],
    [2, 4],
    [2, -4],
  ],
  /** Inputs on the left, output on the right. */
  opAmp: [
    [-6, 2],
    [-6, -2],
    [6, 0],
  ],
} as const;
type SymbolName = keyof typeof SYMBOLS;

/** Small deterministic generator, so a failure names a reproducible seed. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function part(
  id: string,
  symbol: SymbolName,
  gx: number,
  gy: number,
  vertical = false,
): DesignerPlacedPart {
  return {
    id,
    componentId: symbol,
    reference: id,
    value: "",
    rotationDeg: vertical ? 90 : 0,
    mirrored: false,
    positionNm: { x: gx * GRID, y: gy * GRID },
    pins: SYMBOLS[symbol].map(([px, py], index) => {
      const [x, y] = vertical ? [-py, px] : [px, py];
      return {
        id: `${id}:${index}`,
        originPinKey: `${index}`,
        number: `${index + 1}`,
        name: "",
        electricalType: "passive",
        unit: 1,
        localPositionNm: { x: px * GRID, y: py * GRID },
        worldPositionNm: { x: (gx + x) * GRID, y: (gy + y) * GRID },
      };
    }),
    propertiesJson: {},
  } as unknown as DesignerPlacedPart;
}

function projection(
  parts: DesignerPlacedPart[],
  wires: DesignerWire[] = [],
  labels: DesignerLabel[] = [],
  primitives: DesignerPrimitive[] = [],
): DesignerSchematicProjection {
  const { nets, junctions } = deriveNetsAndJunctions(
    parts,
    wires,
    labels,
    primitives,
  );
  return {
    designId: "d",
    revision: 1,
    parts,
    wires,
    labels,
    primitives,
    junctions,
    nets,
  };
}

/** Multi-pin nets as sorted pin lists — the circuit, whatever it looks like. */
function circuit(p: DesignerSchematicProjection): string[] {
  return p.nets
    .filter((net) => net.pinIds.length > 1)
    .map((net) => [...net.pinIds].sort().join(" "))
    .sort();
}

/** Parts on a loose grid, and nets that share out some of their pins. */
function randomCircuit(seed: number) {
  const next = rng(seed);
  const names = Object.keys(SYMBOLS) as SymbolName[];
  const count = 3 + Math.floor(next() * 6);
  // No two parts share a pin position: that would connect them by itself.
  const taken = new Set<string>();
  const parts: DesignerPlacedPart[] = [];
  for (let index = 0; parts.length < count; index += 1) {
    const candidate = part(
      `P${parts.length}`,
      names[Math.floor(next() * names.length)]!,
      (index % 3) * 22 + Math.floor(next() * 5),
      Math.floor(index / 3) * 14 + Math.floor(next() * 5),
      next() < 0.4,
    );
    const tips = candidate.pins.map(
      ({ worldPositionNm: tip }) => `${tip.x},${tip.y}`,
    );
    if (tips.some((tip) => taken.has(tip))) continue;
    for (const tip of tips) taken.add(tip);
    parts.push(candidate);
  }
  const pins = parts.flatMap((p) => p.pins.map((pin) => pin.id));
  for (let i = pins.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [pins[i], pins[j]] = [pins[j]!, pins[i]!];
  }
  const nets: string[][] = [];
  while (pins.length > 4) nets.push(pins.splice(0, 2 + Math.floor(next() * 3)));
  return { parts, nets };
}

/** Wire the netlist one connection at a time, as a user or an agent does. */
function wireUp(parts: DesignerPlacedPart[], nets: string[][]) {
  const pinById = new Map(
    parts.flatMap((p) => p.pins.map((pin) => [pin.id, pin] as const)),
  );
  const wires: DesignerWire[] = [];
  let unclean = 0;
  for (const net of nets) {
    for (let i = 1; i < net.length; i += 1) {
      const from = pinById.get(net[i - 1]!)!;
      const to = pinById.get(net[i]!)!;
      const result = autoRouteWirePointsDetailed(
        projection(parts, wires),
        from,
        to,
      );
      if (!result.clean) unclean += 1;
      expect(result.joinsForeignNet ?? false).toBe(false);
      expect(isManhattanPath(result.points)).toBe(true);
      expect(result.points[0]).toEqual(from.worldPositionNm);
      expect(result.points.at(-1)).toEqual(to.worldPositionNm);
      wires.push({
        id: `w${wires.length}`,
        sourcePinId: from.id,
        targetPinId: to.id,
        pointsNm: result.points,
      });
    }
  }
  return { wires, unclean };
}

const expectedCircuit = (nets: string[][]) =>
  nets.map((net) => [...net].sort().join(" ")).sort();

describe("schematic auto-router keeps nets apart", () => {
  test("header + resistor + LED: a wire never runs over the header's next pin", () => {
    // Every pin of the header faces left, the resistor sits below it: the plain
    // L from pin 1 to the resistor runs down over pins 2, 3 and 4.
    const parts = [
      part("J1", "header4", 0, 20),
      part("R1", "twoPin", -1, 0),
      part("D1", "twoPin", 14, 0),
    ];
    const nets = [
      ["J1:0", "R1:0"],
      ["R1:1", "D1:0"],
      ["D1:1", "J1:3"],
    ];
    const { wires } = wireUp(parts, nets);
    expect(circuit(projection(parts, wires))).toEqual(expectedCircuit(nets));
  });

  test("a wire from a corner pin to the other side goes around the body", () => {
    // Op-amp feedback: the output is on the right, the input is the lower left
    // pin. The body reaches 2.54 mm past the input pins.
    const parts = [part("U1", "opAmp", 0, 0)];
    const { wires } = wireUp(parts, [["U1:2", "U1:1"]]);
    expect(wires[0]!.pointsNm.map(({ x, y }) => [x / GRID, y / GRID])).toEqual([
      [6, 0],
      [6, -4],
      [-6, -4],
      [-6, -2],
    ]);
  });

  test("a part right next to the body does not open a way through it", () => {
    const parts = [part("U1", "opAmp", 0, 0), part("R1", "twoPin", 0, 6, true)];
    const { wires } = wireUp(parts, [["R1:0", "U1:1"]]);
    expect(wires[0]!.pointsNm.map(({ x, y }) => [x / GRID, y / GRID])).toEqual([
      [0, 3],
      [-7, 3],
      [-7, -2],
      [-6, -2],
    ]);
  });

  test("random circuits derive exactly the netlist that was wired", () => {
    const wrong: number[] = [];
    let wired = 0;
    let unclean = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const { parts, nets } = randomCircuit(seed);
      const drawn = wireUp(parts, nets);
      wired += drawn.wires.length;
      unclean += drawn.unclean;
      const got = circuit(projection(parts, drawn.wires));
      if (got.join("|") !== expectedCircuit(nets).join("|")) wrong.push(seed);
    }
    expect(wrong).toEqual([]);
    // Safe is not enough: nearly every wire must also be a tidy one.
    expect(unclean / wired).toBeLessThan(0.02);
  });

  test("on-grid pins get on-grid wires", () => {
    for (let seed = 1; seed <= 25; seed += 1) {
      const { parts, nets } = randomCircuit(seed);
      for (const wire of wireUp(parts, nets).wires)
        for (const point of wire.pointsNm)
          expect([point.x % GRID, point.y % GRID].map(Math.abs)).toEqual([0, 0]);
    }
  });

  test("keeps out of reach of another net's label", () => {
    const parts = [part("R1", "twoPin", 0, 0), part("R2", "twoPin", 20, 0)];
    const label: DesignerLabel = {
      id: "l",
      text: "VCC",
      positionNm: { x: 10 * GRID, y: 0 },
    };
    const { points } = autoRouteWirePointsDetailed(
      projection(parts, [], [label]),
      parts[0]!.pins[1]!,
      parts[1]!.pins[0]!,
    );
    const wire: DesignerWire = {
      id: "w",
      sourcePinId: "R1:1",
      targetPinId: "R2:0",
      pointsNm: points,
    };
    const net = projection(parts, [wire], [label]).nets.find((n) =>
      n.pinIds.includes("R1:1"),
    )!;
    expect(net.labelIds).toEqual([]);
  });
});

describe("moving a part keeps the circuit", () => {
  function moveBy(
    before: DesignerSchematicProjection,
    partIds: string | string[],
    dx: number,
    dy: number,
  ): DesignerSchematicProjection {
    const next = new Map(
      before.parts
        .filter((p) => [partIds].flat().includes(p.id))
        .flatMap((p) => p.pins)
        .map((pin) => [
          pin.id,
          {
            x: pin.worldPositionNm.x + dx * GRID,
            y: pin.worldPositionNm.y + dy * GRID,
          },
        ]),
    );
    const plan = planPinMove(before, next);
    return projection(
      before.parts.map((p) => ({
        ...p,
        pins: p.pins.map((pin) => ({
          ...pin,
          worldPositionNm: next.get(pin.id) ?? pin.worldPositionNm,
        })),
      })),
      before.wires.map((wire) => ({
        ...wire,
        pointsNm: plan.wires.get(wire.id)?.pointsNm ?? wire.pointsNm,
      })),
      before.labels.map((label) => ({
        ...label,
        positionNm: plan.labels.get(label.id) ?? label.positionNm,
      })),
      before.primitives.map((primitive) => ({
        ...primitive,
        positionNm: plan.primitives.get(primitive.id) ?? primitive.positionNm,
      })),
    );
  }

  test("random moves into free space never rewire anything", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const { parts, nets } = randomCircuit(seed);
      const before = projection(parts, wireUp(parts, nets).wires);
      // Below everything: no pin can land on an existing wire there.
      const after = moveBy(before, "P0", 7, -60);
      expect({ seed, nets: circuit(after) }).toEqual({
        seed,
        nets: circuit(before),
      });
    }
  });

  test("short moves connect only what a moved pin was dropped on", () => {
    let checked = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const { parts, nets } = randomCircuit(seed);
      const before = projection(parts, wireUp(parts, nets).wires);
      const next = rng(seed * 7919);
      const dx = Math.floor(next() * 13) - 6;
      const dy = Math.floor(next() * 13) - 6;
      const after = moveBy(before, "P0", dx, dy);
      // A pin dropped on something that stayed put connects, as anywhere.
      const isMoved = (id: string) => id.startsWith("P0:");
      const stayed = [
        ...before.wires
          .filter((w) => !isMoved(w.sourcePinId) && !isMoved(w.targetPinId))
          .map((w) => w.pointsNm),
        ...parts
          .slice(1)
          .flatMap((p) => p.pins.map((pin) => [pin.worldPositionNm])),
      ];
      const dropped = after.parts[0]!.pins.some(({ worldPositionNm: tip }) =>
        stayed.some((path) =>
          path.some((b, i) => {
            const a = path[i - 1] ?? b;
            return (
              tip.x >= Math.min(a.x, b.x) &&
              tip.x <= Math.max(a.x, b.x) &&
              tip.y >= Math.min(a.y, b.y) &&
              tip.y <= Math.max(a.y, b.y)
            );
          }),
        ),
      );
      if (dropped) continue;
      checked += 1;
      expect({ seed, nets: circuit(after) }).toEqual({
        seed,
        nets: circuit(before),
      });
    }
    expect(checked).toBeGreaterThan(80);
  });

  test("moving everything moves everything: no wire is redrawn", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const { parts, nets } = randomCircuit(seed);
      const before = projection(parts, wireUp(parts, nets).wires);
      const everyPart = parts.map((p) => p.id);
      // Small steps put moved pins right where other nets were a moment ago.
      for (const [dx, dy] of [[1, 0], [0, -2], [22, 14]] as const) {
        const after = moveBy(before, everyPart, dx, dy);
        expect(circuit(after)).toEqual(circuit(before));
        expect(after.wires.map((wire) => wire.pointsNm)).toEqual(
          before.wires.map((wire) =>
            wire.pointsNm.map((point) => ({
              x: point.x + dx * GRID,
              y: point.y + dy * GRID,
            })),
          ),
        );
      }
    }
  });

  test("moving part of a circuit keeps the wires inside the selection as drawn", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const { parts, nets } = randomCircuit(seed);
      const before = projection(parts, wireUp(parts, nets).wires);
      const after = moveBy(before, ["P0", "P1"], 3, -70);
      expect({ seed, nets: circuit(after) }).toEqual({
        seed,
        nets: circuit(before),
      });
    }
  });

  test("a ground flag on a pin comes along; one that also holds another pin stays", () => {
    const flagAt = (x: number): DesignerPrimitive => ({
      id: "g",
      kind: "gnd",
      positionNm: { x: x * GRID, y: 0 },
      rotationDeg: 0,
    });
    const alone = projection([part("R1", "twoPin", 0, 0)], [], [], [flagAt(3)]);
    const moved = moveBy(alone, "R1", 5, 5);
    expect(moved.primitives[0]!.positionNm).toEqual({ x: 8 * GRID, y: 5 * GRID });
    expect(moved.nets.find((n) => n.pinIds.includes("R1:1"))!.name).toBe("GND");

    const shared = projection(
      [part("R1", "twoPin", 0, 0), part("R2", "twoPin", 6, 0)],
      [],
      [],
      [flagAt(3)],
    );
    expect(moveBy(shared, "R1", 5, 5).primitives[0]!.positionNm).toEqual({
      x: 3 * GRID,
      y: 0,
    });
  });

  test("hand-placed corners are kept unless they would short another net", () => {
    const parts = [
      part("R1", "twoPin", 0, 0),
      part("R2", "twoPin", 30, 20),
      part("R3", "twoPin", 15, -10),
    ];
    const wires: DesignerWire[] = [
      {
        id: "w",
        sourcePinId: "R1:1",
        targetPinId: "R2:0",
        pointsNm: [
          { x: 3 * GRID, y: 0 },
          { x: 12 * GRID, y: 0 },
          { x: 12 * GRID, y: 20 * GRID },
          { x: 27 * GRID, y: 20 * GRID },
        ],
      },
    ];
    const before = projection(parts, wires);
    const harmless = moveBy(before, "R1", 0, 2);
    expect(harmless.wires[0]!.pointsNm).toContainEqual({
      x: 12 * GRID,
      y: 20 * GRID,
    });
    // Down to y = -10 the kept corner (12, …) would drag the wire over R3 pin 1.
    const risky = moveBy(before, "R1", 0, -10);
    expect(circuit(risky)).toEqual(["R1:1 R2:0"]);
  });

  test("a label rides along with the wire it names", () => {
    const parts = [part("R1", "twoPin", 0, 0), part("R2", "twoPin", 20, 0)];
    const wires: DesignerWire[] = [
      {
        id: "w",
        sourcePinId: "R1:1",
        targetPinId: "R2:0",
        pointsNm: [
          { x: 3 * GRID, y: 0 },
          { x: 17 * GRID, y: 0 },
        ],
      },
    ];
    const before = projection(parts, wires, [
      { id: "l", text: "SDA", positionNm: { x: 8 * GRID, y: 0 } },
    ]);
    const after = moveBy(before, "R1", 0, 12);
    const net = after.nets.find((n) => n.pinIds.includes("R1:1"))!;
    expect(net.name).toBe("SDA");
    expect(net.pinIds).toContain("R2:0");
  });
});
