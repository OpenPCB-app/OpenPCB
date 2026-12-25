import { describe, expect, test } from "bun:test";
import type { DesignerSDK } from "../../../../../sdks/designer";
import { capacitorBoard } from "./board-test-fixture";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Everything a design is, with each id replaced by its rank among all ids of the design. */
async function contents(designer: DesignerSDK, designId: string) {
  const [schematic, board, bom, drc, erc] = [await designer.getSchematicProjection(designId), await designer.getPcbProjection(designId),
    await designer.getBomProjection(designId), await designer.runDrc(designId), await designer.runErc(designId)];
  // The ids of findings are hashes over ids of the design.
  const text = JSON.stringify({ schematic, board, bom, erc,
    drc: drc!.violations.map(({ id: _id, waived: _waived, ...rest }) => rest).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) });
  // Entries of the library are the same ones; net classes are numbered within their board.
  const shared = new Set([...schematic!.parts.flatMap((part) => [part.componentId, part.footprint.footprintId, part.symbol.symbolId]), ...board!.board.netClasses.map((item) => item.id)]);
  const own = [...new Set(text.match(UUID))].filter((id) => id !== designId && !shared.has(id)).sort();
  return JSON.parse(text.replaceAll(UUID, (id) => id === designId ? "design" : shared.has(id) ? id : `#${own.indexOf(id)}`).replaceAll(/net:[a-z2-7]{10}:/g, "net:").replaceAll(/"(createdAt|updatedAt|ranAt)":"[^"]*"/g, '"$1":""')) as Record<string, unknown>;
}

describe("designer_copy_design", () => {
  test("the copy is the same design under other ids, and neither changes with the other", async () => {
    const { client, designId, dispatch } = await capacitorBoard();
    const { designer } = client.domain;
    const applied = async (name: string, args: Record<string, unknown>) => expect((await client.call(name, args)).data).toMatchObject({ status: "applied" });
    await applied("pcb_set_rules", { classes: [{ name: "Supply", track_width_mm: 0.5, nets: ["VIN"] }] });
    await applied("pcb_edit_areas", { zones: [{ net: "GND", layers: ["B.Cu"], whole_board: true }] });
    await applied("pcb_route", { nets: ["VIN"] });
    await applied("designer_edit_parts", { parts: [{ refs: ["C1", "C2"], value: "100nF", mpn: "CL05" }, { refs: ["C4"], dnp: true }] });
    const found = (await designer.runDrc(designId))!.violations;
    expect(found.length).toBeGreaterThan(0);
    await dispatch({ type: "pcb_set_view_state", patch: { drcWaivedViolationIds: [found[0]!.id] } });
    const original = await contents(designer, designId);

    const copied = await client.call("designer_copy_design", { name: "Board, 4 layers" });
    expect(copied.data).toMatchObject({ ok: true, status: "copied", name: "Board, 4 layers", copied_from: { designId, name: "Board" },
      notes: ["1 waived finding(s) of the original are open again in the copy."] });
    const copyId = String(copied.data.designId);
    const copy = await contents(designer, copyId);
    const view = (value: Record<string, unknown>) => (value.board as { board: { viewState: { drcWaivedViolationIds: string[] } } }).board.viewState;
    expect(view(copy).drcWaivedViolationIds).toEqual([]);
    expect(view(original).drcWaivedViolationIds.splice(0)).toHaveLength(1);
    expect(copy).toEqual(original);

    // No track, wire or net of the copy names one of the original. Net classes are numbered within their board.
    const ids = async (id: string) => new Set(JSON.stringify([(await designer.getPcbProjection(id))!.traces, (await designer.getSchematicProjection(id))!.wires, (await designer.getSchematicProjection(id))!.nets]).match(UUID));
    const before = await ids(designId);
    const classes = (await designer.getPcbProjection(copyId))!.board.netClasses.map((item) => item.id);
    expect([...await ids(copyId)].filter((id) => before.has(id) && !classes.includes(id))).toEqual([]);

    // An edit of the copy works, with nets of its own, and its undo stops at the copy.
    await client.call("designer_use_design", { designId: copyId });
    const moved = await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: -15, y_mm: 8, rotation_deg: 90 }] });
    expect(moved.data).toMatchObject({ status: "applied" });
    const untouched = await contents(designer, designId);
    view(untouched).drcWaivedViolationIds.splice(0);
    expect(untouched).toEqual(original);
    expect((await client.call("designer_undo", { editor: "pcb" })).data.status).toBe("undone");
    expect((await designer.getPcbProjection(copyId))!.placements.find((item) => item.reference === "C1")!.positionMm).toEqual({ x: -15, y: 0 });
    // What was done before the copy was made is not the copy's to undo.
    expect((await client.call("designer_undo", { editor: "pcb" })).data.ok).toBe(false);
  });

  test("a name that exists and an unknown design are refused, and nothing is made", async () => {
    const { client, designId } = await capacitorBoard();
    const { designer } = client.domain;
    const count = (await designer.listDesigns()).length;
    const twin = await client.call("designer_copy_design", { name: " board " });
    expect(twin.data.ok).toBe(false);
    expect(String(twin.data.errorMessage)).toContain(`A design "Board" exists already (${designId}`);
    expect(await designer.copyDesign("gone", { name: "X" })).toEqual({ ok: false, code: "DESIGN_NOT_FOUND" });
    // Nets that wait for a repair would lose their tie to the copper.
    client.domain.ctx.db.rawSql("UPDATE designer_net_identity_state SET status = 'legacy_restored', active_json = '[]' WHERE design_id = ?", [designId]);
    expect((await client.call("designer_copy_design", { name: "Second" })).data).toMatchObject({ ok: false, errorCode: "NETS_NEED_REPAIR" });
    expect((await designer.listDesigns()).length).toBe(count);
  });
});
