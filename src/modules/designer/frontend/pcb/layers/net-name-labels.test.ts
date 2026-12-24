import { describe, expect, it } from "vitest";
import type { PcbPlacedPart, PcbTrace } from "../../../../../sdks";
import {
  MAX_NET_NAMES,
  largestNames,
  namedPads,
  padNetNames,
  trackNetNames,
  type NetNameView,
} from "./net-name-labels";

const view = (pxPerMm: number, half = 1_000, mirrored = false): NetNameView => ({
  pxPerMm, minX: -half, maxX: half, minY: -half, maxY: half, mirrored,
});
const names = { gnd: "GND", sda: "SDA", long: "Net-(U1-Pad3)", nc: "unconnected-(1)" };

/** A part with pads 1 and 2 beside each other, 1.5 × 0.6 mm each. */
function part(id: string, x: number, y: number, pose: Partial<PcbPlacedPart> = {}, drill?: number): PcbPlacedPart {
  const pad = (number: string, dx: number) => ({
    id: number, number, shape: "rect", centerMm: { x: dx, y: 0 }, widthMm: 1.5,
    heightMm: drill ? 1.5 : 0.6, rotationDeg: 0, drillDiameterMm: drill,
  });
  return {
    id, partId: id, reference: id, positionMm: { x, y }, rotationDeg: 0, mirrored: false, layer: "F.Cu",
    footprint: { preview: { pads: [pad("1", -1.5), pad("2", 1.5)] } }, ...pose,
  } as unknown as PcbPlacedPart;
}
const pads = (placements: PcbPlacedPart[], net = "gnd") =>
  namedPads({
    placements, freePads: [], layerCount: 2,
    padNets: Object.fromEntries(placements.map((item) => [`${item.id}|2`, net])),
  });
const track = (points: Array<[number, number]>, widthMm = 0.25): PcbTrace =>
  ({
    id: "t", netId: "sda", layer: "F.Cu", widthMm,
    pointsNm: points.map(([x, y]) => ({ x: x * 1e6, y: y * 1e6 })),
  }) as unknown as PcbTrace;
const degrees = (rad: number) => Math.round((rad * 180) / Math.PI);

describe("net names on pads", () => {
  it("appear when they can be read, and only on pads with a net", () => {
    const board = pads([part("R1", 0, 0)]);
    expect(padNetNames(board, names, ["F.Cu"], view(20))).toEqual([]);
    const shown = padNetNames(board, names, ["F.Cu"], view(60));
    expect(shown.map((label) => label.text)).toEqual(["GND"]);
    expect(shown[0]!.fontMm * 60).toBeGreaterThanOrEqual(9);
  });

  it("stand beside the pad number and inside the pad", () => {
    const [label] = padNetNames(pads([part("R1", 0, 0)]), names, ["F.Cu"], view(60));
    const halfText = (3 * 0.65 * label!.fontMm) / 2;
    expect(label!.x - halfText).toBeGreaterThan(1.5 + 0.09);
    expect(label!.x + halfText).toBeLessThanOrEqual(2.25);
    expect(label!.y).toBe(0);
  });

  it("stand clear of the hole of a drilled pad", () => {
    const [label] = padNetNames(pads([part("J1", 0, 0, {}, 0.8)]), names, ["F.Cu"], view(100));
    expect(Math.abs(label!.y) - label!.fontMm / 2).toBeGreaterThanOrEqual(0.4);
    expect(label!.layer).toBeNull();
  });

  it("are never upside down, on a turned part or from below", () => {
    for (const rotationDeg of [0, 45, 90, 135, 180, 270])
      for (const mirrored of [false, true]) {
        const [label] = padNetNames(pads([part("R1", 0, 0, { rotationDeg })]), names, ["F.Cu"], view(80, 1_000, mirrored));
        expect(degrees(label!.angle)).toBeGreaterThan(-90);
        expect(degrees(label!.angle)).toBeLessThanOrEqual(90);
      }
  });

  it("are left out on a pin that is connected to nothing", () => {
    expect(padNetNames(pads([part("R1", 0, 0)], "nc"), names, ["F.Cu"], view(400))).toEqual([]);
  });

  it("wait for a closer view when the name is long, and follow the layers that are shown", () => {
    const board = pads([part("R1", 0, 0)], "long");
    expect(padNetNames(board, names, ["F.Cu"], view(60))).toEqual([]);
    expect(padNetNames(board, names, ["F.Cu"], view(300))).toHaveLength(1);
    expect(padNetNames(board, names, ["B.Cu"], view(300))).toEqual([]);
  });

  it("stay few on a board with 1,000 pads", () => {
    const board = pads(Array.from({ length: 1_000 }, (_, i) => part(`R${i}`, (i % 40) * 5, Math.floor(i / 40) * 3)));
    expect(board).toHaveLength(1_000);
    expect(padNetNames(board, names, ["F.Cu"], view(8))).toEqual([]);
    const near = { ...view(40), minX: 0, maxX: 35, minY: 0, maxY: 20 };
    expect(padNetNames(board, names, ["F.Cu"], near).length).toBeLessThan(60);
    const all = padNetNames(board, names, ["F.Cu"], view(40));
    expect(all).toHaveLength(1_000);
    expect(largestNames(all, MAX_NET_NAMES)).toHaveLength(MAX_NET_NAMES);
  });
});

describe("net names on tracks", () => {
  it("fit in the track and appear only when they can be read", () => {
    const board = [track([[0, 0], [10, 0]])];
    expect(trackNetNames(board, names, "F.Cu", view(20))).toEqual([]);
    const [label] = trackNetNames(board, names, "F.Cu", view(60));
    expect(label).toMatchObject({ text: "SDA", y: 0, angle: 0 });
    expect(label!.fontMm).toBeLessThan(0.25);
    expect(trackNetNames(board, names, "B.Cu", view(60))).toEqual([]);
  });

  it("skip a piece that is too short", () => {
    expect(trackNetNames([track([[0, 0], [0.8, 0], [0.8, 9]])], names, "F.Cu", view(60)).map((label) => label.x)).toEqual([0.8]);
  });

  it("lie along the track as it is seen, from below too", () => {
    const board = [track([[0, 0], [7, 7]])];
    expect(degrees(trackNetNames(board, names, "F.Cu", view(60))[0]!.angle)).toBe(45);
    expect(degrees(trackNetNames(board, names, "F.Cu", view(60, 1_000, true))[0]!.angle)).toBe(-45);
  });

  it("keep their places on a long track while the view moves", () => {
    const board = [track([[0, 0], [200, 0]])];
    const from = (minX: number) =>
      trackNetNames(board, names, "F.Cu", { ...view(100), minX, maxX: minX + 14 }).map((label) => label.x);
    const [here, further] = [from(20), from(24)];
    expect(here.length).toBeGreaterThan(1);
    expect(here.length).toBeLessThan(6);
    expect(here.filter((x) => x >= 24)).toEqual(further.filter((x) => x <= 34));
  });
});
