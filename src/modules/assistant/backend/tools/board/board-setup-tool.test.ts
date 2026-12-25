import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DESIGNER_EDITOR_SESSIONS, type DesignerCommand } from "../../../../../sdks/designer";
import { mcpTestClient } from "../../agentkit/mcp-test-client";
import type { BoardToolDeps } from "./board-edit";
import { boardSetupTool } from "./board-setup-tool";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
let designId: string;

/** Two capacitors, pads 1 on VIN and pads 2 on GND, on a new board of 50 × 30 mm around the origin. */
beforeEach(async () => {
  client = await mcpTestClient();
  designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  const placed = await client.call("designer_place_components", { action_id: `place_caps_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 2 }] });
  expect(placed.data.status).toBe("ok");
  const wired = await client.call("designer_propose_schematic_edits", { action_id: `wire_caps_${designId}`, title: "Wire", summary: "Wire",
    wires: ["C1", "C2"].flatMap((ref) => [{ source: `${ref}.1`, target: { net: "VIN" } }, { source: `${ref}.2`, target: { net: "GND" } }]) });
  expect(wired.data.status).toBe("ok");
});
afterEach(() => client.close());

const board = async () => (await client.domain.designer.getPcbProjection(designId))!;
const undo = () => client.domain.designer.undo(designId, DESIGNER_EDITOR_SESSIONS.pcb);
/** What the editor does, or an import: things no tool here offers. */
const dispatch = async (command: DesignerCommand) => {
  const { revision } = await board();
  expect(await client.domain.designer.dispatchCommand(designId, { commandId: crypto.randomUUID(), sessionId: DESIGNER_EDITOR_SESSIONS.pcb, aggregateId: designId, baseRevision: revision, issuedAt: Date.now(), command })).toMatchObject({ ok: true });
};
const setBoard = (args: Record<string, unknown>) => client.call("pcb_set_board", args);
const change = (data: Record<string, any>, what: string) => data.changes.find((item: { what: string }) => item.what === what);

describe("pcb_set_board", () => {
  test("sets the whole board in one undo step and lists every value before and after", async () => {
    const before = await board();
    const set = await setBoard({ width_mm: 60, height_mm: 40, keep: "bottom_left", corner_radius_mm: 2, layer_count: 4, fabricator: "jlcpcb_4l", thickness_mm: 1.2, copper_weight_oz: 2, mask_expansion_mm: 0.05,
      paste_expansion_mm: -0.02, trace_presets_mm: [0.2, 0.5], add_cutouts: [{ x_mm: 0, y_mm: 10, diameter_mm: 4 }, { x_mm: 10, y_mm: 10, width_mm: 6, height_mm: 2, corner_radius_mm: 1 }] });
    expect(set.data).toMatchObject({ status: "applied", design_revision: before.revision + 1 });
    expect(change(set.data, "occupies_mm")).toEqual({ what: "occupies_mm", before: [-25, -15, 25, 15], after: [-25, -15, 35, 25] });
    expect(change(set.data, "copper_layers")).toEqual({ what: "copper_layers", before: 2, after: 4 });
    expect(change(set.data, "copper_weight_oz")).toMatchObject({ after: 2 });
    const cutouts = set.data.changes.filter((item: { what: string }) => item.what === "cutout").map((item: { after: unknown }) => item.after);
    expect(cutouts).toMatchObject([{ shape: "circle", center_mm: [0, 10], size_mm: [4, 4] }, { shape: "rectangle", center_mm: [10, 10], size_mm: [6, 2], corner_radius_mm: 1 }]);
    const after = await board();
    expect(after.board).toMatchObject({ layerCount: 4, fabricator: "jlcpcb_4l", boardThicknessMm: 1.2, solderMaskExpansionMm: 0.05, solderPasteExpansionMm: -0.02, tracePresets: [0.2, 0.5],
      outline: { kind: "roundrect", widthMm: 60, heightMm: 40, centerMm: { x: 5, y: 5 }, cornerRadiusMm: 2 } });
    expect(after.board.designRules).toMatchObject({ ...before.board.designRules, electrical: { copperWeightOz: 2 } });

    const state = await client.call("designer_get_pcb_state");
    expect(state.data.board.cutouts).toEqual(cutouts);
    const removed = await setBoard({ remove_cutouts: [cutouts[0].id] });
    expect(removed.data.changes).toEqual([{ what: "cutout", before: cutouts[0], after: null }]);

    await undo();
    await undo();
    const { visibleLayers: _was, ...stored } = before.board;
    expect(await board()).toMatchObject({ board: stored });
    expect((await board()).board.cutouts ?? []).toEqual([]);
  });

  test("a dry run answers the same and stores nothing; the same values again change nothing", async () => {
    const before = await board();
    const tried = await setBoard({ width_mm: 80, layer_count: 4, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", design_revision: before.revision });
    expect(change(tried.data, "width_mm")).toEqual({ what: "width_mm", before: 50, after: 80 });
    expect(await board()).toEqual(before);
    expect((await setBoard({ width_mm: 50, layer_count: 2, fabricator: before.board.fabricator })).data).toMatchObject({ status: "unchanged", changes: [] });
  });

  test("names what is outside the new outline", async () => {
    await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 0, y_mm: 0, rotation_deg: 0 }, { ref: "C2", x_mm: 20, y_mm: 0, rotation_deg: 0 }] });
    const drawn = await client.call("pcb_edit_copper", { tracks: [{ net: "GND", layer: "F.Cu", points: [[0, 8], [20, 8]] }, { net: "GND", layer: "F.Cu", points: [[-14, 8], [-5, 8]] }], vias: [{ net: "GND", x_mm: 20, y_mm: 8 }, { net: "GND", x_mm: 0, y_mm: 8 }], skip_drc: true });
    expect(drawn.data.status).toBe("applied");
    // 30 mm around the origin ends at x = 15.
    const shrunk = await setBoard({ width_mm: 30 });
    const [long] = drawn.data.created.tracks;
    const [far] = drawn.data.created.vias;
    expect(shrunk.data).toMatchObject({ status: "applied", outside_board: { components: ["C2"], tracks: [long], vias: [far] } });
    expect(shrunk.data.outside_board_before).toEqual({});
    expect(shrunk.data.drc.new_count).toBeGreaterThan(0);
    const hole = await setBoard({ width_mm: 50, add_cutouts: [{ x_mm: 0, y_mm: 0, diameter_mm: 1 }] });
    expect(hole.data).toMatchObject({ outside_board: { components: ["C1"] }, outside_board_before: { components: 1, tracks: 1, vias: 1 } });
  });

  test("counts everything outside, also when the list of names is cut", async () => {
    await client.call("pcb_edit_copper", { skip_drc: true, vias: Array.from({ length: 35 }, (_, index) => ({ net: "GND", x_mm: -19 + index * 1.1, y_mm: 8 })) });
    const shrunk = await setBoard({ width_mm: 2, height_mm: 2, skip_drc: true });
    expect(shrunk.data.outside_board.vias).toHaveLength(31);
    expect(shrunk.data.outside_board.vias.at(-1)).toBe("… 5 more");
    expect((await setBoard({ width_mm: 3, skip_drc: true })).data.outside_board_before).toMatchObject({ vias: 35 });
  });

  test("judges a turned component by its courtyard, not by the box around it", async () => {
    await client.call("pcb_place", { skip_drc: true, moves: [{ ref: "C1", x_mm: 0, y_mm: 0, rotation_deg: 0 }, { ref: "C2", x_mm: 10, y_mm: 0, rotation_deg: 0, side: "bottom" }] });
    await dispatch({ type: "pcb_rotate_placement", placementId: (await board()).placements.find((item) => item.reference === "C1")!.id, rotationDeg: 45 as 0 });
    // The courtyard of C1 is 2.96 × 1.46 mm. Turned, its long side is 0.73 mm from the origin towards the lower right, and its box reaches to (1.56, -1.56).
    // A 0.6 mm hole at (1.4, -1.4) starts at 1.98 - 0.3 = 1.68 mm; one at (0.7, -0.7) at 0.99 - 0.3 = 0.69 mm.
    expect((await setBoard({ add_cutouts: [{ x_mm: 1.4, y_mm: -1.4, diameter_mm: 0.6 }], dry_run: true, skip_drc: true })).data.outside_board).toEqual({});
    expect((await setBoard({ add_cutouts: [{ x_mm: 0.7, y_mm: -0.7, diameter_mm: 0.6 }], dry_run: true, skip_drc: true })).data.outside_board).toEqual({ components: ["C1"] });
    // C2 on the bottom ends at x = 10 + 1.48 mm.
    expect((await setBoard({ width_mm: 23, dry_run: true, skip_drc: true })).data.outside_board).toEqual({});
    expect((await setBoard({ width_mm: 22.9, dry_run: true, skip_drc: true })).data.outside_board).toEqual({ components: ["C2"] });
  });

  test("refuses a thickness and a size that no board has", async () => {
    expect((await setBoard({ thickness_mm: 1600 })).data.errorMessage).toContain("thickness_mm 1600 is no board thickness");
    expect((await setBoard({ width_mm: 60_000 })).data.errorMessage).toContain("width_mm has the value 60000");
    expect((await setBoard({ thickness_mm: 6.4, skip_drc: true })).data.status).toBe("applied");
  });

  test("lists an outline or a cutout that is replaced by one of the same size", async () => {
    await setBoard({ polygon_mm: [[0, 0], [40, 0], [40, 20], [20, 20], [20, 40], [0, 40]], add_cutouts: [{ x_mm: 10, y_mm: 10, diameter_mm: 3 }], skip_drc: true });
    const turned = await setBoard({ polygon_mm: [[0, 0], [40, 0], [40, 40], [20, 40], [20, 20], [0, 20]], skip_drc: true });
    expect(turned.data.changes).toEqual([{ what: "outline_points_mm", before: [[0, 0], [40, 0], [40, 20], [20, 20], [20, 40], [0, 40]], after: [[0, 0], [40, 0], [40, 40], [20, 40], [20, 20], [0, 20]] }]);
    const [old] = (await board()).board.cutouts!;
    const moved = await setBoard({ remove_cutouts: [old!.id], add_cutouts: [{ x_mm: 12, y_mm: 10, diameter_mm: 3 }], skip_drc: true });
    expect(moved.data.changes).toMatchObject([{ what: "cutout", before: null, after: { center_mm: [12, 10] } }, { what: "cutout", before: { id: old!.id, center_mm: [10, 10] }, after: null }]);
    await setBoard({ remove_cutouts: ["all"], skip_drc: true });
    expect((await setBoard({ remove_cutouts: ["all"] })).data).toMatchObject({ status: "unchanged", changes: [] });
  });

  test("keeps a layer that carries copper, and says what is on it", async () => {
    await setBoard({ layer_count: 4 });
    const drawn = await client.call("pcb_edit_copper", { tracks: [{ net: "VIN", layer: "In1.Cu", points: [[-20, 10], [-10, 10]] }], skip_drc: true });
    expect(drawn.data.errorMessage).toBeUndefined();
    const before = await board();
    const refused = await setBoard({ layer_count: 2, width_mm: 40 });
    expect(refused.isError).toBe(true);
    expect(refused.data).toMatchObject({ status: "refused" });
    expect(refused.data.errorMessage).toContain("In1.Cu carries 1 track");
    expect(await board()).toEqual(before);
    await client.call("pcb_edit_copper", { remove: { nets: ["VIN"] }, skip_drc: true });
    expect((await setBoard({ layer_count: 2 })).data.status).toBe("applied");
  });

  test("a polygon or a circle replaces the outline", async () => {
    const polygon = await setBoard({ polygon_mm: [[0, 0], [40, 0], [40, 20], [20, 20], [20, 40], [0, 40]] });
    expect(change(polygon.data, "occupies_mm").after).toEqual([0, 0, 40, 40]);
    expect(change(polygon.data, "outline")).toEqual({ what: "outline", before: "rectangle", after: "free" });
    expect((await setBoard({ width_mm: 50 })).data.errorMessage).toContain("free outline (40 × 40 mm)");
    expect((await setBoard({ polygon_mm: [[0, 0], [10, 10], [10, 0], [0, 10]] })).isError).toBe(true);
    await setBoard({ shape: "rectangle", width_mm: 50, height_mm: 30 });
    expect((await setBoard({ shape: "circle" })).data.errorMessage).toContain("A circle needs its diameter in width_mm: the board is 50 × 30 mm now.");
    expect(change((await setBoard({ shape: "circle", width_mm: 40, height_mm: 30, dry_run: true })).data, "outline")).toMatchObject({ after: "oval" });
    await setBoard({ shape: "circle", width_mm: 30, center: { x_mm: 5, y_mm: 6 } });
    expect((await board()).board.outline).toEqual({ kind: "circle", widthMm: 30, heightMm: 30, centerMm: { x: 5, y: 6 } });
  });

  test("a fabricator changes no rule of the user; its minimums only on request", async () => {
    const before = await board();
    const only = await setBoard({ fabricator: "pcbway_std" });
    expect(only.data.changes).toEqual([{ what: "fabricator", before: "jlcpcb_2l", after: "pcbway_std" }]);
    // The board accepts a clearance of 0.1 mm; the preset makes 0.127 mm.
    expect(only.data.below_fab_minimum).toEqual([expect.stringContaining("minimums.clearance_floor_mm is 0.1 mm; PCBWay")]);
    expect((await board()).board.designRules).toEqual(before.board.designRules);

    const applied = await setBoard({ fabricator: "jlcpcb_2l", apply_fab_minimums: true });
    // Every minimum of this board is at least as strict as the factory's, so none is lowered to it.
    expect(applied.data.changes).toEqual([{ what: "fabricator", before: "pcbway_std", after: "jlcpcb_2l" }]);
    expect((await board()).board.designRules).toEqual(before.board.designRules);
    const raised = await setBoard({ fabricator: "pcbway_std", apply_fab_minimums: true });
    expect(change(raised.data, "minimums.clearance_floor_mm")).toEqual({ what: "minimums.clearance_floor_mm", before: 0.1, after: 0.127 });
    expect(raised.data.weakened_checks).toBeUndefined();
    expect((await board()).board.netClasses).toEqual(before.board.netClasses);

    // 2 oz copper has limits of its own, and the given weight counts in the same call.
    const heavy = await setBoard({ fabricator: "jlcpcb_2l", copper_weight_oz: 2, apply_fab_minimums: true });
    expect(change(heavy.data, "minimums.clearance_floor_mm")).toEqual({ what: "minimums.clearance_floor_mm", before: 0.127, after: 0.16 });
    expect((await setBoard({ copper_weight_oz: 1, dry_run: true })).data.below_fab_minimum).toBeUndefined();
    await undo();

    const custom = await setBoard({ fabricator: "custom" });
    expect(custom.data.weakened_checks[0]).toContain("no fab limits are checked any more");
    expect((await setBoard({ apply_fab_minimums: true })).data.errorMessage).toContain("needs a fabricator");
  });

  test("says when the stackup and the fabricator or the export do not fit, or the pads get no opening", async () => {
    expect((await setBoard({ layer_count: 4 })).data.notes[0]).toContain('Set fabricator: "jlcpcb_4l"');
    // No 4-layer limits for a board of six layers.
    expect((await setBoard({ layer_count: 6 })).data.notes).toEqual([expect.stringContaining("cannot be exported")]);
    expect((await setBoard({ layer_count: 5 })).isError).toBe(true);
    expect((await setBoard({ copper_weight_oz: 3, dry_run: true })).data.notes).toEqual([expect.stringMatching(/^OpenPCB knows the limits of JLCPCB 2-layer up to 2 oz copper\./)]);
    expect((await setBoard({ copper_weight_oz: 2, dry_run: true })).data.notes).toBeUndefined();
    expect((await setBoard({ copper_weight_oz: 2, fabricator: "pcbway_std", dry_run: true })).data.notes).toEqual([expect.stringMatching(/^OpenPCB knows the limits of PCBWay Standard up to 1 oz copper\./)]);
    expect((await setBoard({ mask_expansion_mm: -5, dry_run: true })).data.notes).toEqual(["mask_expansion_mm -5 leaves no opening at all on 4 pad(s), unless the pad has a value of its own."]);
    // A pad with a hole never gets paste. A pad of 2 × 0.5 mm is closed by 0.3 mm on each side, at any angle; the pads of the capacitors are larger.
    await dispatch({ type: "pcb_add_free_pad", centerMm: { x: 0, y: 0 }, rotationDeg: 0, padType: "std", shape: "circle", widthMm: 1.6, heightMm: 1.6, drillMm: 0.8, layer: "F.Cu" });
    await dispatch({ type: "pcb_add_free_pad", centerMm: { x: 5, y: 0 }, rotationDeg: 45, padType: "smd", shape: "rect", widthMm: 2, heightMm: 0.5, layer: "F.Cu" });
    expect((await setBoard({ mask_expansion_mm: -5, dry_run: true })).data.notes[0]).toContain("on 6 pad(s)");
    expect((await setBoard({ paste_expansion_mm: -5, dry_run: true })).data.notes[0]).toContain("on 5 pad(s)");
    expect((await setBoard({ mask_expansion_mm: -0.3, dry_run: true })).data.notes[0]).toContain("on 1 pad(s)");
  });

  test("explains arguments that cannot be", async () => {
    const before = await board();
    for (const [args, reason] of [
      [{ corner_radius_mm: 20 }, "corner radius can be 15 mm at the most"],
      [{ polygon_mm: [[0, 0], [10, 0], [10, 10]], width_mm: 5 }, "polygon_mm is the whole outline"],
      [{ keep: "top_left" }, "keep needs a new width_mm or height_mm"],
      [{ remove_cutouts: ["slot"] }, "No cutout slot. This board has no cutouts."],
      [{ add_cutouts: [{ x_mm: 0, y_mm: 0 }] }, "add_cutouts[0]: give x_mm and y_mm with either"],
    ] as const) {
      const reply = await setBoard(args);
      expect(reply.isError).toBe(true);
      expect(reply.data.errorMessage).toContain(reason);
    }
    expect(await board()).toEqual(before);
  });

  test("is refused in read-only mode and keeps its schema small", async () => {
    const tool = boardSetupTool({ context: client.domain.ctx, readOnly: true } as unknown as BoardToolDeps);
    const reply = await tool.execute({ limits: {} } as never, { designId, width_mm: 80 });
    expect(reply.ok).toBe(false);
    expect(JSON.stringify(reply)).toContain("READ_ONLY");
    const { tools } = (await client.rpc("tools/list")).result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
    const { inputSchema } = tools.find((item) => item.name === "pcb_set_board")!;
    expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(JSON.stringify(inputSchema).length).toBeLessThan(5_000);
  });
});
