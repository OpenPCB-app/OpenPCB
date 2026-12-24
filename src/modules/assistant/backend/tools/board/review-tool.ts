import type { AiTool } from "agentkit/core";
import { MAX_DECLARED_CURRENT_A, MAX_TEMP_RISE_C } from "../../../../../shared/drc/voltage-term";
import { boardTool, readBoard, success, type BoardToolDeps } from "./board-edit";
import type { BoardModel } from "./board-model";
import { count, FINDING_ORDER, LIMITS, ReviewBoard, type CheckResult, type Fields, type ReviewRequest } from "./review-board";
import { checkPlacement, checkSetup } from "./review-placement";
import { checkReferencePlanes } from "./review-planes";
import { checkCurrent, checkDecoupling, checkThermal } from "./review-power";
import { checkPairsAndGroups, checkRouting } from "./review-routing";

const CHECKS = {
  decoupling: checkDecoupling,
  reference_planes: checkReferencePlanes,
  routing: checkRouting,
  current: checkCurrent,
  pairs_and_groups: checkPairsAndGroups,
  thermal: checkThermal,
  placement: checkPlacement,
  setup: checkSetup,
} satisfies Record<string, (review: ReviewBoard) => CheckResult>;
type Check = keyof typeof CHECKS;
const CHECK_NAMES = Object.keys(CHECKS) as Check[];
/** Not a check of its own: this line is part of every result. */
const INCOMPLETE = "incomplete";

const DEFAULT_ROWS = 5;
const MAX_ROWS = 50;

export function reviewTool(deps: Pick<BoardToolDeps, "context">): AiTool {
  return boardTool(deps, {
    name: "pcb_review_layout", effect: "read",
    description: "Layout review: measures the engineering quality of the board that the design rule check does not see, so use it when DRC is clean and before you call a board finished. " +
      "decoupling = distance from every supply pin to its nearest bypass capacitor and to ground; reference_planes = tracks over a gap or split in the plane next to them, zones cut into pieces; " +
      "routing = detours, vias, layer changes without a ground via nearby, stubs, width changes; current = narrowest track against IPC-2221 and the fewest vias side by side, for the nets in currents_a; " +
      "pairs_and_groups = differential pair length difference, gap and uncoupled length, length matching; thermal = vias under exposed pads; " +
      "placement = parts outside the board, connectors, courtyards at the edge, names and other print over each other or over holes, pin-1 marks; setup = net classes, ground zones, mounting holes. " +
      "It reports measurements with their place and says where each limit comes from; most have no limit set, so you judge them, or give one in `limits`. It changes nothing and does not replace designer_run_drc (rule violations) or designer_run_erc (schematic). " +
      "Example: {\"only\": [\"decoupling\", \"current\"], \"currents_a\": {\"VIN\": 2.5}, \"limits\": {\"capacitor_mm\": 3}}.",
    properties: {
      only: { type: "array", items: { type: "string", enum: [...CHECK_NAMES, INCOMPLETE] }, minItems: 1, description: "Only these checks. Default: all. What is still open on the board is always said." },
      currents_a: { type: "object", additionalProperties: { type: "number", minimum: 1 / MAX_DECLARED_CURRENT_A, maximum: MAX_DECLARED_CURRENT_A }, description: "Current in ampere by net name, e.g. {\"VIN\": 2.5}; * matches any text. A full name beats a pattern, then the largest value counts. Without it no current is checked." },
      temperature_rise_c: { type: "number", minimum: 1 / MAX_TEMP_RISE_C, maximum: MAX_TEMP_RISE_C, description: "Allowed heating of tracks for the current check. Default: the board rule, else 10." },
      limits: { type: "object", additionalProperties: false, description: "Your limits. What is larger becomes a finding.",
        properties: Object.fromEntries(Object.entries(LIMITS).map(([name, description]) => [name, { type: "number" as const, minimum: 0, description }])) },
      rows: { type: "integer", minimum: 1, maximum: MAX_ROWS, description: `Rows per kind of finding and per table, worst first. Default ${DEFAULT_ROWS}. Raise it together with \`only\`.` },
    },
    async execute(context, args, designer) {
      const board = await readBoard(designer, args);
      const schematic = await designer.getSchematicProjection(board.pcb.designId);
      const only = args.only as Array<Check | typeof INCOMPLETE> | undefined;
      const report = await reviewLayout(new ReviewBoard(board, schematic, requestOf(board, args)), only ? CHECK_NAMES.filter((name) => only.includes(name)) : CHECK_NAMES,
        typeof args.rows === "number" ? args.rows : DEFAULT_ROWS, context.signal);
      const checks = Object.entries(report.checks);
      const empty = checks.filter(([, check]) => Object.values(check.looked_at).every((amount) => amount === 0)).map(([name]) => name);
      const found = checks.reduce((sum, [, check]) => sum + check.findings, 0);
      return success(context, `Layout review of revision ${board.pcb.revision}: ${count(found, "finding")} in ${count(checks.length - empty.length, "check")}${report.findings.length < found ? `, ${report.findings.length} of them listed (left_out names the rest; raise rows)` : ""}. ` +
        `${empty.length ? `Nothing to measure for ${empty.join(", ")}. ` : ""}${report.incomplete}`,
        { design_id: board.pcb.designId, design_revision: board.pcb.revision, ...report });
    },
  });
}

