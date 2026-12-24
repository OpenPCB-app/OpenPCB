/**
 * ERC rules over drawn schematics: nets are derived from the pins, wires and
 * names of each sheet, the way the app does it.
 */
import { describe, expect, test } from "bun:test";
import { runErc } from "../../../modules/designer/backend/erc/erc-engine";
import {
  projectionFromWorld,
  projectionToWorld,
} from "../../../modules/designer/backend/projection-world";
import type {
  DesignerLabel,
  DesignerPin,
  DesignerPlacedPart,
  DesignerPrimitive,
  DesignerSchematicProjection,
  DesignerWire,
  ErcViolation,
} from "../../../sdks/designer";
import { ercPart, ercProjection } from "./helpers/erc-fixtures";

const GRID = 1_270_000;
type At = [number, number];
const nm = ([x, y]: At) => ({ x: x * GRID, y: y * GRID });

type PinSpec = {
  type: string;
  at: At;
  number?: string;
  name?: string;
  unit?: number;
  intent?: DesignerPin["electricalIntent"];
};

function part(reference: string, pins: PinSpec[]): DesignerPlacedPart {
  return {
    ...ercPart(
      pins.map((spec, index) => ({
        id: `${reference}.${spec.number ?? index + 1}`,
        originPinKey: String(index),
        number: spec.number ?? String(index + 1),
        name: spec.name ?? "",
        electricalType: spec.type,
        ...(spec.intent ? { electricalIntent: spec.intent } : {}),
        unit: spec.unit ?? 1,
        localPositionNm: nm(spec.at),
        worldPositionNm: nm(spec.at),
      })),
    ),
    id: reference,
    reference,
  };
}
const twoPin = (reference: string, a: At, b: At) =>
  part(reference, [
    { type: "passive", at: a },
    { type: "passive", at: b },
  ]);
const wire = (id: string, ...points: At[]): DesignerWire => ({
  id,
  sourcePinId: `${id}:source`,
  targetPinId: `${id}:target`,
  pointsNm: points.map(nm),
});
const label = (id: string, text: string, at: At): DesignerLabel => ({
  id,
  text,
  positionNm: nm(at),
});
const pwr = (id: string, railText: string, at: At): DesignerPrimitive => ({
  id,
  kind: "pwr",
  railText,
  positionNm: nm(at),
  rotationDeg: 0,
});
const portal = (id: string, portalText: string, at: At): DesignerPrimitive => ({
  id,
  kind: "net_portal",
  portalText,
  positionNm: nm(at),
  rotationDeg: 0,
});

function check(
  sheet: Partial<DesignerSchematicProjection>,
  ...codes: string[]
): ErcViolation[] {
  const projection = projectionFromWorld(
    "d",
    1,
    projectionToWorld(ercProjection(sheet)),
  );
  const { violations } = runErc(projection);
  return codes.length > 0
    ? violations.filter((violation) => codes.includes(violation.code))
    : violations;
}

describe("a part with both pins on one net", () => {
  const loop = [wire("w", [0, 0], [0, 5], [10, 5], [10, 0])];
  test("is a warning that names the part and the net", () => {
    const found = check({
      parts: [twoPin("R1", [0, 0], [10, 0])],
      wires: loop,
      labels: [label("l", "NET", [0, 5])],
    });
    expect(found.map(({ code, severity }) => [code, severity])).toEqual([
      ["PART_SHORTED", "warning"],
    ]);
    expect(found[0]!.message).toContain('Both pins of R1 are on net "NET"');
  });

  test("the same label on both pins counts as well", () => {
    expect(
      check({
        parts: [twoPin("D1", [0, 0], [10, 0])],
        labels: [label("a", "NET", [0, 0]), label("b", "net", [10, 0])],
      }).map(({ code }) => code),
    ).toEqual(["PART_SHORTED"]);
  });

  test("jumpers and net ties are meant to do that", () => {
    for (const reference of ["JP1", "NT2"])
      expect(
        check({ parts: [twoPin(reference, [0, 0], [10, 0])], wires: loop }),
      ).toEqual([]);
  });
});

