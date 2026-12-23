/**
 * What DRC says about the pads of one part: pads that share a number, pads with
 * no net that a net touches, and multi-layer pads without a hole.
 */
import { describe, expect, test } from "bun:test";
import type { DesignerPcbProjection, DrcRuleCode, PcbZone } from "../../../sdks/designer";
import { buildDrcContext } from "../../../shared/drc/drc-context";
import { runDrc } from "../../../shared/drc/drc-engine";
import { checkPendingCopper } from "../../../shared/drc/legality";
import { computeRatsnest } from "../../../modules/designer/backend/pcb/ratsnest";
import { boardWithRules, codes, freePad, pad, placement, projection, trace } from "./helpers/drc-fixtures";

const NETS = { a: "A", b: "B" };
const rows = (p: DesignerPcbProjection, code: DrcRuleCode, options = {}) =>
  runDrc(p, options).violations.filter((v) => v.code === code);

const zone = (netId: string, half: number): PcbZone =>
  ({
    id: `z_${netId}`,
    name: "Pour",
    enabled: true,
    lockedAt: null,
    layer: "F.Cu",
    netId,
    region: {
      kind: "polygon",
      pointsMm: [
        { x: -half, y: -half },
        { x: half, y: -half },
        { x: half, y: half },
        { x: -half, y: half },
      ],
    },
    priority: 0,
  }) as unknown as PcbZone;

describe("pads that share a number", () => {
  /** Two shapes of pad 1, `gap` apart centre to centre, and a second part. */
  const twin = (gap = 6, parts: Partial<DesignerPcbProjection> = {}) =>
    projection({
      placements: [
        placement("U1", {
          pads: [
            { ...pad("1", { x: 0, y: 0 }, 1, 1), id: "lead" },
            { ...pad("1", { x: gap, y: 0 }, 1, 1), id: "tab" },
          ],
        }),
        placement("R1", { positionMm: { x: -6, y: 0 }, pads: [pad("1", { x: 0, y: 0 }, 1, 1)] }),
      ],
      padNets: { "U1|1": "a", "R1|1": "a" },
      netNames: NETS,
      ...parts,
    });
  const toLead = trace("t_lead", "a", [[-6, 0], [0, 0]]);

  test("one routed, one bare: a waivable warning at the bare pad", () => {
    const p = twin(6, { traces: [toLead] });
    const [row, ...rest] = rows(p, "PIN_PADS_NOT_JOINED");
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ severity: "warning", locationMm: { x: 6, y: 0 } });
    expect(row!.message).toContain("Pads numbered 1 of U1");
    const [waived] = rows(p, "PIN_PADS_NOT_JOINED", { waivedIds: [row!.id] });
    expect(waived!.waived).toBe(true);
  });

  test("joined by a trace, a pour, or their own overlap: nothing to report", () => {
    const joined = trace("t_tab", "a", [[0, 0], [6, 0]]);
    expect(rows(twin(6, { traces: [toLead, joined] }), "PIN_PADS_NOT_JOINED")).toEqual([]);
    expect(rows(twin(6, { zones: [zone("a", 12)] }), "PIN_PADS_NOT_JOINED")).toEqual([]);
    expect(rows(twin(0.6, { traces: [toLead] }), "PIN_PADS_NOT_JOINED")).toEqual([]);
  });

  test("two traces on two pads that nothing joins: the row stays", () => {
    const elsewhere = trace("t_tab", "a", [[6, 0], [6, 5]]);
    expect(rows(twin(6, { traces: [toLead, elsewhere] }), "PIN_PADS_NOT_JOINED")).toHaveLength(1);
  });

  test("nothing routed yet: only the open connection is reported", () => {
    const p = twin();
    p.ratsnest = computeRatsnest({
      layerCount: p.board.layerCount,
      placements: p.placements,
      padNetIds: new Map(Object.entries(p.padNets!)),
      freePads: [],
      traces: [],
      vias: [],
      netNames: new Map(Object.entries(p.netNames)),
      netClasses: p.board.netClasses,
    });
    const report = runDrc(p);
    expect(codes(report)).toContain("UNCONNECTED_NET");
    expect(codes(report)).not.toContain("PIN_PADS_NOT_JOINED");
  });

  test("a tactile switch gets one row, not one per pin", () => {
    const p = projection({
      placements: [
        placement("SW1", {
          pads: (["1", "2"] as const).flatMap((n, i) =>
            [-3, 3].map((x) => ({
              ...pad(n, { x, y: i * 4 }, 1, 1, { shape: "circle", drillDiameterMm: 0.6 }),
              id: `${n}${x}`,
            })),
          ),
        }),
      ],
      padNets: { "SW1|1": "a", "SW1|2": "b" },
      netNames: NETS,
      traces: [trace("t1", "a", [[-3, 0], [-9, 0]]), trace("t2", "b", [[3, 4], [9, 4]])],
    });
    const found = rows(p, "PIN_PADS_NOT_JOINED");
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("Pads numbered 1, 2 of SW1");
  });
});

