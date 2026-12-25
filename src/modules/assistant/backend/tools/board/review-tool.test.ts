import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { board, freeHole, pad, placement, projection, ratsSeg, trace, via } from "../../../../../core/backend/tests/helpers/drc-fixtures";
import type { DesignerPcbProjection, DesignerSchematicProjection } from "../../../../../sdks/designer";
import { mcpTestClient } from "../../agentkit/mcp-test-client";
import { BoardModel } from "./board-model";
import { ReviewBoard, type ReviewRequest } from "./review-board";
import { straightTreeMm } from "./review-routing";
import { reviewLayout, reviewTool } from "./review-tool";

// Every test over the endpoint sets up its own database, which takes longer than the default 5 s on a busy machine.
setDefaultTimeout(30_000);

type Check = Parameters<typeof reviewLayout>[1][number];
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test reads whatever the review answered
type Row = Record<string, any>;
type Pins = Record<string, [net: string, type?: string]>;

const NETS = { gnd: "GND", v33: "+3V3", vin: "VIN", sig: "SIG", sig2: "SIG2", dp: "USB_DP", dn: "USB_DN" };
/** 60 x 40 mm around the origin. */
const OUTLINE = { kind: "rect", widthMm: 60, heightMm: 40, centerMm: { x: 0, y: 0 } } as const;

/** A board with a schematic that types the pins as given: {"U1": {"1": ["v33", "power_in"]}}. */
function make(parts: Partial<DesignerPcbProjection>, pins: Record<string, Pins> = {}, request: Partial<ReviewRequest> = {}): ReviewBoard {
  const padNets = Object.fromEntries(Object.entries(pins).flatMap(([ref, list]) => Object.entries(list).map(([number, [net]]) => [`${ref}|${number}`, net])));
  const pcb = projection({ board: board({ outline: OUTLINE }), netNames: NETS, padNets, ...parts });
  const schematic = { designId: "d1", revision: 1, primitives: [], nets: [], parts: Object.entries(pins).map(([ref, list]) => ({ id: ref, reference: ref, propertiesJson: {},
    pins: Object.entries(list).map(([number, [, type]]) => ({ id: `${ref}-${number}`, number, name: number, electricalType: type ?? "passive" })) })) };
  return new ReviewBoard(new BoardModel(pcb, {}), schematic as unknown as DesignerSchematicProjection, { currentsA: new Map(), temperatureRiseC: null, limits: {}, ...request });
}

async function run(review: ReviewBoard, check: Check, rows = 5) {
  const report = await reviewLayout(review, [check], rows);
  return { ...report, findings: report.findings as Row[], measured: report.measured as Record<string, Row[]>, lookedAt: report.checks[check]!.looked_at,
    of: (what: string) => (report.findings as Row[]).filter((row) => row.what === what) };
}

const zone = (id: string, layer: string, netId: string, [x0, y0, x1, y1]: [number, number, number, number]) => ({ id, name: null, enabled: true, lockedAt: null, layer, netId, netName: null, priority: 0,
  region: { kind: "polygon", pointsMm: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] } }) as unknown as DesignerPcbProjection["zones"][number];
/** Two 1 x 1 mm pads, centres 2 mm apart. */
const two = [pad("1", { x: -1, y: 0 }, 1, 1), pad("2", { x: 1, y: 0 }, 1, 1)];
const one = [pad("1", { x: 0, y: 0 }, 1, 1)];

