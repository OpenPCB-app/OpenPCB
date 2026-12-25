import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { DESIGNER_EDITOR_SESSIONS } from "../../../../../sdks/designer";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";
import { featuresTool } from "./features-tool";

setDefaultTimeout(60_000);

let fixture: BoardFixture;
beforeEach(async () => { fixture = await capacitorBoard(); });
afterEach(() => fixture.client.close());

const edit = (args: Record<string, unknown>) => fixture.client.call("pcb_edit_features", args);
const undo = () => fixture.client.domain.designer.undo(fixture.designId, DESIGNER_EDITOR_SESSIONS.pcb);

describe("pcb_edit_features", () => {
  test("holes, pads, texts and drawings in one step, with measured facts", async () => {
    const start = await fixture.board();
    const all = { corner_holes: { inset_mm: 4, drill_mm: 3.2 }, holes: [{ x_mm: 0, y_mm: -10, drill_mm: 2 }],
      pads: [{ x_mm: 0, y_mm: 8, type: "conn", shape: "circle", width_mm: 1.5, net: "GND" }, { x_mm: 10, y_mm: 8, type: "std", shape: "rect", width_mm: 3, height_mm: 4, drill_mm: 1.2, net: "VIN" }],
      texts: [{ text: "REV A", x_mm: 0, y_mm: 12 }, { text: "BOT", x_mm: 5, y_mm: -8, layer: "bottom", height_mm: 2 }],
      drawings: [{ kind: "circle", points: [[-15, 8]], radius_mm: 2 }, { kind: "rect", points: [[5, 5], [8, 6]], layer: "F.Fab", fill: true, stroke_mm: 0.05 }] };
    const tried = await edit({ ...all, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", holes: { length: 5 } });
    expect(tried.data.holes[0].id).toBeUndefined();
    expect(await fixture.board()).toEqual(start);

    const { data } = await edit(all);
    expect(data).toMatchObject({ status: "applied", design_revision: start.revision + 1, warnings: [], silkscreen_limits: { min_text_height_mm: 1, min_line_width_mm: 0.15, from: "JLCPCB 2-layer" },
      // Each new pad is one more open connection of its net.
      connections: { open: 8, open_before: 6 } });
    // Board edges at x = ±25 and y = ±15: 4 mm in, less the 1.6 mm radius.
    const corners = data.holes.filter((hole: { drill_mm: number }) => hole.drill_mm === 3.2);
    expect(corners.map((hole: { at_mm: number[] }) => hole.at_mm.join()).toSorted()).toEqual(["-21,-11", "-21,11", "21,-11", "21,11"]);
    expect(corners.every((hole: { to_board_edge_mm: number }) => hole.to_board_edge_mm === 2.4)).toBe(true);
    expect(data.holes.find((hole: { drill_mm: number }) => hole.drill_mm === 2)).toMatchObject({ at_mm: [0, -10], to_board_edge_mm: 4 });
    expect(data.pads.find((pad: { type: string }) => pad.type === "std")).toMatchObject({ net: "VIN", size_mm: [3, 4], drill_mm: 1.2, layer: "all" });
    // Five characters of 6/6 mm, centred: from -2.5 to the right edge of the A at 2.1667, plus half of the 0.15 mm line.
    expect(data.texts.find((text: { text: string }) => text.text === "REV A")).toMatchObject({ layer: "F.SilkS", height_mm: 1, line_width_mm: 0.15, covers_mm: [-2.575, 11.425, 2.2417, 12.575] });
    expect(data.texts.find((text: { text: string }) => text.text === "BOT")).toMatchObject({ layer: "B.SilkS", mirrored: true, line_width_mm: 0.3 });
    expect(data.drawings.find((item: { kind: string }) => item.kind === "circle")).toMatchObject({ points_mm: [[-15, 8], [-13, 8]], stroke_mm: 0.15 });
    expect(data.drawings.find((item: { kind: string }) => item.kind === "rect")).toMatchObject({ layer: "F.Fab", fill: "solid", printed: false });

    await undo();
    const back = await fixture.board();
    expect([back.freeHoles, back.freePads, back.overlayTexts, back.overlayShapes]).toEqual([[], [], [], []]);
  });

  test("change by id, lock, and undo", async () => {
    await edit({ skip_drc: true, holes: [{ x_mm: 0, y_mm: -10, drill_mm: 2 }], pads: [{ x_mm: 0, y_mm: 8, type: "std", shape: "circle", width_mm: 3, drill_mm: 1.2 }],
      texts: [{ text: "REV A", x_mm: 0, y_mm: 12 }], drawings: [{ kind: "circle", points: [[-15, 8]], radius_mm: 2 }] });
    const before = await fixture.board();
    const [hole, pad, text, circle] = [before.freeHoles[0]!, before.freePads[0]!, before.overlayTexts[0]!, before.overlayShapes[0]!];
    const { data } = await edit({ skip_drc: true, change: [{ id: hole.id, x_mm: 3, locked: true }, { id: `pad:${pad.id}`, type: "smd", width_mm: 2, net: "VIN" }, { id: text.id, layer: "B.SilkS", text: "REV B" }, { id: circle.id, radius_mm: 1 }] });
    expect(data).toMatchObject({ status: "applied", holes: [{ at_mm: [3, -10], drill_mm: 2, locked: true }], pads: [{ type: "smd", net: "VIN", size_mm: [2, 2] }],
      texts: [{ text: "REV B", layer: "B.SilkS", mirrored: true }], drawings: [{ points_mm: [[-15, 8], [-14, 8]] }] });
    expect(data.pads[0].drill_mm).toBeUndefined();
    expect((await edit({ change: [{ id: hole.id, drill_mm: 3 }] })).data.errorMessage).toContain("is locked. Add locked: false");
    expect((await edit({ change: [{ id: hole.id, locked: true }] })).data.status).toBe("unchanged");
    expect((await edit({ delete: [hole.id] })).data.errorMessage).toContain("is locked. Unlock it first");
    await undo();
    const back = await fixture.board();
    expect([back.freeHoles, back.freePads, back.overlayTexts, back.overlayShapes]).toEqual([before.freeHoles, before.freePads, before.overlayTexts, before.overlayShapes]);
  });

  test("a short circuit, a hole over the edge and text the factory cannot print are said first", async () => {
    // C1.1 (VIN) sits at x = -15.775, C1.2 (GND) at -14.225: a 4 mm wide pad between them joins both.
    const short = await edit({ dry_run: true, skip_drc: true, pads: [{ x_mm: -15, y_mm: 0, type: "smd", shape: "rect", width_mm: 4, height_mm: 1, net: "GND" }] });
    expect(short.data.summary).toContain("Short circuit: the pad at [-15, 0] joins GND and VIN.");
    const alone = await edit({ dry_run: true, skip_drc: true, pads: [{ x_mm: -14.225, y_mm: 0, type: "smd", shape: "circle", width_mm: 1, net: "GND" }] });
    expect(alone.data.warnings).toEqual([]);
    const { data } = await edit({ dry_run: true, skip_drc: true, holes: [{ x_mm: 24, y_mm: 0, drill_mm: 3 }], texts: [{ text: "tiny", x_mm: 0, y_mm: 10, height_mm: 0.6 }] });
    expect(data.warnings).toEqual(["The 3 mm hole at [24, 0] is not inside the board: it reaches 0.5 mm past the edge.",
      "Text \"tiny\": its height 0.6 mm is below the 1 mm and its line width 0.1 mm is below the 0.15 mm that JLCPCB 2-layer can print."]);
  });

  test("a screw head gets its room, and what stands there is named", async () => {
    // C1 stands at x = -15; the head reaches from -14 to -8.
    const { data } = await edit({ holes: [{ x_mm: -11, y_mm: 0, drill_mm: 3.2, head_mm: 6 }], texts: [{ text: "IIII", x_mm: -11, y_mm: 2.4, height_mm: 1 }] });
    expect(data).toMatchObject({ status: "applied", holes: [{ drill_mm: 3.2, head_mm: 6, parts_under_the_head: ["C1"] }] });
    expect(data.warnings).toContain("C1 stands in the room of the screw head at [-11, 0]. Move it or the hole.");
    expect(data.warnings).toContain('The text "IIII" is printed under the screw head at [-11, 0].');
    expect(data.drc.new_findings.map((item: { rule: string }) => item.rule)).toContain("KEEPOUT_VIOLATION");
    const { keepouts, freeHoles } = await fixture.board();
    expect(keepouts).toMatchObject([{ layers: ["F.Cu", "B.Cu"], restrictions: { tracks: true, vias: true, pads: true, copperPour: true, footprints: true } }]);
    expect(Math.min(...keepouts[0]!.pointsMm.map((point) => Math.hypot(point.x + 11, point.y)))).toBeGreaterThanOrEqual(3);

    const twice = await edit({ dry_run: true, holes: [{ x_mm: -11, y_mm: 0, drill_mm: 3.2 }] });
    expect(twice.data.errorMessage).toContain(`At [-11, 0] there is a hole already: hole ${freeHoles[0]!.id}, 3.2 mm.`);
    expect((await edit({ dry_run: true, holes: [{ x_mm: -9, y_mm: 0, drill_mm: 3.2 }] })).data.errorMessage).toContain("their centres are 2 mm apart, and the two drills need 3.2 mm");
    expect((await edit({ dry_run: true, holes: [{ x_mm: 0, y_mm: 5, drill_mm: 3.2, head_mm: 3 }] })).data.errorMessage).toContain("falls through a hole");

    // The room belongs to the hole: it moves with it, and goes with it.
    const moved = await edit({ change: [{ id: freeHoles[0]!.id, x_mm: 0, y_mm: 8 }] });
    expect(moved.data).toMatchObject({ status: "applied", holes: [{ at_mm: [0, 8], head_mm: 6 }] });
    const after = await fixture.board();
    expect(after.keepouts).toHaveLength(1);
    expect(Math.max(...after.keepouts[0]!.pointsMm.map((point) => Math.hypot(point.x, point.y - 8)))).toBeCloseTo(3, 1);
    const removed = await edit({ delete: [freeHoles[0]!.id] });
    await fixture.approve(String(removed.data.proposalId));
    expect(await fixture.board()).toMatchObject({ freeHoles: [], keepouts: [] });
  });

  test("a new hole moves the printed name in its way, and warns about a text over it", async () => {
    await fixture.client.call("pcb_place", { names: "keep", moves: [{ ref: "C1", name: { x_mm: -15, y_mm: 8 } }] });
    const { data } = await edit({ holes: [{ x_mm: -15, y_mm: 8, drill_mm: 2 }, { x_mm: 5, y_mm: 8, drill_mm: 2 }], texts: [{ text: "TEST", x_mm: 5, y_mm: 8 }] });
    expect(data.names_moved).toEqual(["C1"]);
    expect(data.warnings).toEqual(['The text "TEST" is printed over a drilled hole at [5, 8], so part of it will be missing.']);
  });

  test("drawings over the edge or a notch are said; a slot is measured along its length", async () => {
    const { client } = fixture;
    const over = await edit({ dry_run: true, skip_drc: true, drawings: [{ kind: "line", points: [[20, 0], [30, 0]] }, { kind: "circle", points: [[22, 0]], radius_mm: 2.5 }, { kind: "line", points: [[30, 0], [40, 0]], layer: "F.Fab" }] });
    expect(over.data.warnings).toEqual(["The line at [20, 0] runs over the board edge."]);
    const long = await edit({ dry_run: true, skip_drc: true, texts: [{ text: "x".repeat(500), x_mm: 0, y_mm: 0 }] });
    expect(long.data.warnings).toEqual([`Text "${"x".repeat(30)}…" runs over the board edge.`]);
    const start = await fixture.board();
    await fixture.dispatch({ type: "pcb_set_board_outline", outline: start.board.outline, cutouts: [{ id: "notch", shape: { kind: "circle", centerMm: { x: 0, y: 10 }, widthMm: 2, heightMm: 2 } }] });
    const across = await edit({ dry_run: true, skip_drc: true, drawings: [{ kind: "line", points: [[-5, 10], [5, 10]] }], holes: [{ x_mm: 0, y_mm: 7, drill_mm: 2 }] });
    expect(across.data.warnings).toEqual(["The line at [-5, 10] runs over the board edge."]);
    // The round cutout begins at y = 9: 2 mm from the hole centre, less its radius.
    expect(across.data.holes[0].to_board_edge_mm).toBeCloseTo(1, 2);

    // An imported slot, 6 x 2 mm and upright: its end is at y = -13, the board edge at -15.
    const { data } = await edit({ skip_drc: true, holes: [{ x_mm: 0, y_mm: -10, drill_mm: 2 }] });
    client.domain.ctx.db.rawSql("UPDATE designer_pcb_entities SET payload_json = json_set(payload_json, '$.drillSlot', json(?)) WHERE id = ?", [JSON.stringify({ lengthMm: 6, widthMm: 2, angleDeg: 90 }), data.created.holes[0]]);
    const slot = await edit({ dry_run: true, skip_drc: true, change: [{ id: data.created.holes[0], locked: true }] });
    expect(slot.data.holes[0]).toMatchObject({ slot: { lengthMm: 6 }, to_board_edge_mm: 2 });
  });

  test("a pad without a hole stays on an outer layer of a 4-layer board", async () => {
    fixture.client.domain.ctx.db.rawSql("UPDATE designer_pcb_entities SET payload_json = json_set(payload_json, '$.layerCount', 4) WHERE kind = 'board_settings'");
    const pad = { x_mm: 0, y_mm: 0, type: "smd", shape: "circle", width_mm: 2 };
    expect((await edit({ pads: [{ ...pad, layer: "In1.Cu" }] })).data.errorMessage).toContain("In1.Cu is inside the board");
    const { data } = await edit({ skip_drc: true, pads: [pad] });
    const [id] = data.created.pads;
    expect((await edit({ change: [{ id, layer: "In2.Cu" }] })).data.errorMessage).toContain("In2.Cu is inside the board");
    expect((await edit({ change: [{ id, type: "hole" }] })).data.errorMessage).toContain("type is smd, conn or std");
    expect((await edit({ change: [{ id, roundrect_ratio: 0.2 }] })).data.errorMessage).toContain("roundrect_ratio needs shape");
    expect((await edit({ change: [{ id, shape: "roundrect", roundrect_ratio: 9 }] })).data.errorMessage).toContain("must be <= 0.5");
  });

  test("deleting waits for the user", async () => {
    await edit({ skip_drc: true, holes: [{ x_mm: 0, y_mm: -10, drill_mm: 2 }], texts: [{ text: "REV A", x_mm: 0, y_mm: 12 }] });
    const before = await fixture.board();
    const { data } = await edit({ delete: [before.freeHoles[0]!.id, before.overlayTexts[0]!.id] });
    expect(data).toMatchObject({ status: "pending", risk: "destructive" });
    expect(await fixture.board()).toEqual(before);
    expect(await fixture.approve(data.proposalId)).toMatchObject({ status: "applied" });
    const after = await fixture.board();
    expect([after.freeHoles, after.overlayTexts]).toEqual([[], []]);
    await undo();
    expect((await fixture.board()).freeHoles).toEqual(before.freeHoles);
  });

  test("arguments that do not fit name the problem and the way out", async () => {
    await edit({ skip_drc: true, texts: [{ text: "Größe", x_mm: 0, y_mm: 12 }] });
    const before = await fixture.board();
    expect(before.overlayTexts[0]?.text).toBe("Größe");
    const text = before.overlayTexts[0]!.id;
    const pad = { x_mm: 0, y_mm: 8, shape: "circle", width_mm: 2 };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ corner_holes: { inset_mm: 1, drill_mm: 3.2 } }, "would cut 0.6 mm into the board edge"],
      [{ corner_holes: { inset_mm: 15, drill_mm: 3.2 } }, "does not fit a board of 50 x 30 mm"],
      [{ pads: [{ ...pad, type: "std" }] }, "needs drill_mm"],
      [{ pads: [{ ...pad, type: "std", drill_mm: 2 }] }, "leaves no copper"],
      [{ pads: [{ ...pad, type: "smd", drill_mm: 1 }] }, "has no drill"],
      [{ pads: [{ ...pad, type: "smd", net: "GROUND" }] }, "No net GROUND in this design. This board has: "],
      [{ texts: [{ text: "电源", x_mm: 0, y_mm: 0 }] }, "has no \"电\", \"源\""],
      [{ texts: [{ text: "A", x_mm: 0, y_mm: 0, layer: "Edge.Cuts" }] }, "Edge.Cuts is the board outline"],
      [{ texts: [{ text: "A", x_mm: 0, y_mm: 0, layer: "F.Cu" }] }, "The layers are F.SilkS, B.SilkS"],
      [{ drawings: [{ kind: "polygon", points: [[0, 0], [1, 1]] }] }, "a polygon needs three or more points"],
      [{ drawings: [{ kind: "circle", points: [[0, 0]] }] }, "needs one point, its centre, and radius_mm"],
      [{ drawings: [{ kind: "line", points: [[0, 0], [1, 1]], fill: true }] }, "encloses nothing to fill"],
      [{ change: [{ id: text, drill_mm: 1 }] }, "has no drill_mm. It takes x_mm"],
      [{ change: [{ id: text }] }, "say what to change"],
      [{ change: [{ id: text, x_mm: 3 }, { id: text, y_mm: 5 }] }, "is named twice in this call"],
      [{ delete: [text, text] }, "is named twice in this call"],
      [{ pads: [{ ...pad, type: "smd", roundrect_ratio: 0.2 }] }, "roundrect_ratio needs shape \"roundrect\""],
      [{ pads: [{ ...pad, type: "smd", mask_expansion_mm: -1 }] }, "closes the solder mask over a pad of 2 x 2 mm"],
      [{ pads: [{ ...pad, type: "smd", net: "" }] }, "A net name is empty. This board has: "],
      [{ holes: [{ x_mm: 0, y_mm: 0, drill_mm: 3 }], drawings: [{ kind: "rect", points: [[0, 0], [5, 0]] }] }, "differ in x and in y"],
      [{ drawings: [{ kind: "polygon", points: [[0, 0], [1, 1], [1, 0], [0, 1]], fill: true }] }, "cannot be filled"],
      [{ delete: ["nope"] }, "It has 0 holes, 0 free pads, 1 texts and 0 drawings"],
    ];
    for (const [args, message] of cases) {
      const answer = await edit(args);
      expect(answer).toMatchObject({ isError: true, data: { errorCode: "invalid_arguments", errorMessage: expect.stringContaining(message) } });
    }
    expect(await fixture.board()).toEqual(before);
  });

  test("schema size, and read-only mode", async () => {
    const { designId, client } = fixture;
    const tool = featuresTool({ context: client.domain.ctx, readOnly: true } as never);
    expect(JSON.stringify(tool.definition.inputSchema).length).toBeLessThan(5000);
    const before = await fixture.board();
    const answer = await tool.execute({ limits: {} } as never, { designId, holes: [{ x_mm: 0, y_mm: 0, drill_mm: 3 }] });
    expect(answer).toMatchObject({ ok: false, summary: expect.stringContaining("READ_ONLY") });
    expect(await fixture.board()).toEqual(before);
  });
});