describe("two names on one net", () => {
  const parts = [twoPin("R1", [0, 0], [10, 0]), twoPin("R2", [20, 0], [30, 0])];
  const wires = [wire("w", [10, 0], [20, 0])];
  const conflicts = (sheet: Partial<DesignerSchematicProjection>) =>
    check({ parts, wires, ...sheet }, "NET_NAME_CONFLICT");

  test("two labels: names the one that is used and points at both", () => {
    const [found, ...rest] = conflicts({
      labels: [label("a", "MOSI", [12, 0]), label("b", "MISO", [18, 0])],
    });
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ severity: "warning" });
    expect(found!.message).toContain('Net "MISO" is also named "MOSI"');
    expect(found!.anchors.slice(1)).toEqual([
      { kind: "label", labelId: "a" },
      { kind: "label", labelId: "b" },
    ]);
  });

  test("a label on a power rail", () => {
    const [found] = conflicts({
      labels: [label("a", "SIG", [12, 0])],
      primitives: [pwr("p", "+5V", [10, 0])],
    });
    expect(found!.message).toContain('Net "+5V" is also named "SIG"');
  });

  test("two net portals", () => {
    const [found] = conflicts({
      primitives: [portal("a", "A1", [10, 0]), portal("b", "A0", [20, 0])],
    });
    expect(found!.message).toContain('Net "A0" is also named "A1"');
    expect(found!.anchors).toContainEqual({
      kind: "primitive",
      primitiveId: "a",
    });
  });

  test("the same name twice is clean, whatever its case", () => {
    expect(
      conflicts({
        labels: [label("a", "SDA", [12, 0]), label("b", "sda", [18, 0])],
        primitives: [portal("p", "SDA", [20, 0])],
      }),
    ).toEqual([]);
  });

  test("a label on ground is reported once, under its own code", () => {
    const sheet = {
      labels: [label("a", "SIG", [12, 0])],
      primitives: [
        {
          id: "g",
          kind: "gnd" as const,
          positionNm: nm([10, 0]),
          rotationDeg: 0 as const,
        },
      ],
    };
    expect(conflicts(sheet)).toEqual([]);
    expect(
      check({ parts, wires, ...sheet }, "LABEL_OVERRIDDEN_BY_GND"),
    ).toHaveLength(1);
  });
});

describe("a net name that reaches one pin", () => {
  const parts = [twoPin("R1", [0, 0], [10, 0]), twoPin("R2", [0, 9], [10, 9])];
  const named = (sheet: Partial<DesignerSchematicProjection>) =>
    check({ parts, ...sheet }, "SINGLE_PIN_NET_NAME");

  test("a misspelt name is reported at both labels", () => {
    const found = named({
      labels: [label("a", "SDA", [10, 0]), label("b", "SDS", [0, 9])],
    });
    expect(found).toHaveLength(2);
    expect(found).toContainEqual({
      code: "SINGLE_PIN_NET_NAME",
      severity: "warning",
      message:
        'Net name "SDA" reaches only one pin (R1.2). Check the spelling, or connect the other end',
      anchors: [{ kind: "label", labelId: "a" }],
    });
    expect(found.flatMap(({ anchors }) => anchors)).toContainEqual({
      kind: "label",
      labelId: "b",
    });
  });

  test("the same name at two pins is clean, for labels and portals", () => {
    expect(
      named({
        labels: [label("a", "SDA", [10, 0])],
        primitives: [portal("b", "SDA", [0, 9])],
      }),
    ).toEqual([]);
  });

  test("a power port may feed a single pin", () => {
    expect(
      named({
        labels: [label("a", "VCC", [10, 0])],
        primitives: [pwr("p", "VCC", [10, 0])],
      }),
    ).toEqual([]);
  });
});