describe("layout review: numbers worked out by hand", () => {
  test("the straight tree joins every pad once", () => {
    const at = (name: string, x: number, y: number) => ({ name, centerMm: { x, y } }) as never;
    expect(straightTreeMm([at("U1.1", 0, 0), at("U2.1", 3, 4), at("U3.1", 3, 0)])).toBe(3 + 4);
    // A second shape of U1.1 next to U2.1 joins it over 1 mm instead of 4, in any order.
    const shapes = [at("U1.1", 0, 0), at("U2.1", 3, 4), at("U3.1", 3, 0), at("U1.1", 3, 5)];
    expect(straightTreeMm(shapes)).toBe(3 + 1);
    expect(straightTreeMm(shapes.reverse())).toBe(3 + 1);
  });

  test("decoupling: distance to the nearest capacitor and its ground via, and a pin without one", async () => {
    const pins = { U1: { "1": ["v33", "power_in"], "2": ["gnd", "power_in"], "3": ["vin", "power_in"] }, C1: { "1": ["v33"], "2": ["gnd"] }, C2: { "1": ["v33"], "2": ["gnd"] } } satisfies Record<string, Pins>;
    const parts = {
      placements: [placement("U1", { pads: [pad("1", { x: -2, y: 0 }, 1, 0.5), pad("2", { x: 2, y: 0 }, 1, 0.5), pad("3", { x: 0, y: 2 }, 0.5, 1)] }),
        placement("C1", { positionMm: { x: -5, y: 0 }, rotationDeg: 180, pads: two }), placement("C2", { positionMm: { x: -20, y: 0 }, pads: two })],
      traces: [trace("t1", "v33", [[-2, 0], [-4, 0]])],
      vias: [via("v1", { netId: "gnd", center: { x: -8, y: 0 }, diameterMm: 0.6, drillMm: 0.3 })],
    };
    const report = await run(make(parts, pins), "decoupling");
    expect(report.lookedAt).toEqual({ chips: 1, supply_pins: 2, capacitors_to_ground: 2 });
    // U1.1 ends at x -2.5 and C1.1 starts at -3.5, for the pads and for the track between them; C1.2 ends at -6.5 and the via starts at -7.7.
    expect(report.measured.nearest_capacitor).toEqual([{ pin: "U1.1", net: "+3V3", capacitor: "C1.1", gap_mm: 1, at_mm: [-2, 0], track_mm: 1, ground_via_mm: 1.2 }]);
    expect(report.findings).toMatchObject([{ what: "supply_pin_without_capacitor", part: "U1", pins: ["U1.3 (VIN)"], at_mm: [0, 2], limit: "no limit set" }]);

    expect((await run(make(parts, pins, { limits: { capacitor_mm: 0.9 } }), "decoupling")).of("capacitor_too_far")).toMatchObject([{ gap_mm: 1, limit: 0.9, limit_from: "limits.capacitor_mm" }]);
    expect((await run(make(parts, pins, { limits: { capacitor_mm: 1.1 } }), "decoupling")).of("capacitor_too_far")).toEqual([]);
  });

  test("reference planes: length over a slot, its cause, and zones in pieces", async () => {
    const track = trace("t1", "sig", [[-10, 0], [10, 0]]);
    // Two ground zones 6 mm apart below a 20 mm track.
    const slot = make({ traces: [track], zones: [zone("left", "B.Cu", "gnd", [-25, -15, -3, 15]), zone("right", "B.Cu", "gnd", [3, -15, 25, 15])] });
    const split = await run(slot, "reference_planes");
    expect(split.of("track_over_gap_in_plane")).toMatchObject([{ net: "SIG", layer: "F.Cu", plane_layer: "B.Cu", at_mm: [0, 0], of_track_mm: 20, gaps: 1, cause: "the plane ends here", limit: "no limit set" }]);
    // The fill rounds its outline to a grid of 0.0001 mm.
    expect(split.findings[0]!.longest_gap_mm).toBeCloseTo(6, 3);
    expect(split.lookedAt).toEqual({ nets_with_tracks: 1, tracks: 1, zones: 2 });

    // One zone, cut from edge to edge by a 0.2 mm track. The halo includes
    // two arc tolerances and one output grid step (pour contract §3).
    const halo = 0.5 + 2 * 0.002 + 0.0001;
    const halves = { traces: [track, trace("t2", "sig2", [[2, -16], [2, 16]], { layer: "B.Cu" })], zones: [zone("whole", "B.Cu", "gnd", [-25, -15, 25, 15])] };
    const cut = await run(make({ ...halves, vias: [via("v1", { netId: "gnd", center: { x: -20, y: 10 } }), via("v2", { netId: "gnd", center: { x: 20, y: 10 } })] }), "reference_planes");
    const [gap] = cut.of("track_over_gap_in_plane");
    expect(gap).toMatchObject({ net: "SIG", at_mm: [2, 0], cause: "cut by SIG2" });
    expect(gap!.longest_gap_mm).toBeCloseTo(0.2 + 2 * halo, 3);
    expect(cut.of("zone_in_pieces")).toMatchObject([{ net: "GND", layer: "B.Cu", zone_id: "whole", pieces: 2, joined: "no: 2 separate parts", other_tracks_on_layer: ["SIG2 32 mm"] }]);
    // Without the vias both pieces are dead copper, which is not the same as a ground net in two parts.
    const [dead] = (await run(make(halves), "reference_planes")).of("zone_in_pieces");
    expect(dead).toMatchObject({ pieces: 2, pieces_that_touch_nothing: 2 });
    expect(dead).not.toHaveProperty("joined");
    expect(cut.of("no_plane_next_to_layer")).toMatchObject([{ layer: "B.Cu", track_mm: 32, nets: 1 }]);

    // The clearance hole around one via is no gap, also when the board edge has a smaller clearance than the zones.
    const rules = board().designRules;
    const near = board({ outline: OUTLINE, designRules: { ...rules, clearance: { ...rules.clearance, copperToBoardEdgeMm: 0.2 } } });
    const hole = await run(make({ board: near, traces: [track], vias: [via("v1", { netId: "sig2", center: { x: 0, y: 0.6 } })], zones: [zone("whole", "B.Cu", "gnd", [-25, -15, 25, 15])] }), "reference_planes");
    expect(hole.findings).toEqual([]);
    // The track cuts the clearance disc 0.6 mm from its centre. Bound
    // the chord between the ideal circle and its circumscribed polygon.
    const chord = (r: number) => 2 * Math.sqrt(r ** 2 - 0.6 ** 2);
    const length = Number(hole.checks.reference_planes!.how.match(/Left out: .* ([\d.]+) mm in all/)?.[1]);
    expect(length).toBeGreaterThanOrEqual(chord(0.4 + halo) - 0.0001);
    expect(length).toBeLessThanOrEqual(chord(0.4 + halo + 0.002) + 0.0001);
  });

  test("reference planes: a slot narrower than the track still cuts the plane", async () => {
    const plane = (x0: number, x1: number, y0 = -15) => zone(`z${x0}${y0}`, "B.Cu", "gnd", [x0, y0, x1, 15]);
    const over = async (points: Array<[number, number]>, widthMm: number, zones: DesignerPcbProjection["zones"]) =>
      (await run(make({ traces: [trace("t1", "sig", points, { widthMm })], zones }), "reference_planes")).of("track_over_gap_in_plane").map((row) => row.longest_gap_mm as number);
    const straight: Array<[number, number]> = [[-10, 0], [10, 0]];
    const [across] = await over(straight, 2.9, [plane(-25, -1), plane(1, 25)]);
    expect(across).toBeCloseTo(2, 3);
    // At 45 degrees a slot of 1 mm is sqrt(2) mm long.
    const [slanted] = await over([[-7, -7], [7, 7]], 2.9, [plane(-25, -0.5), plane(0.5, 25)]);
    expect(slanted).toBeCloseTo(Math.SQRT2, 3);
    // Zones drawn edge to edge are one plane, and a slot that ends below the track leaves a way past it.
    expect(await over(straight, 2.9, [plane(-25, 0), plane(0, 25)])).toEqual([]);
    expect(await over(straight, 2, [plane(-25, -0.5), plane(0.5, 25), plane(-1, 1, 0.2)])).toEqual([]);
  });

  test("routing: detour, open end, stub, width and the way back at a layer change", async () => {
    const pins = { R1: { "1": ["sig"] }, R2: { "1": ["sig"] } } satisfies Record<string, Pins>;
    const placements = [placement("R1", { pads: one }), placement("R2", { positionMm: { x: 10, y: 0 }, pads: one })];
    // 5 up, 10 across, 5 down for 10 mm of straight distance; the change of layer is 3 mm from the ground via.
    const parts = { placements, traces: [trace("t1", "sig", [[0, 0], [0, 5], [5, 5]]), trace("t2", "sig", [[5, 5], [10, 5]], { layer: "B.Cu" }), trace("t3", "sig", [[10, 5], [10, 0]], { widthMm: 0.3 })],
      vias: [via("v1", { netId: "sig", center: { x: 5, y: 5 } }), via("v2", { netId: "sig", center: { x: 10, y: 5 } }), via("v3", { netId: "gnd", center: { x: 5, y: 8 } })] };
    const report = await run(make(parts, pins, { limits: { detour_ratio: 1.5, return_via_mm: 4 } }), "routing");
    expect(report.lookedAt).toEqual({ nets_with_tracks: 1, tracks: 3, vias: 3, signal_layer_changes: 2, nets_left_out_of_detour: 0 });
    expect(report.of("detour_too_long")).toMatchObject([{ net: "SIG", routed_mm: 20, straight_mm: 10, detour_ratio: 2, vias: 2, limit: 1.5, limit_from: "limits.detour_ratio" }]);
    // Of the two changes the one at (10, 5) is further away: hypot(5, 3).
    expect(report.of("layer_change_without_ground_via")).toMatchObject([{ net: "SIG", at_mm: [10, 5], nearest_ground_via_mm: 5.831, layer_changes: 2 }]);
    expect(report.measured.width_changes).toEqual([{ net: "SIG", mm_by_width: { "0.2": 15, "0.3": 5 }, class_width_mm: 0.25 }]);
    expect(report.of("narrower_than_net_class")).toMatchObject([{ net: "SIG", width_mm: 0.2, narrow_length_mm: 15, limit_mm: 0.25, limit_from: "net class Default" }]);
    expect(report.of("track_ends_nowhere")).toEqual([]);

    const straight = trace("t1", "sig", [[0, 0], [10, 0]], { widthMm: 0.25 });
    const branch = trace("t2", "sig", [[4, 0], [4, 3]], { widthMm: 0.25 });
    const loose = await run(make({ placements, traces: [straight, branch] }, pins), "routing");
    expect(loose.findings).toMatchObject([{ what: "track_ends_nowhere", net: "SIG", at_mm: [4, 3], track_id: "t2", track_mm: 3 }]);
    // From the edge of the via (radius 0.4 mm) down to the straight track.
    const stub = await run(make({ placements, traces: [straight, branch], vias: [via("v1", { netId: "sig", center: { x: 4, y: 3 } })] }, pins), "routing");
    expect(stub.of("copper_stub")).toMatchObject([{ net: "SIG", track_id: "t2", measured_mm: 2.6, limit: "no limit set" }]);
  });

  test("current: the narrowest track against IPC-2221, and vias side by side", async () => {
    const pins = { J1: { "1": ["vin"] }, U1: { "1": ["vin", "power_in"] } } satisfies Record<string, Pins>;
    const placements = [placement("J1", { positionMm: { x: -10, y: 0 }, pads: one }), placement("U1", { positionMm: { x: 10, y: 0 }, pads: one })];
    const parts = { placements, traces: [trace("wide", "vin", [[-10, 0], [0, 0]], { widthMm: 1.5 }), trace("neck", "vin", [[0, 0], [4, 0]], { widthMm: 0.5 }), trace("back", "vin", [[4, 0], [10, 0]], { widthMm: 1.5 })] };
    const report = await run(make(parts, pins, { currentsA: new Map([["vin", 2.5]]) }), "current");
    // (2.5 / (0.048 * 10^0.44))^(1/0.725) = 57.67 square mil; / 1.378 mil of copper = 41.85 mil = 1.063 mm.
    expect(report.of("track_too_narrow_for_current")).toMatchObject([{ net: "VIN", current_a: 2.5, layer: "F.Cu", at_mm: [2, 0], width_mm: 0.5, length_mm: 4, limit_from: "IPC-2221 for 2.5 A and 10 C rise" }]);
    expect(report.of("track_too_narrow_for_current")[0]!.limit_mm).toBeCloseTo(1.063, 3);
    expect(report.checks.current!.how).toContain("copper outside 1 oz (default of the DRC, the board sets none), inside 1 oz (default");

    // A board of 2 oz needs half the width: 0.5315 mm.
    const thick = make({ ...parts, board: { ...board({ outline: OUTLINE }), designRules: { ...board().designRules, electrical: { copperWeightOz: 2 } as never } } }, pins, { currentsA: new Map([["vin", 2.5]]) });
    const heavy = await run(thick, "current");
    expect(heavy.of("track_too_narrow_for_current")[0]!.limit_mm).toBeCloseTo(0.5315, 3);
    // The outer weight says nothing about the inner layers.
    expect(heavy.checks.current!.how).toContain("copper outside 2 oz (board rule), inside 1 oz (default");

    const layers = { placements, traces: [trace("a", "vin", [[-10, 0], [1, 0]], { widthMm: 1.5 }), trace("b", "vin", [[-1, 0], [9, 0]], { widthMm: 1.5, layer: "B.Cu" }), trace("c", "vin", [[9, 0], [10, 0]], { widthMm: 1.5 })],
      vias: [via("v1", { netId: "vin", center: { x: -1, y: 0 } }), via("v2", { netId: "vin", center: { x: 1, y: 0 } }), via("v3", { netId: "vin", center: { x: 9, y: 0 } })] };
    const changed = await run(make(layers, pins, { currentsA: new Map([["vin", 2.5]]) }), "current");
    expect(changed.findings).toEqual([]);
    expect(changed.measured.current_path).toMatchObject([{ net: "VIN", narrowest_mm: 1.5, fewest_parallel_vias: 1, vias_at_mm: [9, 0], via_drills_mm: [0.4], a_per_via: 2.5, via_limit: "no limit set" }]);
    expect((await run(make(layers, pins), "current")).checks.current!.how).toStartWith("Not measured: give currents_a, e.g. {\"VIN\": 2.5}.");
  });

  test("current: a copper weight the formula cannot use stops this check only, and tracks side by side are judged one by one", async () => {
    const pins = { J1: { "1": ["vin"] }, U1: { "1": ["vin", "power_in"] } } satisfies Record<string, Pins>;
    const placements = [placement("J1", { positionMm: { x: -10, y: 0 }, pads: one }), placement("U1", { positionMm: { x: 10, y: 0 }, pads: one })];
    const parts = { placements, traces: [trace("a", "vin", [[-10, 0], [10, 0]], { widthMm: 0.6 }), trace("b", "vin", [[-10, 0], [-10, 3], [10, 3], [10, 0]], { widthMm: 0.6 })] };
    const both = await run(make(parts, pins, { currentsA: new Map([["vin", 2.5]]) }), "current");
    expect(both.of("track_too_narrow_for_current")).toHaveLength(1);
    expect(both.checks.current!.how).toContain("Tracks side by side are not added up.");
    const broken = { ...board({ outline: OUTLINE }), designRules: { ...board().designRules, electrical: { copperWeightOz: 1e300 } as never } };
    const none = await run(make({ ...parts, board: broken }, pins, { currentsA: new Map([["vin", 2.5]]) }), "current");
    expect(none.lookedAt).toEqual({ nets_with_a_given_current: 0 });
    expect(none.checks.current!.how).toStartWith("Not measured: the board rule copperWeightOz is 1e+300");
  });

  test("turned and bottom-side parts, a socketed chip, and split grounds", async () => {
    const drill = { shape: "circle", drillDiameterMm: 0.8 } as const;
    const placements = [placement("U1", { positionMm: { x: 5, y: 5 }, rotationDeg: 90, layer: "B.Cu", pads: [pad("1", { x: -2, y: 1 }, 1, 0.5), pad("2", { x: 2, y: 1 }, 1, 0.5), pad("3", { x: 1, y: 0 }, 3, 2)] }),
      placement("C1", { rotationDeg: 45, pads: [pad("1", { x: 0, y: 0 }, 1.6, 1.6, drill), pad("2", { x: 2.5, y: 0 }, 1.6, 1.6, drill)] })];
    const pins = { U1: { "1": ["v33", "power_in"], "2": ["gnd", "power_in"], "3": ["gnd"] }, C1: { "1": ["v33"], "2": ["gnd"] } } satisfies Record<string, Pins>;
    // U1.1 lies at (4, 7) and is 0.5 wide and 1 high after the turn: its corner (3.75, 6.5) is hypot(3.75, 6.5) = 7.5042 from C1.1 with radius 0.8.
    const turned = make({ placements, vias: [via("v1", { netId: "gnd", center: { x: 5, y: 6 } })] }, pins);
    expect((await run(turned, "decoupling")).measured.nearest_capacitor).toMatchObject([{ pin: "U1.1", capacitor: "C1.1", gap_mm: 6.7042, at_mm: [4, 7], capacitor_side: "top", ground_via_mm: 0 }]);
    // U1.3 is 2 x 3 mm around (5, 4) on the bottom, so the via at y 6 (radius 0.4) is 0.1 mm beside it.
    expect((await run(turned, "thermal")).measured.exposed_pads).toMatchObject([{ pad: "U1.3", at_mm: [5, 4], vias_in_pad: 0, vias_beside: 1 }]);

    const socket = placement("U7", { pads: two });
    const chip = { ...socket, footprint: { ...socket.footprint, name: "DIP-8_W7.62mm_Socket" } } as typeof socket;
    const nets = { netNames: { ...NETS, agnd: "AGND" } };
    const cap = placement("C1", { positionMm: { x: 5, y: 0 }, pads: two });
    const split = await run(make({ ...nets, placements: [chip, cap], vias: [via("v1", { netId: "gnd", center: { x: 6, y: 3 } })] }, { U7: { "1": ["v33", "power_in"], "2": ["agnd", "power_in"] }, C1: { "1": ["v33"], "2": ["agnd"] } }), "decoupling");
    expect(split.lookedAt).toEqual({ chips: 1, supply_pins: 1, capacitors_to_ground: 1 });
    expect(split.measured.nearest_capacitor).toMatchObject([{ pin: "U7.1", ground_via_mm: "no via on its net" }]);
  });

  test("ground and supply nets by name", () => {
    const names = { ground: ["GND", "AGND", "GNDA", "PGND1", "GND_PWR", "/power/GND", "VSS", "VSSA", "AVSS", "0V", "GROUND", "Earth"], supply: ["VCC", "+3V3", "3.3V", "AVDD", "VDDIO", "VDDA", "VBUS_5V", "-12V", "5V0", "VEE", "V-", "V+", "VCC-", "VNEG"], other: ["LEGEND", "VREF", "VSYNC", "3V3_EN", "RESET", "VOL-"] };
    const review = make({ netNames: Object.fromEntries(Object.values(names).flat().map((name) => [name, name])) });
    expect([...review.groundNets]).toEqual(names.ground);
    expect([...review.supplyNets]).toEqual(names.supply);
  });

  test("a value equal to the limit is within it, as the row shows it", async () => {
    // hypot(2, 4) = 4.472136 is shown as 4.4721.
    const pins = { R1: { "1": ["sig"] }, R2: { "1": ["sig"] } } satisfies Record<string, Pins>;
    const parts = { placements: [placement("R1", { pads: one }), placement("R2", { positionMm: { x: 3, y: 0 }, pads: one })], traces: [trace("a", "sig", [[0, 0], [2, 0]]), trace("b", "sig", [[2, 0], [3, 0]], { layer: "B.Cu" })],
      vias: [via("v1", { netId: "sig", center: { x: 2, y: 0 } }), via("v2", { netId: "gnd", center: { x: 4, y: 4 } })] };
    const within = async (return_via_mm: number) => (await run(make(parts, pins, { limits: { return_via_mm } }), "routing")).of("layer_change_without_ground_via").length;
    expect(await within(4.4721)).toBe(0);
    expect(await within(4.472)).toBe(1);
  });

  test("pairs and length groups against the limits of the board", async () => {
    const ends = (id: string, y: number, length: number) => [placement(`${id}a`, { positionMm: { x: 0, y }, pads: [pad("1", { x: 0, y: 0 }, 0.2, 0.2)] }), placement(`${id}b`, { positionMm: { x: length, y }, pads: [pad("1", { x: 0, y: 0 }, 0.2, 0.2)] })];
    const placements = [...ends("P", 0, 20), ...ends("N", 0.4, 21.2), ...ends("S", 5, 10), ...ends("T", 8, 14)];
    const pins = { Pa: { "1": ["dp"] }, Pb: { "1": ["dp"] }, Na: { "1": ["dn"] }, Nb: { "1": ["dn"] }, Sa: { "1": ["sig"] }, Sb: { "1": ["sig"] }, Ta: { "1": ["sig2"] }, Tb: { "1": ["sig2"] } } satisfies Record<string, Pins>;
    const traces = [trace("p", "dp", [[0, 0], [20, 0]]), trace("n", "dn", [[0, 0.4], [21.2, 0.4]]), trace("s", "sig", [[0, 5], [10, 5]]), trace("t", "sig2", [[0, 8], [14, 8]])];
    const settings = (gapMm: number) => board({ outline: OUTLINE, diffPairs: [{ id: "u", name: "USB", pNetId: "dp", nNetId: "dn", gapMm }],
      lengthMatchGroups: [{ id: "g", name: "BUS", netIds: ["sig", "sig2"], target: { kind: "longest" }, toleranceMm: 3 }] });
    const report = await run(make({ board: settings(0.2), placements, traces }, pins), "pairs_and_groups");
    expect(report.lookedAt).toEqual({ pairs: 1, length_groups: 1 });
    // 21.2 - 20 = 1.2 mm; the pair sets no limit, so the default of the DRC (0.5 mm) counts.
    expect(report.of("pair_length_difference")).toMatchObject([{ pair: "USB", nets: ["USB_DP", "USB_DN"], measured_mm: 1.2, limit_mm: 0.5, limit_from: "default of the DRC, pair USB sets none" }]);
    // Centrelines 0.4 mm apart, 0.2 mm wide: the gap is the 0.2 mm that the pair asks for. Lengths leave out the 0.1 mm inside each pad.
    expect(report.measured.pairs).toMatchObject([{ pair: "USB", length_mm: [19.8, 21], difference_mm: 1.2, target_gap_mm: 0.2, smallest_gap_mm: 0.2, off_target_mm: 0, gap_changes: 0 }]);
    expect(report.of("length_group_out_of_range")).toMatchObject([{ group: "BUS", net: "SIG", measured_mm: 9.8, limit: "13.8 +/- 3 mm" }]);
    expect(report.measured.length_groups).toMatchObject([{ group: "BUS", spread_mm: 4, tolerance_mm: 3 }]);

    const off = await run(make({ board: settings(0.1), placements, traces }, pins), "pairs_and_groups");
    expect(off.of("pair_gap_off_target")).toMatchObject([{ pair: "USB", too_close_mm: 0, limit: "gap 0.1 +/- 0.05 mm", limit_from: "gap: pair USB; tolerance: default of the DRC, pair USB sets none", apart_limit_mm: 15 }]);
    // The pair itself allows more than that apart.
    const allowed = settings(0.1);
    allowed.diffPairs![0]!.maxUncoupledMm = 30;
    expect((await run(make({ board: allowed, placements, traces }, pins), "pairs_and_groups")).of("pair_gap_off_target")).toEqual([]);
  });

  test("pairs: a via adds the board thickness and takes away the track inside it", async () => {
    const end = (id: string, x: number, y: number, layer: "F.Cu" | "B.Cu" = "F.Cu") => placement(id, { positionMm: { x, y }, layer, pads: [pad("1", { x: 0, y: 0 }, 0.2, 0.2)] });
    const settings = board({ outline: OUTLINE, boardThicknessMm: 1.6, diffPairs: [{ id: "u", name: "USB", pNetId: "dp", nNetId: "dn", gapMm: 0.2 }] });
    const report = await run(make({ board: settings, placements: [end("Pa", 0, 0), end("Pb", 20, 0, "B.Cu"), end("Na", 0, 0.4), end("Nb", 20, 0.4)],
      traces: [trace("p1", "dp", [[0, 0], [10, 0]]), trace("p2", "dp", [[10, 0], [20, 0]], { layer: "B.Cu" }), trace("n", "dn", [[0, 0.4], [20, 0.4]])], vias: [via("v1", { netId: "dp", center: { x: 10, y: 0 }, diameterMm: 0.5, drillMm: 0.2 })] },
    { Pa: { "1": ["dp"] }, Pb: { "1": ["dp"] }, Na: { "1": ["dn"] }, Nb: { "1": ["dn"] } }), "pairs_and_groups");
    // 20 mm less 0.1 mm inside each pad; the via adds 1.6 mm and covers 0.5 mm.
    expect(report.measured.pairs).toMatchObject([{ length_mm: [20.9, 19.8], difference_mm: 1.1, vias: [1, 0] }]);
  });

  test("pairs: a name that several nets fit is named, not only counted", async () => {
    const report = await run(make({ netNames: { a: "CLK_P", b: "clk_p", c: "CLK_N", dp: "USB_DP", dn: "USB_DN" } }), "pairs_and_groups");
    expect(report.lookedAt).toEqual({ pairs: 1, length_groups: 0, ambiguous_pair_names: 1 });
    expect(report.checks.pairs_and_groups!.how).toContain("Not compared, because several nets fit: CLK.");
  });

  test("thermal: vias in and beside the exposed pad", async () => {
    const pads = [...[1, 2, 3, 4].map((number) => pad(String(number), { x: -3, y: number }, 0.8, 0.3)), pad("5", { x: 0, y: 0 }, 3, 3)];
    const pins = { "1": ["sig"], "2": ["sig2"], "3": ["v33", "power_in"], "4": ["gnd", "power_in"], "5": ["gnd", "power_in"] } satisfies Pins;
    const report = await run(make({ placements: [placement("U1", { pads }), placement("U2", { positionMm: { x: 15, y: 0 }, pads })],
      // Two vias in the pad of U1 and one 0.2 mm beside it (1.5 + 0.2 + 0.4). U2 has none: its nearest is 15 - 1.5 - 2.1 - 0.4 away.
      vias: [via("v1", { netId: "gnd", center: { x: -0.5, y: 0 } }), via("v2", { netId: "gnd", center: { x: 0.5, y: 0 } }), via("v3", { netId: "gnd", center: { x: 2.1, y: 0 } })] }, { U1: pins, U2: pins }), "thermal");
    expect(report.lookedAt).toEqual({ chips: 2, exposed_pads: 2 });
    expect(report.measured.exposed_pads).toContainEqual({ pad: "U1.5", net: "GND", at_mm: [0, 0], size_mm: [3, 3], vias_in_pad: 2, vias_beside: 1 });
    expect(report.findings).toMatchObject([{ what: "exposed_pad_without_vias", pad: "U2.5", vias_in_pad: 0, vias_beside: 0, nearest_via_mm: 11, limit: "no limit set" }]);
  });

  test("placement: outside, over the edge, connector, texts on each other, pin 1", async () => {
    const drawn = (id: string, x: number, y: number, extra: Row = {}) => {
      const part = placement(id, { positionMm: { x, y }, pads: two });
      return { ...part, footprint: { ...part.footprint, footprintId: id, preview: { ...part.footprint.preview!, ...extra } } } as typeof part;
    };
    const courtyard = (half: number) => ({ graphics: [[-half, -half, half, -half], [half, -half, half, half], [half, half, -half, half], [-half, half, -half, -half]]
      .map(([ax, ay, bx, by]) => ({ kind: "line", layer: "F.CrtYd", a: { x: ax, y: ay }, b: { x: bx, y: by }, strokeWidthMm: 0.05 })) });
    const name = { labels: [{ id: "ref", role: "reference", text: "REF**", layer: "F.SilkS", at: { x: 0, y: 3 }, fontSizeMm: 1, rotationDeg: 0, anchorX: "center", anchorY: "middle" }] };
    const dot = { graphics: [{ kind: "line", layer: "F.SilkS", a: { x: -2, y: 1.5 }, b: { x: -1, y: 1.5 }, strokeWidthMm: 0.15 }] };
    // The triangle of a KiCad QFN beside a symmetric frame, drawn once as an outline and once as a filled shape without a line.
    const frame = [[-2.61, 2.61, -1.885, 2.61], [2.61, 2.61, 1.885, 2.61], [-2.61, -2.61, -1.885, -2.61], [2.61, -2.61, 1.885, -2.61]].map(([ax, ay, bx, by]) => ({ kind: "line", layer: "F.SilkS", a: { x: ax, y: ay }, b: { x: bx, y: by }, strokeWidthMm: 0.12 }));
    const triangle = (strokeWidthMm: number) => ({ graphics: [...frame, { kind: "polyline", layer: "F.SilkS", closed: true, fill: "solid", strokeWidthMm, points: [{ x: -2.61, y: 2.61 }, { x: -2.85, y: 2.94 }, { x: -2.37, y: 2.94 }] }] });
    const report = await run(make({ placements: [drawn("R9", 100, 100), drawn("R1", 28.5, 0, courtyard(2)), drawn("J1", 10, 10, courtyard(2)), drawn("R2", 0, 0, name), drawn("R3", 0.5, 0.4, name), drawn("R4", -15, 0, name),
      drawn("U1", -15, 12), drawn("U2", -15, -12, dot), drawn("U3", 15, -12, triangle(0.12)), drawn("U4", 5, -12, triangle(0)), drawn("U5", -5, 12, { graphics: frame })] }, {}, { limits: { connector_edge_mm: 5 } }), "placement");
    expect(report.of("part_outside_board")).toMatchObject([{ parts: ["R9"], parts_in_all: 1 }]);
    // The courtyard of R1 reaches x 30.5 on a board that ends at 30.
    expect(report.of("courtyard_over_board_edge")).toMatchObject([{ part: "R1", over_the_edge_mm: 0.5, limit_mm: 0, limit_from: "the board outline" }]);
    // J1 at y 10 with a 2 mm courtyard: 8 mm to the edge at 20.
    expect(report.of("connector_far_from_edge")).toMatchObject([{ part: "J1", to_board_edge_mm: 8, limit: 5 }]);
    expect(report.of("overlapping_silkscreen_texts")).toMatchObject([{ texts: ["R2", "R3"], side: "top" }]);
    // U1 without silkscreen and U5 with only the frame look the same after half a turn; the marks of the others do not.
    expect(report.of("no_visible_pin_1").map((row) => row.parts)).toEqual([["U1"], ["U5"]]);
    expect(report.lookedAt).toEqual({ parts: 11, connectors: 1, silkscreen_texts: 3, chips_for_pin_1: 5 });
  });

  test("placement: a mark drawn on the board beside pin 1 counts, and print over a hole is found", async () => {
    const shape = (id: string, kind: string, points: number[][], extra: Row = {}) => ({ id, layer: "F.SilkS", kind, pointsMm: points.map(([x, y]) => ({ x, y })), strokeWidthMm: 0.15, fill: "none", lockedAt: null, ...extra });
    const chips = ["U1", "U2", "U3", "U4"].map((id, index) => { const part = placement(id, { positionMm: { x: -20 + index * 10, y: 0 }, pads: two }); return { ...part, footprint: { ...part.footprint, footprintId: id } } as typeof part; });
    const overlayShapes = [
      shape("beside-1", "circle", [[-22, 0], [-21.9, 0]]), shape("beside-2", "circle", [[-8, 0], [-7.9, 0]]),
      // Starts at pin 1 of U3, but runs along the whole part: that marks nothing.
      shape("along", "line", [[-1.5, 1], [1.5, 1]]), shape("wrong-side", "circle", [[8, 0], [8.1, 0]], { layer: "B.SilkS" }),
    ] as never;
    const report = await run(make({ placements: chips, overlayShapes, vias: [via("v1", { netId: "gnd", center: { x: 0.5, y: 1 }, diameterMm: 0.6, drillMm: 0.3 }), via("v2", { netId: "gnd", center: { x: 0.5, y: 3 }, diameterMm: 0.6, drillMm: 0.3 })] }), "placement");
    expect(report.of("no_visible_pin_1").map((row) => row.parts)).toEqual([["U2"], ["U3"], ["U4"]]);
    expect(report.of("print_over_hole")).toMatchObject([{ print: "drawing along", hole: "via v1", at_mm: [0.5, 1] }]);
  });

  test("placement: a courtyard may touch the edge, but no cut-out may run into it", async () => {
    const drawn = (id: string, x: number, y: number, layer: "F.Cu" | "B.Cu" = "F.Cu") => {
      const part = placement(id, { positionMm: { x, y }, layer, pads: two });
      const square = [[-2, -2, 2, -2], [2, -2, 2, 2], [2, 2, -2, 2], [-2, 2, -2, -2]].map(([ax, ay, bx, by]) => ({ kind: "line", layer: "F.CrtYd", a: { x: ax, y: ay }, b: { x: bx, y: by }, strokeWidthMm: 0.05 }));
      return { ...part, footprint: { ...part.footprint, preview: { ...part.footprint.preview!, graphics: square } } } as typeof part;
    };
    const settings = board({ outline: OUTLINE, cutouts: [{ id: "c", shape: { kind: "rect", widthMm: 1, heightMm: 1, centerMm: { x: 0, y: 0 } } }] as never });
    const report = await run(make({ board: settings, placements: [drawn("J1", 28, 0), drawn("J2", 0, 18, "B.Cu"), drawn("R1", 0, 0), drawn("R2", 2.3, 0), drawn("R3", 10, 0)] }), "placement");
    expect(report.of("courtyard_over_board_edge").map((row) => [row.part, row.over_the_edge_mm])).toEqual(["R1", "R2"].map((ref) => [ref, "a cut-out or a corner of the outline runs into it"]));
    expect(report.measured.connectors).toMatchObject([{ part: "J1", to_board_edge_mm: 0 }, { part: "J2", to_board_edge_mm: 0 }]);
  });

  test("set-up: classes, ground zone, holes; and the line about what is not finished", async () => {
    const settings = { ...board({ outline: OUTLINE, perNetClassAssignments: { gone: "power" }, drcSeverityOverrides: { NET_OPEN: "ignore" } as never }) };
    const review = make({ board: settings, placements: [placement("R1", { pads: one })], netNames: { gnd: "GND", vsys: "VSYS", sig: "SIG" }, ratsnest: [ratsSeg("sig", { x: 0, y: 0 }, { x: 1, y: 0 }), ratsSeg("sig", { x: 1, y: 0 }, { x: 2, y: 0 }), ratsSeg("gnd", { x: 0, y: 0 }, { x: 1, y: 1 })] });
    const report = await run(review, "setup");
    expect(report.of("unused_net_class")).toMatchObject([{ net_classes: ["Power"] }]);
    // GND belongs to the class GND by its name; VSYS matches no class name.
    expect(report.of("supply_net_in_default_class")).toMatchObject([{ nets: ["VSYS"], net_class: "Default", class_width_mm: 0.25 }]);
    expect(report.of("stale_class_assignment")).toMatchObject([{ assignments: 1 }]);
    expect(report.of("no_ground_zone")).toMatchObject([{ ground_nets: ["GND"] }]);
    expect(report.of("no_mounting_hole")).toHaveLength(1);
    expect(report.incomplete).toBe("NOT COMPLETE: 3 open connections (SIG 2, GND 1); DRC ignores NET_OPEN. The design rule check was not run here: call designer_run_drc.");
    expect(report.assumed).toEqual({ ground_nets: ["GND"], supply_nets: ["VSYS"] });

    const far = make({ traces: [trace("a", "sig", [[-10, 0], [10, 0]]), trace("b", "sig2", [[20, 0], [29, 0]])], freeHoles: [freeHole("h", { x: -25, y: -15 }, 3.2)], zones: [zone("z", "B.Cu", "gnd", [-15, -10, 15, 10])] });
    const second = await run(far, "setup");
    expect(second.of("net_without_ground_return")).toMatchObject([{ nets: ["SIG2"], nets_in_all: 1 }]);
    expect(second.of("no_mounting_hole")).toEqual([]);
    expect(second.of("no_ground_zone")).toEqual([]);
  });

  test("the most important kind comes first, and what is left out is counted", async () => {
    const traces = [1, 2, 3, 4].map((length) => trace(`t${length}`, "sig", [[0, length], [length, length]]));
    const report = await reviewLayout(make({ traces, placements: [placement("R9", { positionMm: { x: 99, y: 0 }, pads: two })] }), ["routing", "placement"], 3);
    expect(report.checks.routing!.findings).toBe(9);
    expect((report.findings as Row[]).map((row) => [row.check, row.what, row.track_id])).toEqual([["placement", "part_outside_board", undefined], ["routing", "track_ends_nowhere", "t4"], ["routing", "track_ends_nowhere", "t4"],
      ["routing", "track_ends_nowhere", "t3"], ["routing", "narrower_than_net_class", undefined]]);
    expect(report.left_out).toEqual({ track_ends_nowhere: 5 });
  });
});