function requestOf(board: BoardModel, args: Fields): ReviewRequest {
  const given = Object.entries((args.currents_a ?? {}) as Record<string, number>).sort((a, b) => a[1] - b[1]);
  const isPattern = ([name]: [string, number]) => /[*?]/.test(name);
  const inOrder = [...given.filter(isPattern), ...given.filter((entry) => !isPattern(entry))];
  const currentsA = new Map(inOrder.flatMap(([name, current]) => board.netsMatching(name).map((netId): [string, number] => [netId, current])));
  return { currentsA, temperatureRiseC: typeof args.temperature_rise_c === "number" ? args.temperature_rise_c : null, limits: (args.limits ?? {}) as ReviewRequest["limits"] };
}

/** Counts per check first, then the findings, the most important kind first, then the plain measurements. */
export async function reviewLayout(review: ReviewBoard, names: readonly Check[], rows: number, signal?: AbortSignal) {
  const results: Array<[Check, CheckResult]> = [];
  for (const name of names) {
    // The review runs on the main thread: other requests get a turn between two checks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    results.push([name, CHECKS[name](review)]);
  }
  const incomplete = openWork(review);
  const all = results.flatMap(([check, result]) => result.findings.map((finding) => ({ ...finding, check })));
  const kinds = FINDING_ORDER.map((what) => all.filter((finding) => finding.what === what).sort((a, b) => b.weight - a.weight)).filter((list) => list.length);
  const leftOut: Record<string, number> = {};
  const shorten = (name: string, list: readonly Fields[]) => {
    if (list.length > rows) leftOut[name] = list.length - rows;
    return list.slice(0, rows);
  };
  return {
    incomplete,
    checks: Object.fromEntries(results.map(([name, { lookedAt, findings, how }]) => [name, { looked_at: lookedAt, findings: findings.length, how }])),
    findings: kinds.flatMap((list) => shorten(list[0]!.what, list.map(({ check, what, row }) => ({ check, what, ...row })))),
    measured: Object.fromEntries(results.flatMap(([, { measured }]) => Object.entries(measured ?? {}).filter(([, list]) => list.length).map(([name, list]) => [name, shorten(name, list)]))),
    ...(Object.keys(leftOut).length ? { left_out: leftOut } : {}),
    assumed: { ground_nets: named(review, review.groundNets), supply_nets: named(review, review.supplyNets),
      ...(review.chipsByNetName.length ? { supply_pins_by_net_name_only: review.chipsByNetName.slice(0, 12) } : {}) },
  };
}

function named(review: ReviewBoard, ids: ReadonlySet<string>): string[] {
  const names = [...ids].map((id) => review.net(id));
  return names.length > 12 ? [...names.slice(0, 12), `${names.length - 12} more`] : names;
}

/** What keeps this report from being the whole truth, in one line. */
function openWork(review: ReviewBoard): string {
  const { pcb } = review.board;
  const open = new Map<string, number>();
  for (const { netId } of pcb.ratsnest) open.set(netId, (open.get(netId) ?? 0) + 1);
  const worst = [...open].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([netId, amount]) => `${review.net(netId)} ${amount}`);
  const { drcSeverityOverrides = {}, viewState } = pcb.board;
  const ignored = [...(viewState?.drcIgnoredRuleClasses ?? []).map((name) => `class ${name}`), ...Object.entries(drcSeverityOverrides).filter(([, severity]) => severity === "ignore").map(([code]) => code)];
  const waived = viewState?.drcWaivedViolationIds?.length ?? 0;
  const failed = review.ctx.pourResults().filter(({ result }) => result.status === "failed").map(({ zone }) => `${zone.netId ? review.net(zone.netId) : "no net"} on ${zone.layer}`);
  const parts = [
    pcb.placements.length ? "" : "no part on the board", Object.keys(pcb.netNames).length ? "" : "no net in the schematic, so nothing says what must be connected",
    pcb.ratsnest.length ? `${count(pcb.ratsnest.length, "open connection")} (${worst.join(", ")}${open.size > worst.length ? `, ${open.size - worst.length} more nets` : ""})` : "",
    pcb.unresolvedFootprints.length ? `no footprint: ${pcb.unresolvedFootprints.slice(0, 10).map((item) => item.reference).join(", ")}` : "",
    failed.length ? `zone fill failed: ${failed.join(", ")}` : "",
    ignored.length ? `DRC ignores ${ignored.join(", ")}` : "", waived ? `${count(waived, "DRC finding")} waived` : "",
  ].filter(Boolean);
  return `${parts.length ? `NOT COMPLETE: ${parts.join("; ")}.` : "No open connection, no ignored DRC rule."} The design rule check was not run here: call designer_run_drc.`;
}