describe("a net touching a part pad that has no net", () => {
  const crossing = trace("t", "a", [[-5, 0], [5, 0]]);
  const part = (opts: Parameters<typeof pad>[4] = {}, number = "9") =>
    projection({
      placements: [placement("U1", { pads: [pad(number, { x: 0, y: 0 }, 1, 1, opts)] })],
      netNames: NETS,
    });

  test("a warning in the report and at the live gate, and never a refusal", () => {
    const p = part();
    const [live, ...rest] = checkPendingCopper(buildDrcContext(p), {
      traces: [crossing],
      vias: [],
    }).filter((v) => v.code === "PAD_NET_UNASSIGNED_CONTACT");
    expect(rest).toEqual([]);
    expect(live).toMatchObject({ severity: "warning" });
    expect(live!.message).toContain('Net "A" touches pad 9 of U1');

    const batch = rows({ ...p, traces: [crossing] }, "PAD_NET_UNASSIGNED_CONTACT");
    expect(batch.map((v) => v.id)).toEqual([live!.id]);
  });

  test("a contact the board already has is not blamed on the next trace", () => {
    const p = { ...part(), traces: [crossing] };
    const next = trace("t2", "a", [[5, 0], [5, 5]]);
    const live = checkPendingCopper(buildDrcContext(p), { traces: [next], vias: [] });
    expect(live.map((v) => v.code)).not.toContain("PAD_NET_UNASSIGNED_CONTACT");
  });

  test("two nets on the pad: the short circuit alone", () => {
    const p = { ...part(), traces: [crossing, trace("t_b", "b", [[0, -5], [0, 0]])] };
    const found = codes(runDrc(p));
    expect(found).toContain("NET_SHORT_CIRCUIT");
    expect(found).not.toContain("PAD_NET_UNASSIGNED_CONTACT");
  });

  test("free pads, unnumbered pads and unplated pads are not reported", () => {
    const quiet = [
      projection({ netNames: NETS, freePads: [freePad("f", {})] }),
      part({}, ""),
      part({ shape: "circle", drillDiameterMm: 0.6, plated: false }),
    ];
    for (const p of quiet) {
      expect(rows({ ...p, traces: [crossing] }, "PAD_NET_UNASSIGNED_CONTACT")).toEqual([]);
    }
  });
});

describe("a pad on several copper layers without a hole", () => {
  const board = (drillDiameterMm?: number) => {
    const p = projection({
      placements: [
        placement("J1", {
          pads: [
            pad("1", { x: 0, y: 0 }, 1.5, 1.5, {
              layer: "*.Cu",
              ...(drillDiameterMm ? { drillDiameterMm } : {}),
            }),
          ],
        }),
        placement("R1", { positionMm: { x: -6, y: 0 }, pads: [pad("1", { x: 0, y: 0 }, 1, 1)] }),
        placement("R2", {
          positionMm: { x: 6, y: 0 },
          layer: "B.Cu",
          pads: [pad("1", { x: 0, y: 0 }, 1, 1)],
        }),
      ],
      padNets: { "J1|1": "a", "R1|1": "a", "R2|1": "a" },
      netNames: NETS,
      traces: [
        trace("top", "a", [[-6, 0], [0, 0]]),
        trace("bottom", "a", [[0, 0], [6, 0]], { layer: "B.Cu" }),
      ],
    });
    const ratsnest = computeRatsnest({
      layerCount: p.board.layerCount,
      placements: p.placements,
      padNetIds: new Map(Object.entries(p.padNets!)),
      freePads: [],
      traces: p.traces,
      vias: [],
      netNames: new Map(Object.entries(p.netNames)),
      netClasses: p.board.netClasses,
    });
    return { ...p, ratsnest };
  };

  test("the two faces are not one connection: an error, and the net stays open", () => {
    const report = runDrc(board());
    expect(rows(board(), "TH_PAD_WITHOUT_HOLE")[0]).toMatchObject({ severity: "error" });
    expect(codes(report)).toContain("UNCONNECTED_NET");
  });

  test("with a plated hole the same board is connected", () => {
    const report = runDrc(board(0.8));
    expect(codes(report)).not.toContain("TH_PAD_WITHOUT_HOLE");
    expect(codes(report)).not.toContain("UNCONNECTED_NET");
  });

  test("a free pad without a drill is reported the same way", () => {
    const p = projection({
      board: boardWithRules({}),
      freePads: [freePad("f", { padType: "std", drillMm: null })],
    });
    expect(rows(p, "TH_PAD_WITHOUT_HOLE")).toHaveLength(1);
  });

  test("its severity cannot be lowered", () => {
    const p = board();
    const [row] = rows(p, "TH_PAD_WITHOUT_HOLE");
    const [after] = rows(p, "TH_PAD_WITHOUT_HOLE", { severityOverrides: { TH_PAD_WITHOUT_HOLE: "info" } });
    expect(after!.severity).toBe("error");
    expect(after!.id).toBe(row!.id);
  });
});