describe("pcb_review_layout over the real endpoint", () => {
  let client: Awaited<ReturnType<typeof mcpTestClient>>;
  let designId: string;

  /** Two capacitors, C1 and C2: pads 1 on VIN, pads 2 on GND. */
  beforeEach(async () => {
    client = await mcpTestClient();
    designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
    await client.call("designer_use_design", { designId });
    await client.call("designer_place_components", { action_id: `place_caps_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 2 }] });
    const schematic = (await client.domain.designer.getSchematicProjection(designId))!;
    await client.call("designer_propose_schematic_edits", { action_id: `wire_caps_${designId}`, title: "Wire", summary: "Wire",
      wires: schematic.parts.flatMap((part) => [{ source: `${part.reference}.1`, target: { net: "VIN" } }, { source: `${part.reference}.2`, target: { net: "GND" } }]) });
    await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 10, y_mm: 0, rotation_deg: 0 }, { ref: "C2", x_mm: 20, y_mm: 0, rotation_deg: 0 }] });
  });
  afterEach(() => client.close());

  test("measures the open board, takes several arguments at once and changes nothing", async () => {
    await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.1", [9.2, 3], [19.2, 3], "C2.1"], width_mm: 0.5 }] });
    const before = (await client.domain.designer.getPcbProjection(designId))!;
    const { data, isError } = await client.call("pcb_review_layout", { currents_a: { VIN: 2.5 }, temperature_rise_c: 20, limits: { detour_ratio: 1.2 } });
    expect(isError).toBe(false);
    expect(Object.keys(data.checks)).toEqual(["decoupling", "reference_planes", "routing", "current", "pairs_and_groups", "thermal", "placement", "setup"]);
    expect(data.design_revision).toBe(before.revision);
    expect(data.incomplete).toStartWith("NOT COMPLETE: 1 open connection (GND 1).");
    // (2.5 / (0.048 * 20^0.44))^(1/0.725) = 37.87 square mil; / 1.378 mil = 27.48 mil = 0.698 mm.
    const narrow = data.findings.find((row: Row) => row.what === "track_too_narrow_for_current");
    expect(narrow).toMatchObject({ check: "current", net: "VIN", width_mm: 0.5, limit_from: "IPC-2221 for 2.5 A and 20 C rise" });
    expect(narrow.limit_mm).toBeCloseTo(0.698, 3);
    expect(data.findings.find((row: Row) => row.what === "detour_too_long")).toMatchObject({ net: "VIN", straight_mm: 10, limit: 1.2 });
    expect(data.truncated).toBe(false);
    expect((await client.domain.designer.getPcbProjection(designId))!).toEqual(before);
  });

  test("only runs what is asked for, and still says what is open", async () => {
    const setup = await client.call("pcb_review_layout", { only: ["setup", "thermal"] });
    expect(Object.keys(setup.data.checks)).toEqual(["thermal", "setup"]);
    const open = await client.call("pcb_review_layout", { only: ["incomplete"] });
    expect(open.data).toMatchObject({ checks: {}, findings: [], incomplete: "NOT COMPLETE: 2 open connections (VIN 1, GND 1). The design rule check was not run here: call designer_run_drc." });
  });

  test("a full net name beats a pattern, and the largest value counts", async () => {
    await client.call("pcb_edit_copper", { tracks: [{ points: ["C1.1", [9.2, 3], [19.2, 3], "C2.1"], width_mm: 0.5 }] });
    const current = async (currents_a: Record<string, number>) => (await client.call("pcb_review_layout", { only: ["current"], currents_a })).data.measured.current_path.map((row: Row) => [row.net, row.current_a]);
    expect(await current({ VIN: 2, "V*": 3 })).toEqual([["VIN", 2]]);
    expect(await current({ VIN: 2, vin: 1 })).toEqual([["VIN", 2]]);
    expect(await current({ "V*": 1, "*N": 2 })).toEqual([["VIN", 2]]);
  });

  test("an empty board is not called finished", async () => {
    const empty = await client.domain.designer.createDesign({ name: "Empty" });
    const { data } = await client.call("pcb_review_layout", { designId: empty.id });
    expect(data.incomplete).toStartWith("NOT COMPLETE: no part on the board; no net in the schematic");
    expect(data.summary).toStartWith("Layout review of revision 0: 2 findings in 1 check. Nothing to measure for decoupling, reference_planes, routing, current, pairs_and_groups, thermal, placement. NOT COMPLETE");
  });

  test("wrong arguments say what exists", async () => {
    const wrong = await client.call("pcb_review_layout", { currents_a: { VINN: 1 } });
    expect(wrong.isError).toBe(true);
    expect(wrong.data.errorMessage).toContain("VINN");
    expect(wrong.data.errorMessage).toContain("VIN");
    expect((await client.call("pcb_review_layout", { only: ["everything"] })).isError).toBe(true);
    // Values outside what the width formula can use, which would give 0 mm or overflow.
    for (const wrongValue of [{ currents_a: { VIN: 1e300 } }, { currents_a: { VIN: 1e-300 } }, { currents_a: { VIN: 0 } }, { temperature_rise_c: 1e-300 }]) {
      const answer = await client.call("pcb_review_layout", wrongValue);
      expect(answer.isError).toBe(true);
      expect(answer.data.errorMessage).toContain("must be");
    }
    expect((await client.call("pcb_review_layout", { designId: "nope" })).isError).toBe(true);
  });

  test("schema size, and read-only mode", async () => {
    const tool = reviewTool({ context: client.domain.ctx, readOnly: true } as never);
    expect(tool.definition.effect).toBe("read");
    expect(JSON.stringify(tool.definition.inputSchema).length).toBeLessThan(5000);
    expect(await tool.execute({ limits: {} } as never, { designId, only: ["routing"] })).toMatchObject({ ok: true, data: { design_id: designId } });
  });
});
