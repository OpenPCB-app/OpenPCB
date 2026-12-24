import { describe, expect, test } from "bun:test";
import { board, pad, placement, projection } from "../../../../../core/backend/tests/helpers/drc-fixtures";
import { BoardModel, padSize } from "./board-model";
import { conflictsOf } from "./place-tool";

const named = (netNames: Record<string, string>, references: string[] = []) =>
  new BoardModel({ ...projection({ board: board(), placements: references.map((reference, index) => placement(`p${index}`, { reference })) }), netNames }, {});

describe("names on a board", () => {
  test("a net is found whatever the case, unless two nets differ in nothing else", () => {
    expect(named({ n1: "SDA" }).netId("sda")).toBe("n1");
    const both = named({ n1: "Clk", n2: "CLK" });
    expect(both.netId("Clk")).toBe("n1");
    expect(both.netId("CLK")).toBe("n2");
    expect(() => both.netId("clk")).toThrow("clk is not unique: this design has the nets Clk, CLK.");
    expect(() => both.netId("CLK2")).toThrow("No net CLK2");
  });

  test("an empty name is called empty, with the names there are", () => {
    const small = named({ n1: "SDA", n2: "SCL" }, ["C1"]);
    expect(() => small.netId(" ")).toThrow("A net name is empty. This board has: SDA, SCL.");
    expect(() => small.netsMatching("")).toThrow("A net name is empty.");
    expect(() => small.placement("")).toThrow("A component name is empty. This board has: C1.");
  });

  test("the size of a pad is the one it has on the board", () => {
    const sizes = (rotationDeg: number) => padSize(new BoardModel(projection({ board: board(), placements: [placement("p0", { rotationDeg: rotationDeg as 0, pads: [pad("1", { x: 1, y: 0 }, 1.3, 0.3)] })] }), {}).pads[0]!);
    expect([0, 180, 360].map(sizes)).toEqual(Array.from({ length: 3 }, () => ({ size_mm: [1.3, 0.3] })));
    expect([90, 270, -90].map(sizes)).toEqual(Array.from({ length: 3 }, () => ({ size_mm: [0.3, 1.3] })));
    expect(sizes(45)).toEqual({ size_before_rotation_mm: [1.3, 0.3], rotation_deg: 45 });
  });

  test("a component is taken as written when another differs only in case", () => {
    const both = named({}, ["C1", "c1"]);
    expect(both.placement("C1").id).toBe("p0");
    expect(both.placement("c1").id).toBe("p1");
    expect(named({}, ["C1"]).placement("c1").id).toBe("p0");
  });
});

test("a part turned by 45° is over the edge only where its own outline is", () => {
  const outline = { kind: "roundrect" as const, widthMm: 50, heightMm: 30, cornerRadiusMm: 5, centerMm: { x: 0, y: 0 } };
  const at = (x: number, y: number, rotationDeg: number) => {
    const part = placement("p0", { reference: "U1", positionMm: { x, y }, rotationDeg: rotationDeg as 0 });
    const model = new BoardModel(projection({ board: board({ outline }), placements: [part] }), { p0: { minX: -2, minY: -0.5, maxX: 2, maxY: 0.5 } });
    return conflictsOf(model, part, model.extent(part)!);
  };
  // The upper right corner is a circle of 5 mm around (20, 10), and the part lies across it. At (22, 12) its farthest
  // corner is 3.88 mm from there, but the corner of its upright box 5.33 mm.
  expect(at(22, 12, 135)).toEqual([]);
  expect(at(23.5, 13.5, 135)).toEqual(["reaches over the board edge"]);
});