describe("a wire that ends nowhere", () => {
  const parts = [twoPin("R1", [0, 0], [10, 0])];
  const node: DesignerPrimitive = {
    id: "node",
    kind: "junction",
    positionNm: nm([20, 0]),
    rotationDeg: 0,
  };
  const stub = { ...wire("w", [10, 0], [20, 0]), targetPinId: "primitive:node" };
  const dangling = (sheet: Partial<DesignerSchematicProjection>) =>
    check({ parts, primitives: [node], ...sheet }, "DANGLING_WIRE_END");

  test("is a warning on the wire", () => {
    expect(dangling({ wires: [stub] })).toMatchObject([
      { severity: "warning", anchors: [{ kind: "wire", wireId: "w" }] },
    ]);
  });

  test("a label, a pin or another wire at that end makes it fine", () => {
    expect(
      dangling({ wires: [stub], labels: [label("l", "OUT", [20, 0])] }),
    ).toEqual([]);
    expect(
      dangling({
        parts: [...parts, twoPin("R2", [20, 0], [30, 0])],
        wires: [stub],
      }),
    ).toEqual([]);
    expect(
      dangling({ wires: [stub, wire("across", [20, -5], [20, 5])] }),
    ).toEqual([]);
  });
});

describe("pins a symbol stacks on one spot", () => {
  const stacked = (type: string, name: string, second = type): PinSpec[] => [
    { type, name, at: [0, 0] },
    { type: second, name, at: [0, 0] },
  ];

  test("two paralleled supply outputs do not fight", () => {
    expect(
      check({
        parts: [
          part("U1", stacked("power_out", "VOUT")),
          part("U2", [{ type: "power_in", at: [10, 0] }]),
        ],
        wires: [wire("w", [0, 0], [10, 0])],
      }),
    ).toEqual([]);
  });

  test("a floating input stacked with a passive pin is one open pin", () => {
    const found = check({ parts: [part("U1", stacked("input", "EN", "passive"))] });
    expect(found).toMatchObject([
      {
        code: "UNCONNECTED_INPUT_PIN",
        anchors: [
          { kind: "pin", pinId: "U1.1" },
          { kind: "pin", pinId: "U1.2" },
        ],
      },
    ]);
    expect(found[0]!.message).toStartWith("U1.1/2 is not connected");
  });

  test("outputs of two units on one spot stay an error", () => {
    expect(
      check(
        {
          parts: [
            part("U1", [
              { type: "output", at: [0, 0], number: "1", unit: 1 },
              { type: "output", at: [0, 0], number: "7", unit: 2 },
            ]),
          ],
        },
        "OUTPUT_OUTPUT_SHORT",
      ),
    ).toHaveLength(1);
  });

  test("different functions on one spot are still reported", () => {
    expect(
      check(
        { parts: [part("U1", stacked("output", "X", "power_out"))] },
        "OUTPUT_OUTPUT_SHORT",
      ),
    ).toHaveLength(1);
  });
});

describe("pin types that share a net", () => {
  const TYPES = [
    "input",
    "output",
    "bidirectional",
    "tri_state",
    "passive",
    "free",
    "unspecified",
    "power_in",
    "power_out",
    "open_collector",
    "open_emitter",
  ];
  const FIGHT = new Set([
    "output+output",
    "output+power_out",
    "output+open_collector",
    "output+open_emitter",
    "power_out+power_out",
    "tri_state+power_out",
    "power_out+open_collector",
    "power_out+open_emitter",
  ]);

  const pair = (a: string, b: string) =>
    check({
      parts: [
        part("U1", [{ type: a, at: [0, 0] }]),
        part("U2", [{ type: b, at: [10, 0] }]),
      ],
      wires: [wire("w", [0, 0], [10, 0])],
    });

  test("only outputs that hold the line against each other are an error", () => {
    TYPES.forEach((a, index) =>
      TYPES.slice(index).forEach((b) => {
        const conflict = pair(a, b).filter(
          ({ code }) => code === "OUTPUT_OUTPUT_SHORT",
        );
        expect(`${a}+${b}: ${conflict.length}`).toBe(
          `${a}+${b}: ${FIGHT.has(`${a}+${b}`) ? 1 : 0}`,
        );
        expect(conflict.every(({ severity }) => severity === "error")).toBe(true);
      }),
    );
  });

  test("a wired no-connect pin is an error next to any type", () => {
    for (const type of [...TYPES, "no_connect"]) {
      const found = pair("no_connect", type).filter(
        ({ code }) => code === "NO_CONNECT_VIOLATION",
      );
      expect(found.every(({ severity }) => severity === "error")).toBe(true);
      expect(found.length).toBe(type === "no_connect" ? 2 : 1);
    }
  });

  test("one violation per net, however many pins fight", () => {
    const found = check({
      parts: ["output", "output", "open_collector"].map((type, index) =>
        part(`U${index + 1}`, [{ type, at: [index * 10, 0] }]),
      ),
      wires: [wire("w", [0, 0], [20, 0])],
    });
    expect(found.map(({ code }) => code)).toEqual(["OUTPUT_OUTPUT_SHORT"]);
    expect(found[0]!.message).toContain("U1.1, U2.1, U3.1");
  });
});

