import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildExportBundle } from "../../../../designer/backend/export";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";

/**
 * The land pattern of a common 16-pin USB-C receptacle (Korean Hroparts TYPE-C-31-M-12), in short:
 * two ground pads and two supply pads, a row of signals, four shell legs in slots, two locating pegs.
 */
const USB_C = {
  name: "TYPE-C-31-M-12", description: "USB-C receptacle, 16 pins, USB 2.0", reference_prefix: "J",
  pins: [
    ...["A1B12", "B1A12"].map((number) => ({ number, name: "GND", type: "power_in", side: "bottom" })),
    ...["A4B9", "B4A9"].map((number) => ({ number, name: "VBUS", type: "power_out", side: "top" })),
    ...["B8", "A5", "B7", "A6", "A7", "B6", "A8", "B5"].map((number) => ({ number, name: `S_${number}`, type: "bidirectional", side: "right" })),
    { number: "SH", name: "SHIELD", type: "passive", side: "bottom" },
  ],
  footprint: {
    name: "USB_C_TYPE-C-31-M-12", body_mm: [8.94, 7.3],
    pads: [
      ...([["A1B12", -3.25], ["A4B9", -2.45], ["B4A9", 2.45], ["B1A12", 3.25]] as const).map(([number, x]) => ({ number, at_mm: [x, 4.045], size_mm: [0.6, 1.45] })),
      ...["B8", "A5", "B7", "A6", "A7", "B6", "A8", "B5"].map((number, index) => ({ number, at_mm: [-1.75 + index * 0.5, 4.045], size_mm: [0.3, 1.45] })),
      { number: "SH", at_mm: [-4.32, 3.13], size_mm: [1, 2.1], shape: "oval", drill_mm: [0.6, 1.7], count: 2, step_mm: [8.64, 0], number_step: 0 },
      { number: "SH", at_mm: [-4.32, -1.05], size_mm: [1, 1.6], shape: "oval", drill_mm: [0.6, 1.2], count: 2, step_mm: [8.64, 0], number_step: 0 },
    ],
    holes: [{ at_mm: [-2.89, 2.6], drill_mm: 0.65 }, { at_mm: [2.89, 2.6], drill_mm: 0.65 }],
  },
};

let fixture: BoardFixture;
beforeEach(async () => { fixture = await capacitorBoard(); });
afterEach(() => fixture.client.close());

describe("a part made from a datasheet, on a board", () => {
  test("its shell legs are one pin, and nothing that was drawn for it is found fault with", async () => {
    const { client, designId } = fixture;
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.call(name, args);
      if (result.isError) throw new Error(`${name}: ${JSON.stringify(result.data)}`);
      return result.data;
    };
    const { componentId } = await call("library_create_component", { ...USB_C, action_id: "create_usb_1" });
    await call("designer_place_components", { action_id: "place_usb_1", components: [{ componentId, quantity: 1 }] });
    await call("designer_propose_schematic_edits", { action_id: "wire_usb_1", title: "Wire", summary: "Wire",
      wires: [["SH", "GND"], ["A1B12", "GND"], ["B1A12", "GND"], ["A4B9", "VIN"], ["B4A9", "VIN"]].map(([pin, net]) => ({ source: `J1.${pin}`, target: { net } })) });
    const placed = await call("pcb_place", { moves: [{ ref: "J1", x_mm: 0, y_mm: 8, rotation_deg: 0 }] });
    expect(placed.placed[0].pads.SH).toEqual({ at_mm: [-4.32, 11.13], net: "GND", others_at_mm: [[4.32, 11.13], [-4.32, 6.95], [4.32, 6.95]] });

    const board = await fixture.board();
    const { id } = board.placements.find((item) => item.reference === "J1")!;
    const findings = async () => {
      const { violations } = (await client.domain.designer.runDrc(designId))!;
      const own = violations.filter(({ anchors }) => anchors.some((anchor) => "placementId" in anchor && anchor.placementId === id));
      return [...new Set(own.map(({ code }) => code))].sort();
    };
    // Nothing about mask, silkscreen, courtyard, slots or holes.
    expect(await findings()).toEqual([]);
    await call("pcb_set_rules", { clearances: { copper_to_hole_mm: 0.5 } });
    const { violations } = await call("designer_run_drc");
    expect(violations.map((item: { between: string[] }) => item.between)).toContainEqual(["a hole of J1", "pad J1.A4B9 (VIN)"]);

    // No airwire runs between the legs, so the check says what is missing once one of them has a track.
    await call("pcb_edit_copper", { tracks: [{ points: ["J1.SH", [-8, 11.13]] }] });
    expect(await findings()).toEqual(["COPPER_TO_HOLE", "PIN_PADS_NOT_JOINED"]);

    const { artifacts } = buildExportBundle(await fixture.board(), null);
    const file = (kind: string) => artifacts.find((item) => item.kind === kind)!.text.split("\r\n");
    expect(file("excellon.drills_pth").filter((line) => line.startsWith("X"))).toEqual([
      "X-4.3200Y10.5800G85X-4.3200Y11.6800", "X4.3200Y10.5800G85X4.3200Y11.6800", "X-4.3200Y6.6500G85X-4.3200Y7.2500", "X4.3200Y6.6500G85X4.3200Y7.2500"]);
    expect(file("excellon.drills_npth").filter((line) => line.startsWith("X"))).toEqual(["X-2.8900Y10.6000", "X2.8900Y10.6000"]);
  }, 60_000);
});
