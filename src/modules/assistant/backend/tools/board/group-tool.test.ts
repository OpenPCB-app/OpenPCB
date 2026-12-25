import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { buildSilkArtwork } from "../../../../../shared/rendering/pcb/artwork/silk-artwork";
import { groupTool } from "./group-tool";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";

setDefaultTimeout(60_000);

let fixture: BoardFixture;
beforeEach(async () => { fixture = await capacitorBoard(); });
afterEach(() => fixture.client.close());

const byId = <T extends { id: string }>(items: readonly T[]) => [...items].sort((a, b) => a.id < b.id ? -1 : 1);

/** C1.1 joined to C2.1 by a track, C1.2 to a ground via, and C2.1 to C3.1 by a track that leads out of the group. */
async function route() {
  const drawn = await fixture.client.call("pcb_edit_copper", {
    tracks: [{ points: ["C1.1", [-15.5, 3], [-5.5, 3], "C2.1"] }, { points: ["C1.2", [-14.5, -3]] }, { points: ["C2.1", [-5.5, -5], [4.5, -5], "C3.1"] }],
    vias: [{ net: "GND", x_mm: -14.5, y_mm: -3 }],
  });
  expect(drawn.data.status).toBe("applied");
}

describe("pcb_move_group", () => {
  test("shifts parts with the copper that joins only them, in one undo step", async () => {
    await route();
    const { client, board } = fixture;
    const before = await board();
    const inside = before.traces.find((trace) => trace.pointsNm.some((point) => point.y === 3e6))!;
    const leading = before.traces.find((trace) => trace.pointsNm.some((point) => point.y === -5e6))!;

    const { data } = await client.call("pcb_move_group", { refs: ["C1", "C2"], dx_mm: 0, dy_mm: 6 });
    expect(data).toMatchObject({ status: "applied", moved: { components: 2, tracks: 2, vias: 1 } });
    expect(data.summary).toContain("1 track(s) stay behind");
    expect(data.tracks_left_behind).toMatchObject({ count: 1, ids: [leading.id], nets: ["VIN"] });
    expect(String((data.tracks_left_behind as { next_step: string }).next_step)).toContain('{"nets":["VIN"],"may_remove":["VIN"]}');

    const after = await board();
    expect(after.placements.find((item) => item.reference === "C1")!.positionMm).toEqual({ x: -15, y: 6 });
    expect(after.traces.find((trace) => trace.id === inside.id)!.pointsNm).toEqual(inside.pointsNm.map(({ x, y }) => ({ x, y: y + 6e6 })));
    expect(after.traces.find((trace) => trace.id === leading.id)!.pointsNm).toEqual(leading.pointsNm);
    expect(after.vias[0]).toMatchObject({ ...before.vias[0]!, centerMm: { x: -14.5, y: 3 } });

    await client.call("designer_undo", { editor: "pcb" });
    const undone = await board();
    expect(byId(undone.traces)).toEqual(byId(before.traces));
    expect(undone.vias).toEqual(before.vias);
    expect(byId(undone.placements).map((item) => item.positionMm)).toEqual(byId(before.placements).map((item) => item.positionMm));
  });

  test("turns everything about a point, and the board stays as it was wired", async () => {
    await route();
    const { client, board } = fixture;
    const before = await board();
    const { data } = await client.call("pcb_move_group", { everything: true, turn_deg: 180, about: [0, 0] });
    expect(data).toMatchObject({ status: "applied", moved: { components: 4, tracks: 3, vias: 1 }, about_mm: [0, 0], connections: { open: before.ratsnest.length }, drc: { new_count: 0 } });
    const after = await board();
    expect(byId(after.placements).map((item) => [item.reference, item.positionMm.x, item.rotationDeg])).toEqual(byId(before.placements).map((item) => [item.reference, -item.positionMm.x, 180]));
    expect(data.tracks_left_behind).toBeUndefined();
  });

  test("mirrors positions and says that a part itself is not mirrored", async () => {
    await route();
    const { client, board } = fixture;
    const { data } = await client.call("pcb_move_group", { refs: ["C?"], mirror: "left_right", about: [2, 0], other_tracks: "remove" });
    expect(data).toMatchObject({ status: "applied", moved: { components: 4 }, removed_counts: { tracks: 3, vias: 1 } });
    expect(JSON.stringify(data.notes)).toContain("not mirrored");
    const c1 = (await board()).placements.find((item) => item.reference === "C1")!;
    expect([c1.positionMm.x, c1.rotationDeg]).toEqual([19, 180]);
  });

  test("refuses a move that breaks a rule, names it, and stores nothing", async () => {
    await route();
    const { client, board } = fixture;
    const before = await board();
    const { data } = await client.call("pcb_move_group", { refs: ["C1", "C2"], dx_mm: 19.8 });
    expect(data).toMatchObject({ status: "refused", errorCode: "breaks_design_rules" });
    expect(String(data.errorMessage)).toMatch(/Nothing was changed\. This would add \d+ design rule error\(s\)\. First: .*C[1-4]/);
    expect((await board()).revision).toBe(before.revision);
    const off = await client.call("pcb_move_group", { everything: true, dx_mm: 5_000_000 });
    expect(String(off.data.errorMessage)).toContain("away from the board");
  });

  test("refuses a move that joins two nets, whatever else is still open", async () => {
    await route();
    const { client, board } = fixture;
    const before = await board();
    // C4.1 (VIN) comes to stand on the ground via at -14.5, -3.
    const { data } = await client.call("pcb_move_group", { refs: ["C4"], dx_mm: -28.8, dy_mm: -3 });
    expect(data).toMatchObject({ status: "refused", errorCode: "breaks_design_rules" });
    expect((data.blocked_by as Array<{ rule: string }>).map((item) => item.rule)).toContain("NET_SHORT_CIRCUIT");
    expect((await board()).revision).toBe(before.revision);
  });

  test("an error the user waived does not stop the group, and the answer says that the waiver ended", async () => {
    const { client, board } = fixture;
    await client.call("pcb_set_rules", { severities: { COURTYARD_OVERLAP: "error" } });
    await client.call("pcb_place", { moves: [{ ref: "C2", x_mm: -13, y_mm: 0 }] });
    const { data: { violations } } = await client.call("designer_run_drc", { rules: ["COURTYARD_OVERLAP"] });
    const waived = (violations as Array<{ id: string }>).map((item) => item.id);
    expect(waived).toHaveLength(1);
    await fixture.dispatch({ type: "pcb_set_view_state", patch: { drcWaivedViolationIds: waived } });
    const { data } = await client.call("pcb_move_group", { refs: ["C1", "C2"], dy_mm: 5 });
    expect(data).toMatchObject({ status: "applied", moved: { components: 2 } });
    expect(String((data.drc as { waivers_ended: string }).waivers_ended)).toStartWith("1 of the new findings the user had waived");
    expect(data.summary).toContain("C1 overlaps C2; C2 overlaps C1.");
    expect((await board()).placements.find((item) => item.reference === "C2")!.positionMm).toEqual({ x: -13, y: 5 });
  });

  test("the room of a screw head goes with its hole and stays with it", async () => {
    const { client, board } = fixture;
    const added = await client.call("pcb_edit_features", { holes: [{ x_mm: -15, y_mm: -8, drill_mm: 3.2, head_mm: 6 }, { x_mm: 15, y_mm: 8, drill_mm: 3.2, head_mm: 6 }], texts: [{ text: "IN", x_mm: 0, y_mm: 8 }] });
    expect(added.data.status).toBe("applied");
    const centres = async () => {
      const { freeHoles, keepouts } = await board();
      const middle = (points: ReadonlyArray<{ x: number; y: number }>) => [0, 1].map((axis) => {
        const values = points.map((point) => axis ? point.y : point.x);
        return Math.round((Math.min(...values) + Math.max(...values)) * 500) / 1000;
      });
      return { holes: freeHoles.map(({ centerMm }) => [centerMm.x, centerMm.y]).sort(), rooms: keepouts.map(({ pointsMm }) => middle(pointsMm)).sort() };
    };

    const stayed = await client.call("pcb_move_group", { everything: true, dx_mm: 1, also: ["keepouts"] });
    expect(stayed.data.moved).toEqual({ components: 4 });
    expect(stayed.data.summary).toContain("Not named in also, so they stay: 2 holes, 1 text.");
    expect(await centres()).toEqual({ holes: [[-15, -8], [15, 8]], rooms: [[-15, -8], [15, 8]] });

    const gone = await client.call("pcb_move_group", { everything: true, turn_deg: 180, about: [1, 0], also: ["holes"] });
    expect(gone.data.moved).toEqual({ components: 4, holes: 2 });
    expect(await centres()).toEqual({ holes: [[-13, -8], [17, 8]], rooms: [[-13, -8], [17, 8]] });
  });

  test("a slot is refused where it would have to turn", async () => {
    const { client, board } = fixture;
    await client.call("pcb_edit_features", { holes: [{ x_mm: 0, y_mm: 8, drill_mm: 1 }] });
    // Slots come from imported boards; no command makes one.
    client.domain.ctx.db.rawSql("UPDATE designer_pcb_entities SET payload_json = json_set(payload_json, '$.drillSlot', json(?)) WHERE id = ?", [JSON.stringify({ lengthMm: 3, widthMm: 1, angleDeg: 30 }), (await board()).freeHoles[0]!.id]);
    for (const args of [{ turn_deg: 90 }, { mirror: "left_right" }]) {
      const { data } = await client.call("pcb_move_group", { everything: true, about: [0, 0], also: ["holes"], ...args });
      expect(String(data.errorMessage)).toContain("has a slot, and OpenPCB cannot turn one");
    }
    expect((await client.call("pcb_move_group", { everything: true, about: [0, 0], also: ["holes"], turn_deg: 180 })).data.status).toBe("applied");
    expect((await board()).freeHoles[0]).toMatchObject({ centerMm: { x: 0, y: -8 }, drillSlot: { angleDeg: 30 } });
  });

  test("only a track that lost its pad is called left behind", async () => {
    await route();
    const { data } = await fixture.client.call("pcb_move_group", { refs: ["C1", "C2"], dx_mm: 0.1 });
    // The track from C2.1 to C3.1 still ends on the pad.
    expect(data).toMatchObject({ status: "applied", moved: { components: 2, tracks: 2, vias: 1 }, drc: { new_count: 0 } });
    expect(data.tracks_left_behind).toBeUndefined();
    expect(data.summary).not.toContain("stay behind");
  });

  test("printed texts keep their place on the board and read upright", async () => {
    const { client, board } = fixture;
    const texts = [0, 45, 90, 135].flatMap((rotation_deg, row) => (["left", "center", "right"] as const).map((align, column) => ({ text: "AB1", x_mm: -12 + column * 12, y_mm: -10 + row * 5 + (row > 1 ? 4 : 0), rotation_deg, align })));
    expect((await client.call("pcb_edit_features", { texts })).data.status).toBe("applied");
    const inkBoxes = async () => {
      const { overlayTexts } = await board();
      const boxes = new Map<string, number[]>();
      for (const { source, pointsMm } of buildSilkArtwork({ placements: [], overlayShapes: [], overlayTexts }).strokes) {
        const id = source.kind === "overlayText" ? source.textId : "";
        const [x0, y0, x1, y1] = boxes.get(id) ?? [Infinity, Infinity, -Infinity, -Infinity];
        const [xs, ys] = [pointsMm.map((point) => point.x), pointsMm.map((point) => point.y)];
        boxes.set(id, [Math.min(x0!, ...xs), Math.min(y0!, ...ys), Math.max(x1!, ...xs), Math.max(y1!, ...ys)]);
      }
      return { boxes, angles: overlayTexts.map((item) => item.rotationDeg) };
    };
    const before = await inkBoxes();
    const { data } = await client.call("pcb_move_group", { everything: true, turn_deg: 180, about: [0, 0], also: ["texts"] });
    expect(data.moved).toMatchObject({ texts: 12 });
    const after = await inkBoxes();
    expect([...new Set(after.angles)].sort((a, b) => a - b)).toEqual([0, 45, 90, 315]);
    // Turned by 180 degrees twice, once with the board and once to stand upright: the ink covers the same place, less the gap after the last letter.
    for (const [id, [x0, y0, x1, y1]] of before.boxes) for (const [index, value] of [-x1!, -y1!, -x0!, -y0!].entries()) expect(Math.abs(after.boxes.get(id)![index]! - value)).toBeLessThan(0.5);
  });

  test("takes along what lies in the area when asked, and refuses a locked item", async () => {
    const { client, board } = fixture;
    const added = await client.call("pcb_edit_features", { holes: [{ x_mm: -15, y_mm: -8, drill_mm: 3 }], texts: [{ text: "IN", x_mm: -15, y_mm: 8, height_mm: 1.5 }] });
    expect(added.data.status).toBe("applied");
    const area = { x1_mm: -20, y1_mm: -12, x2_mm: -10, y2_mm: 12 };
    const alone = await client.call("pcb_move_group", { area, dx_mm: 1, dry_run: true });
    expect(alone.data.moved).toEqual({ components: 1 });
    const { data } = await client.call("pcb_move_group", { area, also: ["holes", "texts"], turn_deg: 180, about: [-15, 0] });
    expect(data.moved).toEqual({ components: 1, holes: 1, texts: 1 });
    const after = await board();
    expect(after.freeHoles[0]!.centerMm).toEqual({ x: -15, y: 8 });
    // The text stands upright again on the other side.
    expect(after.overlayTexts[0]).toMatchObject({ positionMm: { x: -15, y: -8 }, rotationDeg: 0 });

    await client.call("pcb_edit_features", { change: [{ id: after.freeHoles[0]!.id, locked: true }] });
    const refused = await client.call("pcb_move_group", { area, also: ["holes"], dx_mm: 1 });
    expect(String(refused.data.errorMessage)).toContain("is locked");
  });

  test("the schema stays small", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only the definition is read
    expect(JSON.stringify(groupTool({} as any).definition.inputSchema).length).toBeLessThan(5000);
  });
});
