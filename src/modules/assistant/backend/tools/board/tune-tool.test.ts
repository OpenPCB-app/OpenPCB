import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { validatePath } from "../../../../../shared/pcb-geometry/pcb-trace-geometry";
import { BoardModel } from "./board-model";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";
import { tuneTool } from "./tune-tool";

const NETS: Record<string, string> = { "C1.1": "D_P", "C2.1": "D_P", "C1.2": "D_N", "C2.2": "D_N", "C3.1": "CLK", "C4.1": "CLK", "C3.2": "DAT", "C4.2": "DAT" };
let fixture: BoardFixture;

beforeEach(async () => {
  fixture = await capacitorBoard((pad) => NETS[pad]!);
  await fixture.client.call("pcb_place", { moves: [{ ref: "C1", x_mm: -15, y_mm: 5 }, { ref: "C2", x_mm: 15, y_mm: 5 }, { ref: "C3", x_mm: -15, y_mm: -5 }, { ref: "C4", x_mm: 15, y_mm: -5 }].map((move) => ({ ...move, rotation_deg: 90 })) });
});
afterEach(() => fixture.client.close());

const call = (name: string, args: Record<string, unknown>) => fixture.client.call(name, args);
const tune = (args: Record<string, unknown>) => call("pcb_tune_length", args);
const errors = async () => (await fixture.client.domain.designer.runDrc(fixture.designId))!.violations.filter((item) => item.severity === "error" && item.code !== "UNCONNECTED_NET");
/** What the design rule check itself says about lengths and pairs. */
const lengthFindings = async () => (await fixture.client.domain.designer.runDrc(fixture.designId))!.violations.filter((item) => /LENGTH|SKEW|DIFF_PAIR/.test(item.code)).map((item) => item.code);
const padAt = async (name: string) => new BoardModel(await fixture.board(), []).pads.find((pad) => pad.name === name)!.centerMm;
const netId = async (name: string) => Object.entries((await fixture.board()).netNames).find(([, value]) => value === name)![0];
const tracks = async (name: string) => { const id = await netId(name); return (await fixture.board()).traces.filter((trace) => trace.netId === id); };

