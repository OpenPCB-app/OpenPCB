import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MODULE_SDK_TOKENS } from "../../../../../sdks";
import type { LibrarySDK } from "../../../../../sdks/library";
import { getSharedSqlite } from "../../../../../core/backend/db/sqlite-client";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
beforeEach(async () => { client = await mcpTestClient(); });
afterEach(() => client.close());

const library = () => client.domain.ctx.sdk.get<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY)!;
const counts = () => ["components", "symbols", "footprints", "component_footprints"].map((table) =>
  getSharedSqlite().query<{ n: number }, []>(`SELECT count(*) AS n FROM library_${table}`).get()!.n);
const create = (args: Record<string, unknown>) => client.call("library_create_component", args);
const refusal = async (args: Record<string, unknown>) => {
  const before = counts();
  const result = await create(args);
  expect(result.isError).toBe(true);
  expect(counts()).toEqual(before);
  return String(result.data.errorMessage);
};

/** A SOIC-8 land pattern: two rows of four, 1.27 mm pitch, rows 5.4 mm apart, pads 1.5 x 0.6 mm. */
const SOIC8 = { name: "SOIC-8_TEST", body_mm: [3.9, 4.9], pads: [
  { number: "1", at_mm: [-2.7, 1.905], size_mm: [1.5, 0.6], count: 4, step_mm: [0, -1.27] },
  { number: "5", at_mm: [2.7, -1.905], size_mm: [1.5, 0.6], count: 4, step_mm: [0, 1.27] },
] };
const OPAMP = {
  name: "LM358X", description: "Dual op amp, SOIC-8", reference_prefix: "u", manufacturer: "Test Semi", part_number: "LM358XDR", datasheet_url: "https://example.com/lm358x.pdf",
  pins: [
    { number: "1", name: "OUTA", type: "output", group: "A" }, { number: "2", name: "INA-", type: "input", group: "A" }, { number: "3", name: "INA+", type: "input", group: "A" },
    { number: "4", name: "V-", type: "power_in", side: "bottom" }, { number: "5", name: "INB+", type: "input", group: "B" }, { number: "6", name: "INB-", type: "input", group: "B" },
    { number: "7", name: "OUTB", type: "output", group: "B" }, { number: "8", name: "V+", type: "power_in", side: "top" },
  ],
  footprint: SOIC8,
};

