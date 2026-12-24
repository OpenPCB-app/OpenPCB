import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resistanceOhm } from "../../../../../shared/drc/conductor-current";
import { mcpTestClient } from "../../agentkit/mcp-test-client";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";
import { calculateTool } from "./calculate-tool";

type Row = Record<string, any>;
const OZ_MM = 1.378 * 0.0254;

test("the schema is small enough to be sent with every session", () => {
  const { definition } = calculateTool({} as never);
  expect(JSON.stringify(definition.inputSchema).length + definition.description.length).toBeLessThan(5_000);
  expect(definition.effect).toBe("read");
});

describe("without a design", () => {
  let client: Awaited<ReturnType<typeof mcpTestClient>>;
  beforeEach(async () => { client = await mcpTestClient(); });
  afterEach(() => client.close());
  const calculate = async (...calculations: Row[]) => (await client.call("pcb_calculate", { calculations })).data as Row;

  test("calculates what needs no board and says what a board would give", async () => {
    const data = await calculate({ what: "track", current_a: 2, copper_oz: 1, layer: "inner" }, { what: "track", current_a: 2 }, { what: "net_drop", net: "VIN", from: "J1.1", loads_a: { "U1.1": 1 } });
    expect(data).toMatchObject({ ok: true, results: [
      { n: 1, layer: "inner", "IPC-2221": { needs_width_mm: 2.04 }, "IPC-2152": { needs_width_mm: 0.823 }, assumed: ["temp_rise_c: 10, the default of the DRC, no design is selected"] },
      { n: 2, error: "Give copper_oz: no design is selected whose copper weight could count." },
      { n: 3, error: "net_drop needs a design. Call designer_list_designs and pass designId." }] });
    expect(data.summary).toBe("1 of 3 calculated. Calculation 2 (track): Give copper_oz: no design is selected whose copper weight could count.");
    expect(data.formulas["IPC-2221"]).toContain("The older one. On inner layers it is the cautious one");
  });

  test("a design that does not exist is still refused", async () => {
    const { isError, data } = await client.call("pcb_calculate", { designId: "gone", calculations: [{ what: "spacing", voltage_v: 48 }] });
    expect(isError).toBe(true);
    expect(data.errorCode).not.toBe("invalid_arguments");
  });

  test("a track in both standards, and beyond both no number", async () => {
    const { results } = await calculate(
      { what: "track", width_mm: 1, copper_oz: 1, temp_rise_c: 20, length_mm: 100 },
      { what: "track", width_mm: 1, copper_oz: 1, current_a: 3, length_mm: 100, copper_temp_c: 60 },
      { what: "track", current_a: 40, copper_oz: 2 }, { what: "track", current_a: 20, copper_oz: 1, layer: "In1.Cu" }, { what: "track", copper_oz: 1 }, { what: "track", current_a: 6, copper_oz: 0.5, layer: "inner", temp_rise_c: 20 },
      { what: "track", width_mm: 1, copper_oz: 6, layer: "inner", temp_rise_c: 20 });
    expect(results[0]).toMatchObject({ "IPC-2221": { carries_a: 3.24 }, "IPC-2152": { carries_a: 2.95 }, resistance_mohm: 49.3, assumed: ["layer: outer", expect.stringContaining("copper_temp_c: 20")] });
    expect(results[0].drop_mv).toBeUndefined();
    const hot = resistanceOhm(100, OZ_MM, 60);
    expect(results[1]).toMatchObject({ "IPC-2221": { temp_rise_c: 16.8 }, resistance_mohm: Number((hot * 1e3).toPrecision(3)), drop_mv: Number((3 * hot * 1e3).toPrecision(3)), power_mw: Number((9 * hot * 1e3).toPrecision(3)) });
    expect(results[2].error).toBe("No number: 40 A is more than the 35 A that the current formulas cover. Use a zone, several layers, or a thermal simulation.");
    expect(results[3].error).toContain("20 A is more than the 17.5 A that the current formulas cover on inner layers");
    expect(results[4].error).toStartWith("Give width_mm for the current it carries");
    // One standard ends before the other.
    expect(results[5]).toMatchObject({ "IPC-2221": { error: "No number: a width of 12.1 mm is more than the 10 mm that the current formulas cover on inner layers. Use a zone, several layers, or a thermal simulation." }, "IPC-2152": { needs_width_mm: 5.64 } });
    expect(results[6]).toMatchObject({ "IPC-2221": { carries_a: 5.94 }, "IPC-2152": { error: "No number: inner copper of 6 oz is not near the 0.5, 1, 2 and 3 oz of the fit." } });
  });

  test("a careless number costs only its own calculation", async () => {
    const { results } = await calculate({ what: "track", current_a: 1e9, copper_oz: 1 }, { what: "track", width_mm: 2000, copper_mm: 2000 }, { what: "spacing", voltage_v: 12 });
    expect(results.map((row: Row) => row.error)).toEqual([expect.stringContaining("No number: 1000000000 A is more than the 35 A"), expect.stringContaining("No number: "), undefined]);
    const { data } = await client.call("pcb_calculate", { calculations: [{ what: "track", current_a: 1e300, copper_oz: 1 }] });
    expect(data).toMatchObject({ errorCode: "schema_invalid", errorMessage: expect.stringContaining("current_a: must be <= 1000000000") });
  });

  test("the resistance does not end where the current formulas end", async () => {
    const { results } = await calculate({ what: "track", width_mm: 12, copper_oz: 1, current_a: 5, length_mm: 50 });
    // 1.724e-8 ohm m * 50 mm / (12 mm * 0.035 mm)
    expect(results[0]).toMatchObject({ "IPC-2221": { error: expect.stringContaining("12 mm is more than the 10 mm") }, "IPC-2152": { error: expect.any(String) }, resistance_mohm: 2.05, drop_mv: 10.3, power_mw: 51.3 });
  });

  test("refuses a value of a track that would not count", async () => {
    const track = { what: "track", width_mm: 0.3, copper_oz: 1 };
    const { results } = await calculate({ ...track, current_a: 2, temp_rise_c: 10 }, { ...track, current_a: 2, copper_temp_c: 90 });
    expect(results[0].error).toBe("Give two of width_mm, current_a and temp_rise_c. The third is the answer.");
    expect(results[1].error).toBe("Give length_mm too: copper_temp_c counts for the resistance only.");
  });

  test("vias: rounds the number up, and names the plating it took", async () => {
    const { results } = await calculate({ what: "via", drill_mm: 0.3, current_a: 3, length_mm: 1.6, temp_rise_c: 10 }, { what: "via", drill_mm: 0.4, plating_mm: 0.035, length_mm: 1.6, temp_rise_c: 10 });
    expect(results[0]).toMatchObject({ each: { carries_a: 1.47, resistance_mohm: 1.53 }, vias_needed: 3, together: { drop_mv: 1.53, power_mw: 4.6 } });
    expect(results[0].assumed[0]).toContain("0.018, the average that JLCPCB states");
    // KiCad's via panel for the same barrel: 2.9993 A.
    expect(results[1]).toMatchObject({ each: { carries_a: 2.99 }, assumed: [expect.stringContaining("copper_temp_c")] });
    expect(results[1].vias_needed).toBeUndefined();
    const { results: [huge] } = await calculate({ what: "via", drill_mm: 10, plating_mm: 0.1, length_mm: 1.6, temp_rise_c: 20 }, { what: "spacing", voltage_v: 1 });
    expect(huge.error).toStartWith("No number: 85.2 A is more than the 35 A");
  });

  test("impedance: takes a stackup only by name, and names every assumption", async () => {
    const { results, formulas } = await calculate(
      { what: "impedance", stackup: "JLC04161H-7628", target_ohm: 50, cover_mm: 0.02 },
      { what: "impedance", stackup: "JLC04161H-7628", layer: "In2.Cu", width_mm: 0.15, gap_mm: 0.2 },
      { what: "impedance", height_mm: 0.2, width_mm: 0.35, copper_oz: 1 },
      { what: "impedance", stackup: "JLC04161H-7628", er: 4.2, width_mm: 0.35 },
      { what: "impedance", height_mm: 1, far_height_mm: 0.2, er: 4.4, copper_mm: 0.0175, width_mm: 0.2 },
      { what: "impedance", height_mm: 0.2, er: 4.4, copper_oz: 1, width_mm: 5 },
      { what: "impedance", height_mm: 0.2, er: 4.4, copper_oz: 1, width_mm: 0.3, target_ohm: 50 });
    expect(results[0]).toMatchObject({ line: "microstrip", ohm: 50, formula: "covered_microstrip", formula_error_percent: 6, assumed: ["layer: outer", "In1.Cu is a plane without gaps along the track", "the cover counts with the er of the laminate, 4.4"] });
    // The field solution of this pair is 101.7 ohm.
    expect(results[1]).toMatchObject({ line: "stripline", differential_ohm: 104, height_mm: 0.2104, far_height_mm: 1.065, assumed: ["B.Cu and In1.Cu are planes without gaps along the track", "er 4.4 on both sides; the stackup has 4.43 towards the far plane"] });
    expect(results[2].error).toBe("Give er: the relative permittivity of the laminate; take it from the stackup of your fabricator, or name one: JLC04161H-7628.");
    expect(results[3].error).toBe("The stackup gives er. Leave out either those or stackup.");
    expect(results[4]).toMatchObject({ height_mm: 0.2, far_height_mm: 1 });
    expect(results[5].error).toContain("No number: the width is 25 times the height of 0.2 mm, and the formula was checked from 0.1 to 10 times.");
    expect(results[6].error).toBe("Give width_mm for the impedance, or target_ohm for the width.");
    expect(formulas["JLC04161H-7628"]).toContain("read 2026-09-18");
    expect(formulas.stripline_pair).toContain("within 3.3 % of a field solution");
  });

  test("impedance: the layer and its planes must fit together", async () => {
    const line = { what: "impedance", height_mm: 0.2, er: 4.4, copper_mm: 0.0175, width_mm: 0.2 };
    const { results } = await calculate({ ...line, layer: "In1.Cu" }, { ...line, layer: "bottom", far_height_mm: 0.5 }, { ...line, layer: "In1.Cu", cover_mm: 0.3 }, { ...line, layer: "inner", far_height_mm: 0.5 }, { ...line, er: 9.8, cover_mm: 0.02 });
    expect(results[0].error).toBe("In1.Cu is an inner layer, so there is laminate on both sides of its tracks. Give far_height_mm for the plane on the other side, or cover_mm for the laminate there when it has no plane.");
    expect(results[1].error).toBe("bottom is an outer layer, so its tracks have a plane on one side only. Leave out far_height_mm, or name an inner layer.");
    expect(results.slice(2, 4).map((row: Row) => row.formula)).toEqual(["covered_microstrip", "stripline"]);
    expect(results[4].error).toContain("the relative permittivity 9.8 is outside 3 to 5, where the formula was checked. Without cover_mm more shapes are covered, but the result is then too high under a mask.");
  });

  test("spacing and dividers", async () => {
    const { results, formulas } = await calculate({ what: "spacing", voltage_v: 48 }, { what: "divider", high_v: 3.3, tap_v: 0.8, feedback: true, series: "E96", total_ohm: 100_000 }, { what: "divider", high_v: 1, tap_v: 2 });
    expect(results[0]).toMatchObject({ spacing_mm: { outer_bare: 0.6, outer_coated: 0.13, inner: 0.1 } });
    const [best] = results[1].pairs;
    expect(0.8 * (1 + best.top_ohm / best.bottom_ohm)).toBeCloseTo(best.output_v, 3);
    expect(Math.abs(best.error_percent)).toBeLessThan(0.6);
    expect(results[2].error).toBe("tap_v must be lower than high_v, not 2 V of 1 V.");
    expect(formulas.divider).toContain("the tolerance of the resistors comes on top");
  });

  test("says so when a value would not count", async () => {
    const { results } = await calculate({ what: "spacing", voltage_v: 5 }, { what: "track", width_mm: 0.2, copper_oz: 1, temp_rise_c: 10, gap_mm: 0.2 });
    expect(results[1].error).toBe("track does not use gap_mm. It takes layer, current_a, width_mm, length_mm, temp_rise_c, copper_oz, copper_mm, copper_temp_c.");
  });

  test("a call without any number is an error", async () => {
    const { isError, data } = await client.call("pcb_calculate", { calculations: [{ what: "spacing" }] });
    expect(isError).toBe(true);
    expect(data.errorMessage).toBe("Give voltage_v: DC or peak, between the two conductors.");
  });
});