describe("pcb_tune_length", () => {
  test("brings a net to its target with meanders at 45 degrees, in one undo step", async () => {
    await call("pcb_route", { nets: ["CLK"], layers: ["F.Cu"] });
    const { revision } = await fixture.board();
    const [before] = await tracks("CLK");
    expect((await tune({ net: "clk", target_mm: 45, dry_run: true })).data).toMatchObject({ status: "dry_run", tuning: { target_mm: 45 } });
    expect((await tracks("CLK"))[0]!.pointsNm).toEqual(before!.pointsNm);

    const { data } = await tune({ net: "CLK", target_mm: 45, action_id: "tune_CLK_1" });
    expect(data).toMatchObject({ status: "applied", drc: { new_count: 0 } });
    expect(data.tuning.nets[0]).toMatchObject({ net: "CLK", after_mm: 45, layers: ["F.Cu"] });
    expect(data.tuning.nets[0].before_mm).toBeLessThan(30);
    expect((await fixture.board()).revision).toBe(revision + 1);
    for (const trace of await tracks("CLK")) expect(validatePath(trace.pointsNm, "manhattan-45")).toBeNull();
    expect(await errors()).toEqual([]);

    expect((await tune({ net: "CLK", target_mm: 45, action_id: "tune_CLK_1" })).isError).toBe(false);
    expect((await tune({ net: "CLK", target_mm: 45 })).data).toMatchObject({ status: "unchanged", summary: "Nothing to change. 1 net within 0.1 mm of 45 mm already.", tuning: { nets: [{ before_mm: 45, after_mm: 45 }] } });
    expect((await fixture.board()).revision).toBe(revision + 1);
    await call("designer_undo", { editor: "pcb" });
    expect((await tracks("CLK"))[0]!.pointsNm).toEqual(before!.pointsNm);
  });

  test("keeps the clearances of the tracks beside it: smaller meanders, or the free side only", async () => {
    await call("pcb_route", { nets: ["CLK"], layers: ["F.Cu"] });
    const y = (await tracks("CLK"))[0]!.pointsNm[1]!.y / 1e6;
    await call("pcb_edit_copper", { tracks: [{ net: "DAT", layer: "F.Cu", points: [[-12, y + 0.8], [12, y + 0.8]] }] });
    const { data } = await tune({ net: "CLK", target_mm: 40 });
    expect(data.tuning.nets[0]).toMatchObject({ after_mm: 40 });
    expect(await errors()).toEqual([]);
    const area = { x1_mm: -14, y1_mm: y - 1, x2_mm: 0, y2_mm: y + 1 };
    await call("designer_undo", { editor: "pcb" });
    expect((await tune({ net: "CLK", target_mm: 32, area })).data.tuning.nets[0]).toMatchObject({ after_mm: 32 });
    const moved = (await tracks("CLK")).flatMap((trace) => trace.pointsNm).filter((point) => point.x > 0 && point.x < 13e6);
    expect(moved.every((point) => Math.abs(point.y / 1e6 - y) < 0.9)).toBe(true);
    expect(await errors()).toEqual([]);
  });

  test("brings a length group to its longest net, on both sides of the board", async () => {
    const dat = (await padAt("C3.2")).y;
    await call("pcb_edit_copper", { tracks: [
      { net: "CLK", layer: "F.Cu", points: ["C3.1", [-12, -9], [12, -9], "C4.1"] },
      { net: "DAT", layer: "F.Cu", points: ["C3.2", [-13, dat]] }, { net: "DAT", layer: "B.Cu", points: [[-13, dat], [13, dat]] }, { net: "DAT", layer: "F.Cu", points: [[13, dat], "C4.2"] },
    ], vias: [{ net: "DAT", x_mm: -13, y_mm: dat }, { net: "DAT", x_mm: 13, y_mm: dat }] });
    await call("pcb_set_rules", { length_groups: [{ name: "BUS", nets: ["CLK", "DAT"], tolerance_mm: 0.05 }] });
    expect(await lengthFindings()).toContain("NET_LENGTH_OUT_OF_RANGE");
    const { data } = await tune({ group: "bus" });
    expect(data).toMatchObject({ status: "applied", tuning: { group: "BUS", tolerance_mm: 0.05 } });
    const [short, long] = data.tuning.nets;
    expect(short).toMatchObject({ net: "DAT", layers: ["B.Cu"], after_mm: data.tuning.target_mm });
    expect(long).toMatchObject({ net: "CLK", before_mm: data.tuning.target_mm, after_mm: data.tuning.target_mm });
    expect(long.bends).toBeUndefined();
    expect(await lengthFindings()).toEqual([]);
    expect(await errors()).toEqual([]);
  });

  test("tunes only group members with room and names the limiting boundary", async () => {
    await call("pcb_route", { nets: ["CLK", "DAT"], layers: ["F.Cu"] });
    await call("pcb_set_rules", { length_groups: [{ name: "BUS", nets: ["CLK", "DAT"], tolerance_mm: 0.05 }] });
    const before = await tracks("DAT");
    const y = (await padAt("C3.1")).y;
    const area = { x1_mm: -14, y1_mm: y - 0.9, x2_mm: 0, y2_mm: y + 0.9 };
    const { data } = await tune({ group: "BUS", target_mm: 32, area });
    expect(data.status).toBe("applied");
    expect(data.tuning.nets).toContainEqual(expect.objectContaining({ net: "CLK", after_mm: 32 }));
    expect(data.tuning.nets).toContainEqual(expect.objectContaining({ net: "DAT", blocked_by: expect.stringContaining("area boundary") }));
    expect(await tracks("DAT")).toEqual(before);
    expect(await errors()).toEqual([]);
  });

  test("a pair: teeth on the outer side where the nets are coupled, and it says so", async () => {
    await pairSideBySide();
    const { data } = await tune({ pair: "D" });
    expect(data).toMatchObject({ status: "applied", tuning: { pair: "D", tolerance_mm: 0.1 } });
    const tuned = data.tuning.nets.find((row: { bends?: number }) => row.bends);
    expect(tuned.on_coupled_stretch).toBe(tuned.net === "D_P" ? "D_N" : "D_P");
    expect(Math.abs(tuned.after_mm - data.tuning.target_mm)).toBeLessThanOrEqual(0.1);
    expect(JSON.stringify(data.warnings)).toContain("coupled");
    expect(await lengthFindings()).toEqual([]);
    expect(await errors()).toEqual([]);

    const alone = await tune({ net: "D_P", target_mm: data.tuning.target_mm + 2 });
    expect(alone.data.status).toBe("applied");
    expect(JSON.stringify(alone.data.warnings)).toMatch(/The nets of pair D differ by [12]\.?\d* mm now, the limit is 0\.1 mm: call pcb_tune_length with pair/);
  });

  test("refuses with the length that can be reached and the way out", async () => {
    await call("pcb_route", { nets: ["CLK"], layers: ["F.Cu"] });
    const { traces } = await fixture.board();
    const far = await tune({ net: "CLK", target_mm: 2000 });
    expect(far.data).toMatchObject({ ok: false, errorCode: "no_room" });
    expect(far.data.errorMessage).toMatch(/CLK has 29\.\d+ mm and could reach \d+(\.\d+)? mm in this search\. Target 2000 mm\. (Bends rejected|No remaining)/);
    // A bend is as large as fits, however large the amplitude that is allowed.
    const reach = async (amplitude_mm: number) => Number(/reach ([\d.]+) mm/.exec((await tune({ net: "CLK", target_mm: 2000, amplitude_mm })).data.errorMessage)![1]);
    expect(await reach(2000)).toBeGreaterThan(2 * await reach(2));
    for (const [args, reason] of [
      [{ net: "CLK", target_mm: 20 }, "Meanders only add length"], [{ net: "CLK" }, "Give target_mm"], [{}, "Give one of net, pair and group."],
      [{ net: "DAT", target_mm: 40 }, "DAT has no length: it has open connections; route it first."], [{ group: "BUS" }, "No length group BUS. Set one up with pcb_set_rules."],
      [{ pair: "CLK" }, "No differential pair CLK. This board has: D."], [{ net: "CLK", target_mm: 40, spacing_mm: 0.1 }, "spacing_mm 0.1 is too close"],
    ] as const) {
      const refused = await tune(args);
      expect(refused.isError).toBe(true);
      expect(String(refused.data.errorMessage)).toContain(reason);
    }
    expect((await fixture.board()).traces).toEqual(traces);
  });

  test("the schema stays small", () => {
    expect(JSON.stringify(tuneTool({} as never).definition.inputSchema).length).toBeLessThan(5_000);
  });
});

/** D_P and D_N from C1 to C2 side by side with a gap of 0.25 mm; the lower one is longer, because it has square corners at the pads. */
async function pairSideBySide() {
  await call("pcb_set_rules", { diff_pairs: [{ p: "D_P", n: "D_N", name: "D", gap_mm: 0.25, max_skew_mm: 0.1, width_mm: 0.2 }] });
  const pads = await Promise.all(["C1.1", "C1.2", "C2.1", "C2.2"].map(padAt));
  const upper = pads[0]!.y > pads[1]!.y ? 0 : 1;
  const tracks = [0, 1].map((side) => {
    const [from, to, y] = [pads[side]!, pads[side + 2]!, side === upper ? 5.225 : 4.775];
    const slope = side === upper ? Math.abs(from.y - y) : 0;
    return { net: side ? "D_N" : "D_P", layer: "F.Cu", width_mm: 0.2, points: [`C1.${side + 1}`, [from.x + 1, from.y], [from.x + 1 + slope, y], [to.x - 1 - slope, y], [to.x - 1, to.y], `C2.${side + 1}`] };
  });
  expect((await call("pcb_edit_copper", { tracks })).isError).toBe(false);
}
