import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getSharedSqlite } from "../../../../../core/backend/db/sqlite-client";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
beforeEach(async () => { client = await mcpTestClient(); });
afterEach(() => client.close());

const call = (name: string, args: Record<string, unknown> = {}) => client.call(name, args);
const edit = (args: Record<string, unknown>) => call("library_edit_component", args);
const view = async (args: Record<string, unknown>) => (await call("library_view_component", { picture: false, ...args })).data;
/** Every row of the library, to see that a refused or tried call changed nothing. */
const stored = () => JSON.stringify(["components", "footprints", "component_footprints"].map((table) => getSharedSqlite().query(`SELECT * FROM library_${table} ORDER BY 1, 2`).all()));

/** Two pads of 0.6 x 0.8 mm, `span` mm apart. */
const twoPads = (name: string, span: number) => ({ name, body_mm: [span, 0.8], pads: [{ number: "1", at_mm: [-span / 2, 0], size_mm: [0.6, 0.8], count: 2, step_mm: [span, 0] }] });
beforeEach(async () => {
  const made = await call("library_create_component", { name: "MyDiode", description: "A diod", reference_prefix: "D", tags: ["diode"], pins: [{ number: "1", name: "K", type: "passive" }, { number: "2", name: "A", type: "passive" }], footprint: twoPads("MY_0603", 1.6) });
  expect(made.data.status).toBe("created");
});

describe("library_edit_component", () => {
  test("corrects texts, tags and BOM fields, and says what they were", async () => {
    const change = { component: "MyDiode", name: "1N4148W", description: "Fast diode", tags: ["diode", "fast"], manufacturer: "Test Semi", part_number: "1N4148W-7", lcsc: "C81598", supplier: "LCSC", datasheet_url: "https://example.com/d.pdf" };
    const before = stored();
    const tried = await edit({ ...change, dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", before: { name: "MyDiode", description: "A diod", lcsc: null }, after: { name: "1N4148W", lcsc: "C81598" } });
    expect(stored()).toBe(before);

    const made = await edit({ ...change, action_id: "edit_diode_1" });
    expect(made.data).toMatchObject({ status: "changed", name: "1N4148W", after: tried.data.after });
    expect(await view({ component: "1N4148W" })).toMatchObject({ description: "Fast diode", tags: expect.arrayContaining(["diode", "fast"]), can_be_edited: true,
      bom: { manufacturer: "Test Semi", part_number: "1N4148W-7", lcsc: "C81598", supplier: "LCSC", datasheet_url: "https://example.com/d.pdf" } });
    expect((await edit({ ...change, action_id: "edit_diode_1" })).data.status).toBe("already_applied");
    expect((await edit({ component: "1N4148W", supplier: "", tags: ["diode"] })).data).toMatchObject({ before: { supplier: "LCSC" }, after: { supplier: null } });
    expect((await view({ component: "1N4148W" })).bom).toMatchObject({ supplier: null, lcsc: "C81598" });
  });

  test("adds a footprint, new or of the library, and chooses the default", async () => {
    const before = stored();
    const tried = await edit({ component: "MyDiode", add_footprint: twoPads("MY_0805", 2), default_footprint: "MY_0805", dry_run: true });
    expect(tried.data).toMatchObject({ status: "dry_run", default_footprint: "MY_0805", added_footprint: { name: "MY_0805", pads: 2, pitch_mm: 2 } });
    expect(tried.content.some((item) => item.type === "image")).toBe(true);
    expect(stored()).toBe(before);

    const added = await edit({ component: "MyDiode", add_footprint: twoPads("MY_0805", 2) });
    expect(added.data).toMatchObject({ status: "changed", default_footprint: "MY_0603" });
    expect(added.data.notes).toContain("The default is still MY_0603: new parts are placed with it.");
    await edit({ component: "MyDiode", add_footprint: { existing: "C_0603_1608Metric" }, default_footprint: "C_0603_1608Metric" });
    expect((await view({ component: "MyDiode" })).footprints).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "MY_0603" }), expect.objectContaining({ name: "MY_0805" }), expect.objectContaining({ name: "C_0603_1608Metric", is_default: true })]));
    expect((await view({ component: "MyDiode", footprint: "MY_0805" })).footprint).toMatchObject({ name: "MY_0805", pitch_mm: 2 });
  });

  test("says when nothing changes, and names footprints as they are named", async () => {
    await edit({ component: "MyDiode", add_footprint: twoPads("MY_0805", 2) });
    const before = stored();
    for (const same of [{ name: "MyDiode" }, { description: " A diod " }, { tags: ["Diode", "drawn-symbol", "builtin"] }, { default_footprint: "my_0603" }]) {
      expect((await edit({ component: "MyDiode", ...same })).data).toMatchObject({ status: "unchanged", name: "MyDiode", description: "A diod" });
    }
    expect(stored()).toBe(before);
    expect((await edit({ component: "MyDiode", default_footprint: "my_0805" })).data).toMatchObject({ status: "changed", default_footprint: "MY_0805", default_footprint_before: "MY_0603", before: {}, after: {} });
  });

  test("keeps the marks of OpenPCB apart from the tags of the user", async () => {
    const tag = (tags: string[]) => getSharedSqlite().query("UPDATE library_components SET tags_json = ? WHERE name = 'MyDiode'").run(JSON.stringify(tags));
    tag(["diode", "drawn-footprint", "placeholder-footprint"]);
    expect((await edit({ component: "MyDiode", tags: ["fast", "System"] })).data.after.tags).toEqual(["fast", "drawn-footprint", "placeholder-footprint"]);
    // A real footprint became the default: the component no longer waits for one.
    await edit({ component: "MyDiode", add_footprint: twoPads("MY_0805", 2), default_footprint: "MY_0805" });
    expect((await view({ component: "MyDiode" })).tags).toEqual(["fast", "drawn-footprint"]);
  });

  test("tells of pins that stand on pads with other numbers", async () => {
    const remap = (padsOfPin1: string[]) => getSharedSqlite().query("UPDATE library_component_footprints SET pinmap_json = ? WHERE component_id = (SELECT id FROM library_components WHERE name = 'MyDiode')")
      .run(JSON.stringify([...padsOfPin1.map((padNumber) => ({ pinNumber: "1", pinName: "K", padNumber })), { pinNumber: "2", pinName: "A", padNumber: "1" }]));
    remap(["2"]);
    expect((await view({ component: "MyDiode" })).pin_to_pad).toMatchObject([{ pin: "1", pad: "2", at_mm: [0.8, 0] }, { pin: "2", pad: "1", at_mm: [-0.8, 0] }]);
    const added = await edit({ component: "MyDiode", add_footprint: twoPads("MY_0805", 2), dry_run: true });
    expect(added.data.notes[0]).toBe("Every pin is on the pad of MY_0805 with its own number. On MY_0603 it is not: compare both with the datasheet.");
    remap(["1", "2"]);
    expect((await view({ component: "MyDiode" })).pin_to_pad[0]).toMatchObject({ pin: "1", pad: ["1", "2"], pads: 2, others_at_mm: [[0.8, 0]] });
  });

  test("changes all or nothing, and says why not", async () => {
    await edit({ component: "MyDiode", add_footprint: twoPads("MY_0805", 2) });
    const before = stored();
    const refused = async (args: Record<string, unknown>) => {
      const result = await edit(args);
      expect(result.isError).toBe(true);
      expect(stored()).toBe(before);
      return String(result.data.errorMessage);
    };
    expect(await refused({ component: "MyDiode" })).toContain("Say what to change");
    expect(await refused({ component: "MyDiode", name: " " })).toBe("name must be a non-empty string. Nothing was changed.");
    expect(await refused({ component: "MyDiode", add_footprint: twoPads("MY_0805", 2) })).toBe('The component has a footprint "MY_0805" already. default_footprint chooses it; a different one needs a name of its own. Nothing was changed.');
    expect(await refused({ component: "MyDiode", add_footprint: twoPads("my_0805", 2.2) })).toContain('The library has a footprint "my_0805" already, with other pads.');
    expect(await refused({ component: "MyDiod", name: "X" })).toContain("MyDiod");
    expect(await refused({ component: "MyDiode", name: "parity capacitor" })).toContain('another component "parity capacitor"');
    expect(await refused({ component: "MyDiode", description: "New", default_footprint: "SOT-23" })).toContain('The component has no footprint "SOT-23". It has: ');
    // A footprint without pad 2 fits no diode.
    expect(await refused({ component: "MyDiode", description: "New", add_footprint: { name: "ONE", pads: [{ number: "1", at_mm: [0, 0], size_mm: [1, 1] }] } })).toContain("2");
    expect(await refused({ component: "MyDiode", datasheet_url: "file:///etc/passwd" })).toContain("must start with http:// or https://");
    getSharedSqlite().query("UPDATE library_components SET is_builtin = 1 WHERE name = 'MyDiode'").run();
    const builtin = await edit({ component: "MyDiode", name: "Mine" });
    expect(builtin.data.errorMessage).toContain('is built in and cannot be changed. Create a component of your own with library_create_component; it can use the same footprint: {existing:"MY_0603"}');
    expect(await view({ component: "MyDiode" })).toMatchObject({ can_be_edited: false });
  });
});