describe("references and footprints", () => {
  const drawn = (reference: string, x: number) =>
    twoPin(reference, [x, 0], [x + 5, 0]);
  const codes = ["DUPLICATE_REFERENCE", "UNANNOTATED_REFERENCE", "MISSING_FOOTPRINT"];
  const find = (parts: DesignerPlacedPart[]) =>
    check({ parts }, ...codes).map(({ code, severity }) => [code, severity]);

  test("two parts of one name, whatever its case", () => {
    expect(
      find([{ ...drawn("R1", 0) }, { ...drawn("r1", 20) }, drawn("R2", 40)]),
    ).toEqual([["DUPLICATE_REFERENCE", "error"]]);
  });

  test("a reference without a number", () => {
    expect(find([drawn("R?", 0), drawn("C1", 20)])).toEqual([
      ["UNANNOTATED_REFERENCE", "warning"],
    ]);
  });

  test("a part without pads", () => {
    const bare = drawn("R1", 0);
    bare.footprint = {
      ...bare.footprint,
      preview: { ...bare.footprint.preview!, pads: [] },
    };
    expect(find([bare])).toEqual([["MISSING_FOOTPRINT", "warning"]]);
  });
});

describe("wires drawn on top of each other", () => {
  const parts = [
    twoPin("R1", [0, 0], [40, 0]),
    twoPin("R2", [5, 20], [30, -20]),
  ];
  const overlaps = (...wires: DesignerWire[]) =>
    check({ parts, wires }, "WIRES_OVERLAP");

  test("a shared run is one warning on both wires", () => {
    const found = overlaps(
      wire("a", [0, 0], [0, 10], [30, 10], [30, 5]),
      wire("b", [5, 20], [5, 10], [20, 10], [20, 25]),
    );
    expect(found).toMatchObject([
      {
        severity: "warning",
        anchors: [
          { kind: "wire", wireId: "a" },
          { kind: "wire", wireId: "b" },
        ],
      },
    ]);
  });

  test("two corners on one point look joined too", () => {
    expect(
      overlaps(
        wire("a", [0, 0], [10, 0], [10, 10]),
        wire("b", [10, -10], [10, 0], [20, 0]),
      ),
    ).toHaveLength(1);
  });

  test("a crossing at right angles is ordinary", () => {
    expect(
      overlaps(wire("a", [0, 0], [0, 10], [30, 10]), wire("b", [5, 20], [5, 0])),
    ).toEqual([]);
  });

  test("so is one of the diagonal wires that a KiCad import can bring", () => {
    expect(
      overlaps(
        wire("a", [0, 0], [5, 0], [15, 10]),
        wire("b", [5, 20], [15, 5]),
      ),
    ).toEqual([]);
  });

  test("wires of one net may share a run", () => {
    expect(
      overlaps(wire("a", [0, 0], [30, 0]), wire("b", [0, 0], [20, 0], [20, 9])),
    ).toEqual([]);
  });
});

test("a wire the router could not keep clear says so", () => {
  expect(
    check(
      {
        parts: [twoPin("R1", [0, 0], [10, 0])],
        wires: [{ ...wire("w", [0, 0], [0, 9]), routeStatus: "colliding" }],
      },
      "WIRE_NOT_CLEAR",
    ),
  ).toMatchObject([{ severity: "info", anchors: [{ kind: "wire", wireId: "w" }] }]);
});
