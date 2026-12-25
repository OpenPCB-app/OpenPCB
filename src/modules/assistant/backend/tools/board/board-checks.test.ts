import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { board, projection } from "../../../../../core/backend/tests/helpers/drc-fixtures";
import type { DrcReport, DrcViolation } from "../../../../../sdks/designer";
import { describeAnchor, drcDelta, footprintFindings, footprintNote, newErrors, splitFindings, violationRow } from "./board-checks";
import { BoardModel } from "./board-model";
import { capacitorBoard } from "./board-test-fixture";

setDefaultTimeout(60_000);

const reportOf = (violations: DrcViolation[]): DrcReport => ({ designId: "d", revision: 1, violations, countsByCode: {}, summary: { errors: 0, warnings: violations.length, infos: 0 } });

describe("findings as an agent reads them", () => {
  test("a new error is one that no finding of before accounts for", () => {
    const error = (code: DrcViolation["code"], x: number, more: Partial<DrcViolation> = {}): DrcViolation =>
      ({ id: `${code} ${x}`, code, ruleClass: "clearance", severity: "error", message: "", anchors: [{ kind: "trace", traceId: "t" }], locationMm: { x, y: 0 }, ...more });
    const short = error("NET_SHORT_CIRCUIT", 2, { ruleClass: "connectivity" });
    const before = reportOf([error("TRACE_TO_PAD_CLEARANCE", 0, { waived: true })]);
    const after = reportOf([error("TRACE_TO_PAD_CLEARANCE", 1), short, error("UNCONNECTED_NET", 3), error("TRACK_DANGLING", 4, { severity: "warning" })]);
    expect(newErrors(before, after)).toEqual([short]);
  });

  test("a rule that does not exist is refused, not answered with an empty list", async () => {
    const { client } = await capacitorBoard();
    const { data, isError } = await client.call("designer_run_drc", { rules: ["TRACE_TO_PAD"] });
    expect(isError).toBe(true);
    expect(data.errorMessage).toContain("There is no rule TRACE_TO_PAD. Did you mean: TRACE_TO_PAD_CLEARANCE");
    expect((await client.call("designer_run_drc", { rules: ["UNCONNECTED_NET"] })).isError).toBe(false);
    client.close();
  });

  test("what lies inside one library footprint is told apart from the layout", async () => {
    const { client, board } = await capacitorBoard();
    const model = new BoardModel(await board(), new Map());
    client.close();
    const [first, second] = model.pcb.placements as [{ id: string }, { id: string }];
    const pad = (placementId: string) => ({ kind: "pad" as const, placementId, padNumber: "1" });
    const finding = (code: DrcViolation["code"], anchors: DrcViolation["anchors"], more: Partial<DrcViolation> = {}): DrcViolation =>
      ({ id: crypto.randomUUID(), code, ruleClass: "dfm", severity: "warning", message: "Silkscreen of C is thin", anchors, layer: "F.Cu", ...more });
    const drawing = finding("FAB_SILK_CLEARANCE", [{ kind: "placement", placementId: first.id }, pad(first.id)], { measuredMm: 0.1, requiredMm: 0.15 });
    const worse = finding("FAB_SILK_CLEARANCE", [{ kind: "placement", placementId: second.id }, pad(second.id)], { measuredMm: 0.02, requiredMm: 0.15 });
    const layout = [
      finding("FAB_SILK_CLEARANCE", [{ kind: "placement", placementId: first.id }, pad(second.id)]),
      finding("SILK_TO_MASK_CLEARANCE", [{ kind: "placement", placementId: first.id }, pad(first.id)], { message: "Silkscreen text of C1 runs into an opening" }),
      finding("FAB_DRILL", [pad(first.id)], { severity: "error" }),
      finding("SILK_TO_BOARD_EDGE", [{ kind: "placement", placementId: first.id }]),
      finding("FAB_SILK_WIDTH", [{ kind: "placement", placementId: first.id }], { waived: true }),
    ];
    expect(splitFindings([drawing, ...layout, worse])).toEqual({ layout, footprints: [drawing, worse] });
    expect(footprintFindings(model, [drawing, worse])).toMatchObject([{ rule: "FAB_SILK_CLEARANCE", count: 2, worst_mm: 0.02, required_mm: 0.15 }]);
    expect(violationRow(model, layout[3]!).layer).toBe("F.SilkS");

    expect(drcDelta(reportOf([]), reportOf([drawing]), model)).toMatchObject({ new_count: 0, new_inside_footprints: [{ count: 1 }] });
  });

  test("narrow solder mask inside a chip is one row, between two parts it is a finding of the layout", () => {
    const pad = (placementId: string, padNumber: string) => ({ kind: "pad" as const, placementId, padNumber });
    const mask = (code: DrcViolation["code"], anchors: DrcViolation["anchors"]): DrcViolation =>
      ({ id: crypto.randomUUID(), code, ruleClass: "dfm", severity: "warning", message: "", anchors, layer: "F.Cu", measuredMm: 0.05, requiredMm: 0.1 });
    const inside = Array.from({ length: 30 }, (_, index) => mask("FAB_MASK_BRIDGE", [pad("u1", String(index)), pad("u1", String(index + 1))]));
    const between = [mask("FAB_MASK_BRIDGE", [pad("u1", "1"), pad("c1", "1")]), mask("FAB_MASK_TO_COPPER", [pad("u1", "1"), { kind: "trace", traceId: "t" }])];
    expect(splitFindings([...inside, ...between])).toEqual({ layout: between, footprints: inside });
    expect(footprintNote(inside)).toContain("mask_expansion_mm (pcb_set_board)");
  });

  test("a length group and a rule are named as pcb_set_rules takes them", () => {
    const model = new BoardModel(projection({ board: board({ lengthMatchGroups: [{ id: "g-1", name: "DDR", netIds: [], target: { kind: "longest" }, toleranceMm: 1 }],
      drcRules: [{ id: "r-1", name: "Tight", enabled: true, priority: 0, scopes: [], constraint: { kind: "clearance", mm: 0.1 } }], diffPairs: [{ id: "p-1", name: "USB", pNetId: "a", nNetId: "b" }] }) }), {});
    expect(describeAnchor(model, { kind: "lengthGroup", groupId: "g-1" })).toBe("length group DDR");
    expect(["r-1", "diffPair:p-1", "gone"].map((ruleId) => describeAnchor(model, { kind: "rule", ruleId }))).toEqual(["rule Tight", "pair USB", "rule gone"]);
  });

  test("copper of a deleted net is not named by an internal id", async () => {
    const { client, board } = await capacitorBoard();
    await client.call("pcb_edit_copper", { vias: [{ net: "VIN", x_mm: 0, y_mm: 8 }] });
    const pcb = await board();
    client.close();
    const [via] = pcb.vias;
    const model = new BoardModel({ ...pcb, netNames: Object.fromEntries(Object.entries(pcb.netNames).filter(([id]) => id !== via!.netId)) }, new Map());
    const row = violationRow(model, { id: "x", code: "NET_ORPHANED_COPPER", ruleClass: "connectivity", severity: "error", message: `Copper is assigned to net "${via!.netId}"`, anchors: [{ kind: "via", viaId: via!.id }] });
    expect(row.between).toEqual([`via ${via!.id} (a net that no longer exists)`]);
    expect(row.message).toContain("With pcb_edit_copper give it another net");
    expect(JSON.stringify(row)).not.toContain(via!.netId!);
  });
});