describe("looking at the library", () => {
  test("shows a component or a footprint with its pads", async () => {
    const seen = await call("library_view_component", { component: "mydiode" });
    expect(seen.data).toMatchObject({ name: "MyDiode", reference_prefix: "D", footprint: { name: "MY_0603", pads: 2, pads_size_mm: [2.2, 0.8] }, pin_to_pad: [{ pin: "1", name: "K", at_mm: [-0.8, 0] }, { pin: "2", name: "A", at_mm: [0.8, 0] }] });
    expect(seen.content.filter((item) => item.type === "image")).toHaveLength(1);
    expect(await view({ footprint: "MY_0603" })).toMatchObject({ footprint: { name: "MY_0603" }, pads: [{ pad: "1", at_mm: [-0.8, 0] }, { pad: "2" }] });
    expect((await view({})).errorMessage).toContain("Give a component or a footprint.");
    expect((await view({ footprint: "MY_06" })).errorMessage).toContain("Near matches: MY_0603");
  });

  test("finds footprints by parts of the name and by the number of pads", async () => {
    const names = async (args: Record<string, unknown>) => (await call("library_search_footprints", args)).data.footprints.map((item: { name: string }) => item.name);
    expect((await names({ query: "0603" })).sort()).toEqual(["C_0603_1608Metric", "MY_0603"]);
    expect(await names({ query: "TSSOP-20" })).toEqual([]);
    expect(await names({ pads: 2 })).toContain("MY_0603");
    expect(await names({ query: "MY", pads: 3 })).toEqual([]);
    // Two pads and a locating hole are two pads.
    await edit({ component: "MyDiode", add_footprint: { ...twoPads("PEGGED", 3), holes: [{ at_mm: [0, 0], drill_mm: 1 }] } });
    expect([await names({ query: "PEGGED", pads: 2 }), await names({ query: "PEGGED", pads: 3 })]).toEqual([["PEGGED"], []]);
    const all = await names({ limit: 100 });
    expect(all).toEqual([...all].sort((a, b) => a.localeCompare(b)));
    expect((await call("library_search_footprints", {})).data.total).toBeGreaterThanOrEqual(2);
  });
});
