import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";
import { stitchTool } from "./stitch-tool";

let fixture: BoardFixture;

beforeEach(async () => {
  fixture = await capacitorBoard();
  await fixture.client.call("pcb_edit_areas", { zones: [{ net: "GND", layers: ["F.Cu", "B.Cu"], whole_board: true }] });
});
afterEach(() => fixture.client.close());

const stitch = (args: Record<string, unknown>) => fixture.client.call("pcb_stitch", args);
const copper = (args: Record<string, unknown>) => fixture.client.call("pcb_edit_copper", args);
const vias = async () => (await fixture.board()).vias;
const errors = async () => (await fixture.client.domain.designer.runDrc(fixture.designId))!.violations.filter((item) => item.severity === "error" && item.code !== "UNCONNECTED_NET");
/** What the reasons say, without the places. */
const reasons = (data: any) => Object.fromEntries(data.stitching.left_out.by_reason.map((row: { why: string; count: number }) => [row.why, row.count]));

describe("pcb_stitch", () => {
  test("a grid over the board joins both planes in one undo step; a second call adds nothing", async () => {
    const { revision } = await fixture.board();
    const tried = await stitch({ net: "gnd", pitch_mm: 5, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", stitching: { net: "GND", layers: ["F.Cu", "B.Cu"], separate_pieces: { before: 2, after: 1 } } });
    expect(await vias()).toEqual([]);

    const { data } = await stitch({ net: "GND", pitch_mm: 5, action_id: "stitch_GND_1" });
    const placed = await vias();
    expect((await fixture.board()).revision).toBe(revision + 1);
    expect(data).toMatchObject({ status: "applied", stitching: { placed: placed.length, separate_pieces: { before: 2, after: 1 } }, drc: { new_count: 0 } });
    expect(placed.length).toBeGreaterThan(40);
    expect(data.stitching.placed + data.stitching.left_out.count).toBe(data.stitching.places);
    expect(placed.every((via) => via.fromLayer === "F.Cu" && via.toLayer === "B.Cu" && via.netId === placed[0]!.netId)).toBe(true);
    expect(await errors()).toEqual([]);

    expect((await stitch({ net: "GND", pitch_mm: 5, action_id: "stitch_GND_1" })).isError).toBe(false);
    const again = await stitch({ net: "GND", pitch_mm: 5 });
    expect(again.data).toMatchObject({ status: "unchanged", stitching: { placed: 0 } });
    expect(reasons(again.data)).toMatchObject({ "a via or plated pad of the net stands there or close by already": placed.length });
    expect(await vias()).toHaveLength(placed.length);
    await fixture.client.call("designer_undo", { editor: "pcb" });
    expect(await vias()).toEqual([]);
  });

  test("leaves out the places where a via would break a rule, and says what is there", async () => {
    await copper({ tracks: [{ net: "VIN", layer: "B.Cu", points: [[-20, 5], [20, 5]] }, { net: "VIN", layer: "F.Cu", points: [[0, -12], [0, -7]] }], vias: [{ net: "VIN", x_mm: 5, y_mm: -10 }] });
    await fixture.client.call("pcb_edit_areas", { keepouts: [{ layers: ["F.Cu"], forbids: ["vias"], area: { x1_mm: 8, y1_mm: -12, x2_mm: 12, y2_mm: -8 } }] });
    await fixture.client.call("pcb_set_board", { add_cutouts: [{ x_mm: -10, y_mm: -10, diameter_mm: 4 }] });
    const wanted = { net: "GND", pitch_mm: 5, area: { x1_mm: -10, y1_mm: -10, x2_mm: 10, y2_mm: 5 }, action_id: "stitch_GND_2" };
    const { data } = await stitch(wanted);
    expect(reasons(data)).toMatchObject({ "too close to a track": 6, "too close to a via": 1, "too close to a keepout": 1, "too close to a pad": 2, "outside the board or too close to its edge": 1 });
    const track = data.stitching.left_out.by_reason.find((row: { why: string }) => row.why === "too close to a track");
    expect(track.what[0]).toContain("(VIN) F.Cu");
    expect(track.what[1]).toContain("(VIN) B.Cu");
    expect(await errors()).toEqual([]);
    // The same places asked for once more: what is closed stays closed, and that is no failure.
    const again = await stitch({ ...wanted, action_id: "stitch_GND_3" });
    expect(again.isError).toBe(false);
    expect(again.data).toMatchObject({ status: "unchanged", stitching: { placed: 0, left_out: { count: data.stitching.places } } });
  });

  test("along the edge: evenly, at the least distance the rules allow, or at the one given", async () => {
    const { data } = await stitch({ net: "GND", pattern: "edge", pitch_mm: 4 });
    const placed = await vias();
    const { designRules } = (await fixture.board()).board;
    const inset = designRules.clearance.copperToBoardEdgeMm + placed[0]!.diameterMm / 2;
    const toEdge = placed.map(({ centerMm: { x, y } }) => Math.min(25 - Math.abs(x), 15 - Math.abs(y)));
    expect(Math.min(...toEdge)).toBeCloseTo(inset, 2);
    expect(Math.max(...toEdge)).toBeCloseTo(inset, 2);
    expect(data.stitching).toMatchObject({ places: 38, placed: 38, left_out: { count: 0 } });
    expect(await errors()).toEqual([]);

    const inner = await stitch({ net: "GND", pattern: "edge", pitch_mm: 4, inset_mm: 3, area: { x1_mm: -25, y1_mm: -15, x2_mm: 25, y2_mm: -10 }, dry_run: true });
    expect(inner.data.stitching).toMatchObject({ inset_mm: 3 });
    expect(inner.data.stitching.placed).toBeGreaterThan(8);
  });

  test("around a signal via: turns the circle so that the most vias fit", async () => {
    await copper({ tracks: [{ net: "VIN", layer: "F.Cu", points: [[10, 8], [22, 8]] }, { net: "VIN", layer: "B.Cu", points: [[10, 8], [0, 8]] }], vias: [{ net: "VIN", x_mm: 10, y_mm: 8 }] });
    const { data } = await stitch({ net: "GND", pattern: "around", center: [10, 8], radius_mm: 1.5, count: 4 });
    expect(data.stitching).toMatchObject({ places: 4, placed: 4 });
    for (const { centerMm: { x, y }, netId } of await vias()) if (netId !== (await vias())[0]!.netId) expect(Math.hypot(x - 10, y - 8)).toBeCloseTo(1.5, 4);
    expect(await errors()).toEqual([]);
  });

  test("around, by pitch: as many vias as keep that distance from centre to centre", async () => {
    // On a circle of 2 mm, sides of 2 mm make a hexagon; from 4 mm on only one via is left.
    for (const [pitch_mm, places] of [[2, 6], [2.1, 5], [3.9, 2], [4.1, 1]]) {
      const { data } = await stitch({ net: "GND", pattern: "around", center: [10, 8], radius_mm: 2, pitch_mm, dry_run: true });
      expect(data.stitching.places).toBe(places);
    }
  });

  test("an area larger than the board counts as the board", async () => {
    const [whole, larger] = [await stitch({ net: "GND", pitch_mm: 5, dry_run: true }), await stitch({ net: "GND", pitch_mm: 5, area: { x1_mm: -900, y1_mm: -900, x2_mm: 900, y2_mm: 900 }, dry_run: true })];
    expect(larger.data.stitching).toEqual(whole.data.stitching);
  });

  test("puts a via in a piece of a zone that the grid missed, also one the board would drop", async () => {
    // A closed VIN ring on the top side cuts a small piece of the plane off, between the points of the grid.
    await copper({ tracks: [{ net: "VIN", layer: "F.Cu", points: [[1, 6], [4, 6], [4, 9], [1, 9], [1, 6]] }] });
    const { data } = await stitch({ net: "GND", pitch_mm: 10, area: { x1_mm: -10, y1_mm: -10, x2_mm: 10, y2_mm: 10 } });
    expect(data.stitching).toMatchObject({ placed_for_missed_pieces: 1, separate_pieces: { after: 1 } });
    expect((await vias()).filter(({ centerMm: { x, y } }) => x > 1 && x < 4 && y > 6 && y < 9)).toHaveLength(1);
    expect(await errors()).toEqual([]);
  });

  test("joins zones that no pad reaches yet, and says that a pad has to follow", async () => {
    await fixture.client.call("designer_undo", { editor: "pcb" });
    const area = { x1_mm: -24, y1_mm: -14, x2_mm: -14, y2_mm: -8 };
    await fixture.client.call("pcb_edit_areas", { zones: [{ net: "GND", layers: ["F.Cu", "B.Cu"], area, island_removal: "never" }] });
    const { data } = await stitch({ net: "GND", pitch_mm: 3 });
    expect(data).toMatchObject({ status: "applied", stitching: { separate_pieces: { before: 2, after: 1 } } });
    expect(data.stitching.placed).toBeGreaterThan(3);
    expect(JSON.stringify(data.warnings)).toContain("reach no pad of the net");
    expect(JSON.stringify(data.warnings)).toContain("Connect a pad of GND to the zones next");
  });

  test("refuses with the reason and the way out", async () => {
    for (const [args, reason] of [
      [{ net: "VIN", pitch_mm: 5 }, "VIN has no zone. Stitching joins the zones of two or more layers: add one with pcb_edit_areas."],
      [{ net: "GND" }, "Give pitch_mm"], [{ net: "GND", pitch_mm: 0.2 }, "need"], [{ net: "GND", pitch_mm: 5, count: 3 }, 'count belongs to pattern "around"'],
      [{ net: "GND", pitch_mm: 1 }, "one call places 500 at most"], [{ net: "GND", pattern: "around", center: [0, 0], radius_mm: 2 }, "either count or pitch_mm"],
      [{ net: "GND", pitch_mm: 5, via_diameter_mm: 0.3 }, "GND: 0.3 mm requested"],
      [{ net: "GND", pattern: "around", center: [0, 0], radius_mm: 1500, pitch_mm: 1 }, "That would be 9424 vias"],
      [{ net: "GND", pattern: "edge", pitch_mm: 5, inset_mm: 40 }, "There is no place for a via: the board has nothing 40 mm inside the board edge."],
      [{ net: "GND", pattern: "edge", pitch_mm: 5, area: { x1_mm: -5, y1_mm: -5, x2_mm: 5, y2_mm: 5 } }, "the area has nothing 0.901 mm inside the board edge"],
      [{ net: "GND", pitch_mm: 5, area: { x1_mm: 90, y1_mm: 90, x2_mm: 99, y2_mm: 99 } }, "the area has nothing far enough inside the board edge"],
      [{ net: "GND", pattern: "around", center: [0, 0], radius_mm: 9, count: 4, area: { x1_mm: -1, y1_mm: -1, x2_mm: 1, y2_mm: 1 } }, "the circle lies outside the area"],
    ] as const) {
      const refused = await stitch(args);
      expect(refused.isError).toBe(true);
      expect(String(refused.data.errorMessage)).toContain(reason);
    }
    const full = await stitch({ net: "GND", pattern: "around", center: "C1.1", radius_mm: 0.5, count: 1 });
    expect(full.data).toMatchObject({ errorCode: "no_room" });
    expect(full.data.errorMessage).toContain("too close to a pad");
    expect(await vias()).toEqual([]);
  });

  test("the schema stays small", () => {
    const { definition } = stitchTool({} as never);
    expect(JSON.stringify(definition.inputSchema).length).toBeLessThan(5_000);
  });
});
