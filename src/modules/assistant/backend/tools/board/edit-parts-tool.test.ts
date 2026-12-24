import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
let designId: string;
beforeEach(async () => {
  client = await mcpTestClient();
  designId = String((await client.call("designer_create_design", { name: "Parts", action_id: "create_Parts_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  await client.call("designer_place_components", { action_id: `place_caps_${designId}`,
    components: [{ componentId: client.domain.componentId, quantity: 3, value: "100nF", properties: { MPN: "CL05B104KO5NNNC", manufacturer: "Samsung" } }] });
});
afterEach(() => client.close());

const edit = (parts: Array<Record<string, unknown>>, more: Record<string, unknown> = {}) => client.call("designer_edit_parts", { parts, ...more });
const sheet = async () => (await client.domain.designer.getSchematicProjection(designId))!;
const parts = async () => Object.fromEntries((await sheet()).parts.map((part) => [part.reference, part]));
const bom = async () => (await client.domain.designer.getBomProjection(designId))!.rows
  .map((row) => ({ refs: row.refdesList, value: row.value, mpn: row.manufacturerPartNumber, lcsc: row.lcscPartNumber, manufacturer: row.manufacturer, dnp: row.dnp }));

describe("designer_edit_parts", () => {
  test("changes only what is given, in one undo step", async () => {
    const before = await sheet();
    const result = await edit([{ refs: ["C1", "c2"], lcsc: "C1525", value: "100nF 16V" }, { refs: ["C3"], dnp: true, manufacturer: "", other: { Rating: "50V" } }]);

    expect(result.data).toMatchObject({ status: "applied", parts: [
      { ref: "C1", value: "100nF 16V", value_before: "100nF", lcsc: "C1525" }, { ref: "C2", value: "100nF 16V", value_before: "100nF", lcsc: "C1525" },
      { ref: "C3", value: "100nF", manufacturer: null, dnp: true, Rating: "50V" }] });
    expect((await sheet()).revision).toBe(before.revision + 1);
    expect(await bom()).toEqual([
      { refs: "C1,C2", value: "100nF 16V", mpn: "CL05B104KO5NNNC", lcsc: "C1525", manufacturer: "Samsung", dnp: false },
      { refs: "C3", value: "100nF", mpn: "CL05B104KO5NNNC", lcsc: null, manufacturer: null, dnp: true }]);

    await client.call("designer_undo", { editor: "schematic" });
    const byId = (schematic: typeof before) => schematic.parts.toSorted((a, b) => a.id.localeCompare(b.id));
    expect(byId(await sheet())).toEqual(byId(before));
  });

  test("swaps references without calling it a change of the circuit", async () => {
    await client.call("schematic_connect", { nets: [{ net: "VCC", pins: ["C1.1", "C2.1"] }] });
    const ids = Object.fromEntries(Object.entries(await parts()).map(([ref, part]) => [ref, part.id]));
    const result = await edit([{ refs: ["C1"], reference: "C2" }, { refs: ["C2"], reference: "C10" }, { refs: ["C3"], reference: "C1" }]);
    expect(result.data).toMatchObject({ status: "applied", components_renamed: ["C1 is now C2", "C2 is now C10", "C3 is now C1"], pins_with_another_net: [] });
    expect(result.data.components_added).toBeUndefined();
    expect(result.data.erc.new_findings).toBeUndefined();
    const after = await parts();
    expect([after.C2!.id, after.C10!.id, after.C1!.id]).toEqual([ids.C1!, ids.C2!, ids.C3!]);
    expect((await client.domain.designer.getPcbProjection(designId))!.placements.map((item) => item.reference).sort()).toEqual(["C1", "C10", "C2"]);
  });

  test("says every problem at once and changes nothing", async () => {
    const before = await sheet();
    const result = await edit([{ refs: ["C1"], reference: "C3" }, { refs: ["C1", "C2"], reference: "C9" }, { refs: ["R7"], value: "1k" }]);
    expect(result.isError).toBe(true);
    for (const part of ["C1 cannot become C3: that is", "one reference cannot name 2 components", "C1 is in the list twice", "R7"]) expect(result.data.errorMessage).toContain(part);
    expect((await sheet()).revision).toBe(before.revision);
    expect((await edit([{ refs: ["C1"], value: "100nF", manufacturer: "Samsung" }])).data).toMatchObject({ status: "unchanged", parts: [] });
  });

  test("says so when an entry in the BOM view outranks the change", async () => {
    client.domain.ctx.db.rawSql("INSERT INTO designer_bom_overrides (id, design_id, part_id, refdes, manufacturer_part_number, dnp, created_at, updated_at) VALUES ('o1', ?, ?, 'C1', 'TYPED-BY-USER', 0, '', '') RETURNING id",
      [designId, (await parts()).C1!.id]);
    const result = await edit([{ refs: ["C1", "C2"], mpn: "GRM155" }]);
    expect(result.data.warnings).toEqual(['C1 keeps mpn "TYPED-BY-USER" in the BOM, because the user typed that in the BOM view and it outranks the schematic. Only the user can change it there.']);
    expect(result.data.summary).toContain("C1 keeps mpn");
  });

  test("the older update tool no longer wipes the other fields", async () => {
    await client.call("designer_propose_schematic_updates", { title: "t", summary: "s", partUpdates: [{ ref: "C1", properties: { LCSC: "C1525", dnp: "false" } }] });
    expect(await bom()).toContainEqual({ refs: "C1", value: "100nF", mpn: "CL05B104KO5NNNC", lcsc: "C1525", manufacturer: "Samsung", dnp: false });
  });
});
