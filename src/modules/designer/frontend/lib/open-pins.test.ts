import { expect, it } from "vitest";
import type { DesignerSchematicProjection } from "../../../../sdks";
import { openPinsOf } from "./open-pins";

const pin = (id: string, name: string, x: number) => ({
  id, name, electricalType: "passive", worldPositionNm: { x, y: 0 },
});
const net = (pinIds: string[], wireIds: string[] = []) => ({
  pinIds, wireIds, labelIds: [], primitiveIds: [],
});
const open = (pins: Array<ReturnType<typeof pin>>, nets: Array<ReturnType<typeof net>>) =>
  openPinsOf("U1", {
    parts: [{ id: "U1", pins }], nets,
  } as unknown as DesignerSchematicProjection).map(({ id }) => id);

it("pins stacked on one spot under one name do not connect each other", () => {
  const stacked = [pin("1", "TAB", 0), pin("2", "TAB", 0)];
  expect(open(stacked, [net(["1", "2"])])).toEqual(["1", "2"]);
  expect(open(stacked, [net(["1", "2"], ["w"])])).toEqual([]);
});

it("pins of different names, places or parts that share a net are connected", () => {
  expect(open([pin("1", "A", 0), pin("2", "B", 0)], [net(["1", "2"])])).toEqual([]);
  expect(open([pin("1", "A", 0), pin("2", "A", 5)], [net(["1", "2"])])).toEqual([]);
  expect(open([pin("1", "A", 0)], [net(["1", "other"])])).toEqual([]);
  expect(open([pin("1", "A", 0)], [net(["1"])])).toEqual(["1"]);
});