describe("library_create_component", () => {
  test("creates a component from a pin list and a land pattern that can be placed at once", async () => {
    const before = counts();
    const tried = await create({ ...OPAMP, dry_run: true });
    // By hand: 5.4 + 1.5 = 6.9 wide, 3 x 1.27 + 0.6 = 4.41 high.
    const facts = { name: "LM358X", pins: 8, footprint: { name: "SOIC-8_TEST", pads: 8, through_hole_pads: 0, pads_size_mm: [6.9, 4.41], pitch_mm: 1.27 } };
    expect(tried.data).toMatchObject({ status: "dry_run", ...facts });
    expect(tried.data.componentId).toBeUndefined();
    expect(counts()).toEqual(before);

    const made = await create({ ...OPAMP, action_id: "create_LM358X_1" });
    expect(made.data).toMatchObject({ status: "created", ...facts });
    expect(made.data.pin_to_pad).toEqual(tried.data.pin_to_pad);
    expect(made.data.pin_to_pad.map((row: { pin: string; at_mm: number[] }) => [row.pin, ...row.at_mm])).toEqual([
      ["1", -2.7, 1.905], ["2", -2.7, 0.635], ["3", -2.7, -0.635], ["4", -2.7, -1.905], ["5", 2.7, -1.905], ["6", 2.7, -0.635], ["7", 2.7, 0.635], ["8", 2.7, 1.905]]);
    expect(made.data.pads_without_pin).toBeUndefined();

    const again = await create({ ...OPAMP, action_id: "create_LM358X_1" });
    expect(again.data).toMatchObject({ status: "already_applied", componentId: made.data.componentId, ...facts });
    expect(counts()).toEqual(before.map((count) => count + 1));
    const reused = await create({ ...OPAMP, name: "LM358Y", action_id: "create_LM358X_1" });
    expect(reused.data).toMatchObject({ errorCode: "OPERATION_IDENTITY_CONFLICT" });

    const detail = (await library().resolveComponentForPlacement(made.data.componentId))!;
    expect(detail.component).toMatchObject({ name: "LM358X", manufacturer: "Test Semi", manufacturerPartNumber: "LM358XDR", datasheetUrl: "https://example.com/lm358x.pdf", isBuiltin: false });
    expect(detail.footprint).toMatchObject({ name: "SOIC-8_TEST", mountType: "smd" });
    // Inputs left, A above B with a gap; outputs right; supplies where they were asked for. All on the 1.27 mm grid.
    const at = Object.fromEntries(detail.symbol.pins.map((pin) => [pin.name, pin.localPositionMm]));
    expect([at["INA-"]!.x, at["INA+"]!.x, at["INB+"]!.x, at["INB-"]!.x]).toEqual(Array(4).fill(at["INA-"]!.x));
    expect([at["INA-"]!.y - at["INA+"]!.y, at["INA+"]!.y - at["INB+"]!.y]).toEqual([2.54, 5.08]);
    expect(at["OUTA"]!.x).toBe(-at["INA-"]!.x);
    expect(at["V+"]!.y).toBeGreaterThan(at["INA-"]!.y);
    expect(at["V-"]!.y).toBeLessThan(at["INB-"]!.y);
    for (const { x, y } of Object.values(at)) for (const value of [x, y]) expect(Math.abs(value / 1.27 - Math.round(value / 1.27))).toBeLessThan(1e-9);

    const designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
    await client.call("designer_use_design", { designId });
    expect((await client.call("designer_place_components", { action_id: "place_LM358X_1", components: [{ componentId: made.data.componentId, quantity: 1 }] })).data.status).toBe("ok");
    const [part] = (await client.domain.designer.getSchematicProjection(designId))!.parts;
    expect(part).toMatchObject({ reference: "U1", propertiesJson: { manufacturerPartNumber: "LM358XDR" } });
    expect((await client.domain.designer.getPcbProjection(designId))!.placements[0]!.footprint.preview!.pads).toHaveLength(8);
  });

  test("shares a footprint of the library, and makes plated holes", async () => {
    const [componentsBefore, symbolsBefore, footprintsBefore] = counts();
    const shared = await create({ name: "MyCap", description: "Cap", reference_prefix: "C", footprint: { existing: "c_0603_1608metric" },
      pins: [{ number: "1", name: "~", type: "passive" }, { number: "2", name: "~", type: "passive" }] });
    expect(shared.data).toMatchObject({ status: "created", footprint: { name: "C_0603_1608Metric", pads: 2 } });
    expect(shared.data.notes).toEqual([expect.stringContaining("taken as it is in the library")]);
    expect(counts().slice(0, 3)).toEqual([componentsBefore! + 1, symbolsBefore! + 1, footprintsBefore!]);

    // 2x3 header, 2.54 mm: odd numbers in one column, even in the other.
    const header = await create({ name: "HDR2x3", description: "Header", reference_prefix: "J", pins: ["1", "2", "3", "4", "5", "6"].map((number) => ({ number, name: number, type: "passive" })),
      footprint: { name: "HDR_2x03", pads: ["1", "2"].map((number, column) => ({ number, at_mm: [column * 2.54, 0], size_mm: [1.7, 1.7], shape: "circle", drill_mm: 1, count: 3, step_mm: [0, -2.54], number_step: 2 })) } });
    expect(header.data).toMatchObject({ status: "created", footprint: { pads: 6, through_hole_pads: 6, pitch_mm: 2.54, pads_size_mm: [4.24, 6.78] } });
    expect(header.data.pin_to_pad[5]).toEqual({ pin: "6", name: "6", type: "passive", at_mm: [2.54, -5.08], size_mm: [1.7, 1.7], drill_mm: 1 });
    expect((await library().resolveComponentForPlacement(header.data.componentId))!.footprint.mountType).toBe("through_hole");
  });

  test("counts pad numbers up with their leading zeros, and says what is drawn without a body", async () => {
    const made = await create({ name: "ZeroPad", description: "x", reference_prefix: "J", pins: ["A08", "A09", "A10"].map((number) => ({ number, name: number, type: "passive" })),
      footprint: { name: "ZERO", pads: [{ number: "A08", at_mm: [0, 0], size_mm: [1, 1], count: 3, step_mm: [2, 0] }] } });
    expect(made.data).toMatchObject({ status: "created", pin_to_pad: [{ pin: "A08", at_mm: [0, 0] }, { pin: "A09", at_mm: [2, 0] }, { pin: "A10", at_mm: [4, 0] }] });
    expect(made.data.notes[0]).toBe("Drawn for you: a silkscreen outline clear of the pads, a dot at pad A08, the courtyard, the printed reference. There is no 3D model.");
  });

  test("makes slots, locating holes and pads that share a pin, prints markings, and shows the part", async () => {
    // A tactile switch: 1 and 2 are two legs each, joined inside; 3 is a shield leg in a slot.
    const SWITCH = { name: "TACT", description: "Switch", reference_prefix: "SW", pins: ["1", "2", "3"].map((number) => ({ number, name: number, type: "passive" })) };
    const leg = { size_mm: [1.2, 1], count: 2, step_mm: [8, 0], number_step: 0 };
    const footprint = { name: "TACT_6x6", body_mm: [6, 6], pads: [{ ...leg, number: "1", at_mm: [-4, 2] }, { ...leg, number: "2", at_mm: [-4, -2] }, { number: "3", at_mm: [0, 0], size_mm: [1, 2.2], shape: "oval", drill_mm: [0.6, 1.8] }],
      holes: [{ at_mm: [2, 0], drill_mm: 0.8 }, { at_mm: [-2, 0], drill_mm: [1, 1.5], rotation_deg: 90 }] };
    const made = await create({ ...SWITCH, footprint });
    expect(made.data).toMatchObject({ status: "created", footprint: { pads: 5, through_hole_pads: 1, holes: [{ at_mm: [2, 0], drill_mm: 0.8 }, { at_mm: [-2, 0], drill_mm: [1, 1.5], rotation_deg: 90 }] },
      pin_to_pad: [{ pin: "1", at_mm: [-4, 2], pads: 2, others_at_mm: [[4, 2]] }, { pin: "2", pads: 2 }, { pin: "3", at_mm: [0, 0], drill_mm: [0.6, 1.8] }] });
    expect(made.data.notes[0]).toContain("Pads that do not touch share the number 1, 2: they are one pin on one net");
    expect(made.data.notes[0]).toContain("OpenPCB draws no airwire between them");
    expect(made.data.notes.join(" ")).toContain("a dot at pad 1, the body on the fabrication layer, the courtyard, the printed reference");
    expect(made.data.notes.join(" ")).toContain("Pad 3 is 0.75 mm from the hole at [-2, 0].");
    const image = made.content.find((item) => item.type === "image") as unknown as { data: string };
    expect(Buffer.from(image.data, "base64").subarray(1, 4).toString()).toBe("PNG");

    const preview = (await library().resolveComponentForPlacement(made.data.componentId))!.footprint.preview!;
    expect([...new Set(preview.graphics.map((graphic) => graphic.layer))].sort()).toEqual(["F.CrtYd", "F.Fab", "F.SilkS"]);
    expect(preview.labels).toMatchObject([{ role: "reference", layer: "F.SilkS" }]);

    const refused = async (change: Record<string, unknown>) => refusal({ ...SWITCH, name: "TACT2", footprint: { ...footprint, name: "TACT2", ...change } });
    expect(await refused({ pads: [...footprint.pads.slice(0, 2), { ...footprint.pads[2], drill_mm: [0.6, 2.2] }] })).toContain("Pad 3");
    expect(await refused({ silkscreen: [[[-3, 3], [3, 3]], [[-4, 0], [-4, 1.4]]] })).toContain("Silkscreen line 2 is 0.025 mm from pad 1 at [-4, 2]. Keep its 0.15 mm wide stroke 0.200 mm away.");
    const own = await create({ ...SWITCH, name: "TACT3", footprint: { ...footprint, name: "TACT3", silkscreen: [[[-3, 3.2], [3, 3.2]]] }, dry_run: true });
    expect(own.data.notes.join(" ")).toContain("Drawn for you: a dot at pad 1,");
  });

  test("reads a library footprint whose pad numbers have spaces around them", async () => {
    await create(OPAMP);
    getSharedSqlite().query(`UPDATE library_footprints SET data_json = replace(data_json, '"number":"8"', '"number":" 8 "') WHERE name = 'SOIC-8_TEST'`).run();
    const shared = await create({ ...OPAMP, name: "LM358Y", footprint: { existing: "SOIC-8_TEST" } });
    expect(shared.data).toMatchObject({ status: "created", footprint: { pads: 8 } });
    expect(shared.data.pin_to_pad[7]).toMatchObject({ pin: "8", at_mm: [2.7, 1.905] });
    expect(shared.data.pads_without_pin).toBeUndefined();
  });

  test("says which pads have no pin", async () => {
    const pads = [...SOIC8.pads, { number: "EP", at_mm: [0, 0], size_mm: [2.4, 3.1] }];
    const made = await create({ ...OPAMP, footprint: { ...SOIC8, pads } });
    expect(made.data).toMatchObject({ status: "created", pads_without_pin: ["EP"] });
    expect(made.data.notes[0]).toContain("exposed pad to ground");
  });

  test("refuses what the datasheet cannot mean, with the pins and pads by name", async () => {
    const pads = (list: unknown[]) => ({ ...OPAMP, footprint: { ...SOIC8, pads: list } });
    const [left, right] = SOIC8.pads;
    expect(await refusal(pads([left]))).toContain("5, 6, 7, 8");
    expect(await refusal({ ...OPAMP, pins: [...OPAMP.pins, { number: "8", name: "NC", type: "no_connect" }] })).toContain("Pins V+ and NC both use number 8");
    expect(await refusal(pads([{ ...left, step_mm: [0, -0.5] }, right]))).toContain("These pads cannot be made: pad 1 and pad 2 overlap; pad 2 and pad 3 overlap; pad 3 and pad 4 overlap.");
    expect(await refusal(pads([{ ...left, drill_mm: 0.6 }, right]))).toContain("Pad 1 is 0.6 mm wide, but its hole is 0.6 mm");
    expect(await refusal(pads([{ number: "EP", at_mm: [0, 0], size_mm: [1, 1], count: 2, step_mm: [2, 0] }]))).toContain("Pad EP cannot be counted up");
    expect(await refusal(pads([{ ...left, count: undefined }, right]))).toContain("Pad 1 has step_mm but no count.");
    expect(await refusal(pads([left, { ...right, number_step: -2 }]))).toContain("Pad 5, counted by -2 for 4 pads, goes below 0.");
    expect(await refusal(pads([{ ...left, shape: "circle" }, right]))).toContain("Pad 1 is a circle, but its size is 1.5 x 0.6 mm.");
    expect(await refusal({ ...OPAMP, datasheet_url: "javascript:alert(1)" })).toContain("must start with http:// or https://");
    // Nanometres in place of millimetres: refused by the schema already.
    await expect(create(pads([{ ...left, at_mm: [-2_700_000, 1.905] }, right])).then((result) => { if (result.isError) throw new Error(JSON.stringify(result.data)); })).rejects.toThrow("must be >= -1000");
    expect(await refusal({ ...OPAMP, footprint: { existing: "C_06" } })).toContain('The library has no footprint "C_06". Near matches: C_0603_1608Metric.');
    expect(await refusal({ ...OPAMP, footprint: { existing: "C_0603_1608Metric" } })).toContain("3, 4, 5, 6, 7, 8");
    expect(await refusal({ ...OPAMP, footprint: { existing: "a", ...SOIC8 } })).toContain("exactly one of existing, package and pads");
    expect(await refusal({ ...OPAMP, reference_prefix: "U1" })).toContain('reference_prefix takes letters only, e.g. "U", not "U1".');
    expect(await refusal({ ...OPAMP, name: "parity capacitor" })).toContain('The library has a component "parity capacitor" already');
  });

  test("names holes and pads of one number by their place", async () => {
    const footprint = (change: Record<string, unknown>) => refusal({ ...OPAMP, footprint: { ...SOIC8, ...change } });
    expect(await footprint({ holes: [{ at_mm: [-2.7, 1.5], drill_mm: 1 }, { at_mm: [0, 0], drill_mm: 1 }, { at_mm: [0.5, 0], drill_mm: 1 }] })).toStartWith(
      "These pads cannot be made: pad 1 and the hole at [-2.7, 1.5] overlap; the hole at [0, 0] and the hole at [0.5, 0] overlap. Nothing");
    // Two legs of one shell may share a pad number, not a drill.
    const legs = (step: number) => [...SOIC8.pads, { number: "SH", at_mm: [0, 0], size_mm: [1.2, 1.2], shape: "circle", drill_mm: 0.8, count: 2, step_mm: [step, 0], number_step: 0 }];
    expect(await footprint({ pads: legs(0.6) })).toStartWith("These pads cannot be made: the drills of pad SH at [0, 0] and pad SH at [0.6, 0] overlap. Nothing");
    expect((await create({ ...OPAMP, footprint: { ...SOIC8, pads: legs(1.1) }, dry_run: true })).data.status).toBe("dry_run");
    expect(await footprint({ pads: [...SOIC8.pads, { number: " ", at_mm: [0, 0], size_mm: [1, 1] }] })).toContain('The pad at [0, 0] has no number.');
  });

  test("lets no two different footprints have one name", async () => {
    await create(OPAMP);
    const wider = { ...SOIC8, name: "soic-8_test", pads: SOIC8.pads.map((pad) => ({ ...pad, size_mm: [1.6, 0.6] })) };
    expect(await refusal({ ...OPAMP, name: "LM358Y", footprint: wider })).toStartWith('The library has a footprint "soic-8_test" already, with other pads. Give this one another name');
    expect((await create({ ...OPAMP, name: "LM358Y" })).data.status).toBe("created");
    expect((await client.call("library_search_footprints", { query: "SOIC-8_TEST" })).data).toMatchObject({ total: 1, footprints: [{ name: "SOIC-8_TEST" }] });
  });

  test("says so when what was asked for would not come about", async () => {
    const refused = (footprint: Record<string, unknown>) => refusal({ ...OPAMP, footprint });
    expect(await refused({ existing: "C_0603_1608Metric", holes: [{ at_mm: [0, 0], drill_mm: 1 }] })).toContain("holes goes with pads only");
    expect(await refused({ package: { family: "chip", size: "0603", density: "nominal" }, name: "MINE" })).toContain("name goes with pads only");
    // Metres in place of millimetres.
    const metres = { name: "TINY", pads: [{ number: "1", at_mm: [-0.0027, 0], size_mm: [0.0015, 0.0006], count: 8, step_mm: [0, 0.00127] }] };
    const tiny = await create({ ...OPAMP, tags: ["Amp", "builtin"], footprint: metres, dry_run: true });
    expect(tiny.data.notes[0]).toBe("Pad 1 is 0.0015 x 0.0006 mm: thinner than the thinnest track of JLCPCB 2-layer, 0.1 mm. Check the unit: all places and sizes are in mm.");
    // 0.6 mm pads at a pitch of 0.65 mm: the board check is silent about pads of one footprint.
    const close = await create({ ...OPAMP, footprint: { name: "CLOSE", pads: [{ number: "1", at_mm: [0, 0], size_mm: [0.6, 1.5], count: 8, step_mm: [0.65, 0] }] }, dry_run: true });
    expect(close.data.notes[0]).toBe("Pads 1 and 2 are 0.05 mm apart: JLCPCB 2-layer needs 0.1 mm. The board check does not report the spacing inside a footprint.");
    const { componentId } = (await create({ ...OPAMP, tags: ["Amp", "builtin"] })).data;
    expect((await library().resolveComponentForPlacement(componentId))!.component.tags).not.toContain("builtin");
  });

  test("symbols too large for the placing grid do not touch, also beside a part that is there", async () => {
    const pins = Array.from({ length: 60 }, (_, index) => ({ number: String(index + 1), name: `P${index + 1}`, type: "passive" }));
    const { componentId } = (await create({ ...OPAMP, name: "MCU60", pins, footprint: { name: "ROW60", pads: [{ number: "1", at_mm: [0, 0], size_mm: [0.6, 1.5], count: 60, step_mm: [1, 0] }] } })).data;
    const designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
    await client.call("designer_use_design", { designId });
    await client.call("designer_place_components", { action_id: "place_MCU_1", components: [{ componentId, quantity: 3 }, { componentId, quantity: 2, rotationDeg: 90 }] });
    await client.call("designer_propose_schematic_edits", { action_id: "place_MCU_2", title: "More", summary: "More", parts: [{ componentId, rotationDeg: 90 }, { componentId }] });
    const { parts, nets } = (await client.domain.designer.getSchematicProjection(designId))!;
    expect(parts).toHaveLength(7);
    const boxes = parts.map((part) => {
      const [xs, ys] = [part.pins.map((pin) => pin.worldPositionNm.x), part.pins.map((pin) => pin.worldPositionNm.y)];
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as const;
    });
    for (const [index, a] of boxes.entries()) for (const b of boxes.slice(index + 1)) expect(a[2] < b[0] || b[2] < a[0] || a[3] < b[1] || b[3] < a[1]).toBe(true);
    expect(nets.filter((net) => net.pinIds.length > 1)).toEqual([]);
  });

  test("passes on why a generated package is not available", async () => {
    const preset = (family: string, size: string) => refusal({ ...OPAMP, footprint: { package: { family, size, density: "nominal" } } });
    expect(await preset("soic", "SOIC-8")).toContain("SOIC presets are unavailable because");
    expect(await preset("dip", "DIP-8")).toContain('There is no package family "dip". There is: chip, sot, soic, qfp, qfn.');
  });

  test("a refused call can be corrected under the same action_id, and without writes the tool is gone", async () => {
    expect((await create({ ...OPAMP, footprint: { ...SOIC8, pads: [SOIC8.pads[0]] }, action_id: "create_LM358X_2" })).isError).toBe(true);
    expect((await create({ ...OPAMP, action_id: "create_LM358X_2" })).data.status).toBe("created");
    const before = counts();
    client.settings.mcpAllowWrites = false;
    await expect(create({ ...OPAMP, name: "Other" })).rejects.toThrow();
    expect(counts()).toEqual(before);
  });
});