describe("on a board", () => {
  let f: BoardFixture;
  beforeEach(async () => { f = await capacitorBoard(); });
  afterEach(() => f.client.close());
  const calculate = async (...calculations: Row[]) => (await f.client.call("pcb_calculate", { calculations })).data as Row;
  const drop = { what: "net_drop", net: "vin", from: "C1.1", plating_mm: 0.02 };

  test("takes the copper weight and the temperature rise of the board", async () => {
    const track = { what: "track", current_a: 2 };
    expect((await calculate(track)).results[0]).toMatchObject({ "IPC-2221": { needs_width_mm: 0.782 }, assumed: ["layer: outer", "copper: 1 oz = 0.035 mm outside, the default of the DRC, the board sets none", "temp_rise_c: 10, the default of the DRC, the board sets none"] });
    const spacing = { what: "spacing", voltage_v: 100 };
    expect((await calculate(spacing)).results[0].drc_of_this_board).toBe("takes all outer copper as bare");
    await f.dispatch({ type: "pcb_set_design_rules", designRules: { ...(await f.board()).board.designRules, electrical: { copperWeightOz: 2, tempRiseC: 20, outerConductors: "coated" } } });
    expect((await calculate(track)).results[0]).toMatchObject({ assumed: ["layer: outer", "copper: 2 oz = 0.07 mm outside, a rule of this board", "temp_rise_c: 20, a rule of this board"] });
    expect((await calculate(spacing)).results[0].drc_of_this_board).toBe("takes outer copper under the solder mask as coated");
  });

  test("the drop of a net as it is routed", async () => {
    // C1.1 to C2.1 on the top at 0.5 mm; from there through a via, along the bottom at 1 mm, and up again to C3.1.
    const added = await f.client.call("pcb_edit_copper", { tracks: [
      { points: ["C1.1", [-15.8, 4], [-5.8, 4], "C2.1"], width_mm: 0.5 },
      { points: ["C2.1", [-5.8, -4]], width_mm: 0.5 }, { points: [[-5.8, -4], [4.2, -4]], net: "VIN", layer: "bottom", width_mm: 1 }, { points: [[4.2, -4], "C3.1"], width_mm: 0.5 }],
      vias: [{ x_mm: -5.8, y_mm: -4, net: "VIN", drill_mm: 0.4 }, { x_mm: 4.2, y_mm: -4, net: "VIN", drill_mm: 0.4 }] });
    expect(added.data).toMatchObject({ status: "applied" });
    const before = await f.board();
    const { results, formulas } = await calculate({ ...drop, loads_a: { "C2.1": 1, "C3.1": 0.5 } }, { ...drop, loads_a: { "C4.1": 1 } }, { ...drop, loads_a: { "C2.2": 1 } });
    const [row] = results;
    expect(row.loads.map((load: Row) => load.pad)).toEqual(["C3.1", "C2.1"]);
    // Between the pads: what the largest pieces say must add up to Ohm's law with the board's 1 oz.
    const [first] = row.largest_drops;
    expect(first).toMatchObject({ layer: "F.Cu", width_mm: 0.5, current_a: 1.5 });
    expect(first.drop_mv).toBeCloseTo(1.5e3 * resistanceOhm(first.length_mm, 0.5 * OZ_MM, 20), 0);
    expect(row.loads[1].drop_mv).toBeCloseTo(first.drop_mv, 1);
    expect(row.power_mw).toBeCloseTo(row.loads[1].drop_mv * 1 + row.loads[0].drop_mv * 0.5, 1);
    expect(row.zones).toBeUndefined();
    expect(results[1].error).toBe("No copper joins C1.1 to C4.1 yet. Route VIN first.");
    expect(results[2].error).toBe("C2.2 is on GND, not on VIN.");
    expect(formulas.net_drop).toContain("Only this net");
    expect(await f.board()).toEqual(before);
  });

  test("a second track beside the first takes its share", async () => {
    const one = { points: ["C1.1", [-15.8, 4], [-5.8, 4], "C2.1"], width_mm: 0.5 };
    await f.client.call("pcb_edit_copper", { tracks: [one] });
    const load = { ...drop, loads_a: { "C2.1": 1 } };
    const single = (await calculate(load)).results[0].loads[0].drop_mv;
    await f.client.call("pcb_edit_copper", { tracks: [{ ...one, points: ["C1.1", [-15.8, -4], [-5.8, -4], "C2.1"] }] });
    expect((await calculate(load)).results[0].loads[0].drop_mv / single).toBeCloseTo(0.5, 2);
  });

  test("a track that was laid twice is one conductor", async () => {
    const one = { points: ["C1.1", [-15.8, 4], [-5.8, 4], "C2.1"], width_mm: 0.5 };
    const load = { ...drop, loads_a: { "C2.1": 1 } };
    await f.client.call("pcb_edit_copper", { tracks: [one] });
    const single = (await calculate(load)).results[0];
    await f.client.call("pcb_edit_copper", { tracks: [one] });
    expect((await f.board()).traces).toHaveLength(2);
    expect((await calculate(load)).results[0]).toEqual(single);
    // A track to C3.1 over the first one: up to the corner above C2.1 both currents share one conductor.
    await f.client.call("pcb_edit_copper", { tracks: [{ points: ["C1.1", [-15.8, 4], [4.2, 4], "C3.1"], width_mm: 0.5 }] });
    const [far, near] = (await calculate({ ...drop, loads_a: { "C2.1": 1, "C3.1": 1 } })).results[0].loads;
    const mv = (lengthMm: number) => 1e3 * resistanceOhm(lengthMm, 0.5 * OZ_MM, 20);
    const stub = (single.largest_drops[0].length_mm - 10) / 2;
    expect(far).toMatchObject({ pad: "C3.1", drop_mv: expect.closeTo(2 * mv(stub + 10) + mv(10 + stub), 0) });
    expect(near).toMatchObject({ pad: "C2.1", drop_mv: expect.closeTo(2 * mv(stub + 10) + mv(stub), 0) });
    // No via on this net, so nothing is assumed about one.
    expect(single.assumed).toEqual([expect.stringContaining("copper_temp_c: 20"), "copper: 1 oz (the default of the DRC, the board sets none) on F.Cu"]);
  });

  test("a zone and a via that ends inside count, and the zone is named", async () => {
    await f.dispatch({ type: "pcb_set_board_settings", layerCount: 4 });
    await f.client.call("pcb_edit_areas", { zones: [{ net: "VIN", layers: ["In2.Cu"], area: { x1_mm: -8, y1_mm: 3, x2_mm: 8, y2_mm: 8 } }] });
    const added = await f.client.call("pcb_edit_copper", { tracks: [{ points: ["C2.1", [-5.8, 5]], width_mm: 0.5 }, { points: [[4.2, 5], "C3.1"], width_mm: 0.5 }],
      vias: [{ net: "VIN", x_mm: -5.8, y_mm: 5 }, { net: "VIN", x_mm: 4.2, y_mm: 5 }] });
    expect(added.data).toMatchObject({ status: "applied" });
    const net = { ...drop, from: "C2.1", loads_a: { "C3.1": 1 } };
    const { results } = await calculate(net, { ...net, plating_mm: 2 });
    expect(results[0].zones).toContain("Zones count as 0 ohm here");
    expect(results[0].assumed).toContain("copper layers at even distances, for vias that end inside");
    // Both vias carry the current from the top to In2.Cu: two of the three gaps between four layers.
    const { drillMm } = (await f.board()).vias[0]!;
    const barrel = (plating: number) => resistanceOhm(1.6, Math.PI * plating * (drillMm + plating), 20) * 1e3;
    const barrels = 2 * (2 / 3) * (barrel(0.02) - barrel(2));
    expect(results[0].loads[0].drop_mv - results[1].loads[0].drop_mv).toBeCloseTo(barrels, 1);
  });

  test("the largest call fits into one result", async () => {
    await f.client.call("pcb_edit_copper", { tracks: [{ points: ["C1.1", [-15.8, 4], [14.2, 4], "C4.1"], width_mm: 0.5 }, { points: ["C2.1", [-5.8, 4]], width_mm: 0.5 }, { points: ["C3.1", [4.2, 4]], width_mm: 0.5 }] });
    const reply = await calculate(...Array.from({ length: 16 }, () => ({ what: "net_drop", net: "VIN", from: "C1.1", loads_a: { "C2.1": 1, "C3.1": 1, "C4.1": 1 } })));
    expect(reply.truncated).toBe(false);
    expect(reply.results[15].loads).toHaveLength(3);
    expect(JSON.stringify(reply).length).toBeLessThan(20_000);
  });
});
