import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";

setDefaultTimeout(60_000);

let fixture: BoardFixture;
beforeEach(async () => { fixture = await capacitorBoard(); });
afterEach(() => fixture.client.close());

const edit = (args: Record<string, unknown>) => fixture.client.call("pcb_edit_copper", args);
const TWO_VIAS = [{ net: "VIN", x_mm: -10, y_mm: 8 }, { net: "VIN", x_mm: 10, y_mm: 8 }];

describe("pcb_edit_copper changes", () => {
  test("unsupported depths refuse the whole batch before dry run or commit", async () => {
    await fixture.client.call("pcb_set_board", { layer_count: 4, fabricator: "jlcpcb_4l" });
    const start = await fixture.board();
    for (const type of ["blind", "buried", "micro"]) {
      for (const dry_run of [true, false]) {
        const reply = await edit({ dry_run, skip_drc: true, vias: [TWO_VIAS[0], { ...TWO_VIAS[1], type, to_layer: "In1.Cu" }] });
        expect(reply.data.errorMessage).toContain(`does not offer ${type} vias`);
      }
    }
    expect((await edit({ vias: [{ ...TWO_VIAS[0], to_layer: "In1.Cu" }] })).isError).toBe(true);
    expect(await fixture.board()).toEqual(start);
  });

  test("a new layer, width and path of one track are judged together, not one after the other", async () => {
    const { board } = fixture;
    // The VIN track runs above a GND track on the bottom. Only its new path is free there.
    const drawn = await edit({ tracks: [{ net: "VIN", layer: "F.Cu", width_mm: 0.3, points: [[-10, 8], [10, 8]] }, { net: "GND", layer: "B.Cu", width_mm: 0.3, points: [[-8, 8], [8, 8]] }] });
    expect(drawn.data.status).toBe("applied");
    const before = await board();
    const vin = before.traces.find((trace) => trace.layer === "F.Cu")!;

    const half = await edit({ change_tracks: [{ id: vin.id, layer: "B.Cu" }] });
    expect(half.isError).toBe(true);
    expect((await board()).revision).toBe(before.revision);

    const { data } = await edit({ change_tracks: [{ id: vin.id, layer: "B.Cu", width_mm: 0.5, points: [[-10, 11], [10, 11]] }] });
    expect(data.status).toBe("applied");
    expect((await board()).traces.find((trace) => trace.id === vin.id)).toMatchObject({ layer: "B.Cu", widthMm: 0.5, pointsNm: [{ x: -10e6, y: 11e6 }, { x: 10e6, y: 11e6 }] });
    await fixture.client.call("designer_undo", { editor: "pcb" });
    expect((await board()).traces.find((trace) => trace.id === vin.id)).toEqual(vin);
  });

  test("what several changes break together is refused, and nothing of it is stored", async () => {
    const { board } = fixture;
    await edit({ tracks: [{ net: "VIN", layer: "F.Cu", width_mm: 0.3, points: [[-10, 8], [10, 8]] }, { net: "GND", layer: "F.Cu", width_mm: 0.3, points: [[-10, 9], [10, 9]] }] });
    const before = await board();
    // 1 mm apart: one alone may grow to 1 mm and keeps 0.35 mm, both together touch.
    expect((await edit({ dry_run: true, change_tracks: [{ id: before.traces[0]!.id, width_mm: 1 }] })).data.status).toBe("dry_run");
    const { data, isError } = await edit({ change_tracks: before.traces.map(({ id }) => ({ id, width_mm: 1 })) });
    expect(isError).toBe(true);
    expect(String(data.errorMessage)).toStartWith("Nothing was changed.");
    expect(await board()).toEqual(before);
  });

  test("two vias in one place are refused, whether both are new or one is moved there", async () => {
    const { board } = fixture;
    expect(String((await edit({ vias: [TWO_VIAS[0], TWO_VIAS[0]] })).data.errorMessage)).toContain("Two vias would stand at [-10, 8]");
    await edit({ vias: TWO_VIAS });
    const { vias } = await board();
    const onOld = await edit({ vias: [TWO_VIAS[0]] });
    expect(String(onOld.data.errorMessage)).toContain(`the one there now is ${vias.find((via) => via.centerMm.x === -10)!.id}`);
    const moved = await edit({ change_vias: [{ id: vias.find((via) => via.centerMm.x === 10)!.id, x_mm: -10, y_mm: 8 }] });
    expect(String(moved.data.errorMessage)).toContain("Two vias would stand at [-10, 8]");
    // The place is free again once the one there goes.
    const swapped = await edit({ remove: { ids: [vias[0]!.id] }, vias: [{ net: "VIN", x_mm: vias[0]!.centerMm.x, y_mm: vias[0]!.centerMm.y }] });
    expect(swapped.data.status).toBe("applied");
    expect((await board()).vias).toHaveLength(2);
  });

  test("an id that is named twice is refused by name", async () => {
    await edit({ vias: TWO_VIAS });
    const { vias: [via], revision } = await fixture.board();
    for (const args of [{ remove: { ids: [via!.id] }, change_vias: [{ id: via!.id, x_mm: 0, y_mm: 8 }] }, { change_vias: [{ id: via!.id, x_mm: 0, y_mm: 8 }, { id: via!.id, diameter_mm: 1 }] }]) {
      expect(String((await edit(args)).data.errorMessage)).toStartWith(`${via!.id} is named twice in this call.`);
    }
    expect((await fixture.board()).revision).toBe(revision);
  });

  test("a via that is too small is refused with its size, its place and the limit", async () => {
    const { data } = await edit({ vias: [{ net: "VIN", x_mm: 3, y_mm: 8, diameter_mm: 0.5, drill_mm: 0.4 }] });
    expect(String(data.errorMessage)).toMatch(/via diameter is below board minimum: 0\.5 mm at \[3, 8\], needs 0\.\d+ mm/);
  });
});
