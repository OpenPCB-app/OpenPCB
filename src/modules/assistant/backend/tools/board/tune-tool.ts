import type { AiTool } from "agentkit/core";
import type { DesignerPcbProjection, PcbCopperLayerId, PcbTrace } from "../../../../../sdks/designer";
import { undefinedReasonText } from "../../../../../shared/drc/checks/length";
import { DIFF_PAIR_DEFAULTS } from "../../../../../shared/drc/checks/signal-integrity";
import { resolveDiffPairsFull, type ResolvedDiffPair, resolveTargetGap } from "../../../../../shared/drc/diff-pair-resolver";
import { resolveLengthTarget } from "../../../../../shared/drc/si/length-target";
import { traceItemKey } from "../../../../../shared/pcb-connectivity/copper-items";
import type { NetPath } from "../../../../../shared/pcb-connectivity/net-path";
import { segmentToSegmentDistance } from "../../../../../shared/pcb-geometry/pcb-trace-geometry";
import type { Obstacle } from "../../../../../shared/pcb-routing/autoroute/obstacles";
import { CopperRoom } from "../../../../../shared/pcb-routing/copper-room";
import { placeBends, withBends, type Bend, type BendShape, type TuneRun } from "../../../../../shared/pcb-routing/length-tuning";
import { mmToNm, NM_PER_MM, type PointNm } from "../../../../../shared/pcb-routing/types";
import { boardTool, readBoard, refusal, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { areaBox, BoardInputError, BoardModel, mm, type Box } from "./board-model";
import { AREA_SCHEMA } from "./copper-tool";
import { measuredBoard, pairOf } from "./measured-board";
import { count, type ReviewBoard } from "./review-board";

interface TuneArgs {
  net?: string; pair?: string; group?: string; target_mm?: number; tolerance_mm?: number;
  amplitude_mm?: number; spacing_mm?: number; area?: unknown;
}

/** The values the length tool of the editor starts with. */
const AMPLITUDE_MM = 2;
const SPACING_MM = 1;
/** The length check takes the short way where a track touches itself, so no piece of a bend is shorter than the width plus this. */
const OWN_GAP_MM = 0.005;
const NET_TOLERANCE_MM = 0.1;

export function tuneTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_tune_length", effect: "write",
    description: "Make routed tracks longer with meanders until they have the length they need: one net to a target, all nets of a length group to its target or its longest net, or the shorter net of a differential pair to the longer one. " +
      "Lengths are those of the design rule check: along the tracks between the edges of pads and vias, plus the board thickness for each through via. " +
      "The meanders go on straight pieces with free space beside them, as large as fits; nets within the tolerance stay as they are. Where the two nets of a pair run side by side it only adds small teeth on the outer side, so the pair stays coupled, and says so. " +
      "For a group, saves members that fit in one edit and reports the others unchanged. A net or pair that cannot fit is left unchanged. It cannot make a net shorter: route that one again. " +
      "Set pairs and groups with pcb_set_rules; route the nets fully first (pcb_route, pcb_route_pair).",
    properties: {
      net: { type: "string", description: "One net; needs target_mm." },
      pair: { type: "string", description: "Name of a differential pair, or one of its nets." },
      group: { type: "string", description: "Name of a length group." },
      target_mm: { type: "number", exclusiveMinimum: 0, description: "Length to reach. For a group it replaces the group's own target." },
      tolerance_mm: { type: "number", minimum: 0, description: `Nets this close to the target stay as they are. Default: the tolerance of the group or the largest length difference of the pair; ${NET_TOLERANCE_MM} for a net.` },
      amplitude_mm: { type: "number", exclusiveMinimum: 0, description: `Farthest a meander reaches from the track. Default ${AMPLITUDE_MM}.` },
      spacing_mm: { type: "number", exclusiveMinimum: 0, description: `Between two neighbouring legs, centre to centre. Default ${SPACING_MM}, or the least that the width and the clearance allow if that is more.` },
      area: { ...AREA_SCHEMA, description: "Only bend tracks inside this rectangle." },
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const wanted = args as TuneArgs;
      const job = jobOf(board, wanted);
      const { traces, rows, short } = tune(board, job, wanted);
      const facts = { ...job.facts, target_mm: mm(job.targetMm), tolerance_mm: job.toleranceMm };
      const blocked = short.map((row) => `${row.net} has ${row.before_mm} mm and could reach ${row.reachable_mm} mm in this search. Target ${mm(job.targetMm)} mm. ${row.blocked_by}`);
      if (short.length && (!job.facts.group || !traces.length)) {
        return refusal(context, "no_room", `Nothing was changed. ${[...blocked, ...job.problems].join(" ")}`,
          { status: "refused", design_revision: board.pcb.revision, tuning: { ...facts, nets: rows } });
      }
      const missed: string[] = [...blocked];
      const longer = rows.filter((row) => row.bends).length;
      const outcome = await runBoardEdit(deps, context, designer, input, { toolName: "pcb_tune_length", before: board,
        commands: traces.length ? [{ type: "pcb_move_copper", traces: traces.map(({ id, pointsNm }) => ({ traceId: id, pointsNm })), vias: [] }] : [],
        summary: [[longer, `made longer to ${mm(job.targetMm)} mm`], [short.length, "left unchanged outside tolerance"], [rows.length - longer - short.length, `within ${job.toleranceMm} mm of ${mm(job.targetMm)} mm already`]].flatMap(([amount, what]) => amount ? [`${count(Number(amount), "net")} ${what}`] : []).join(", ") + ".",
        describe: (after) => {
          const review = measuredBoard(after);
          if (job.facts.pair === undefined) missed.push(...unequalPairs(review, rows.filter((row) => row.bends).map((row) => row.net)));
          return { tuning: { ...facts, nets: rows.map((row) => {
            const path = review.netPath(board.netId(row.net));
            const afterMm = path.kind === "defined" ? path.lengthMm : null;
            if (!row.blocked_by && (afterMm === null || Math.abs(afterMm - job.targetMm) > job.toleranceMm + 1e-6)) missed.push(`${row.net} measures ${afterMm === null ? "no single length" : `${mm(afterMm)} mm`} now, outside ${mm(job.targetMm)} +/- ${job.toleranceMm} mm.`);
            return { ...row, after_mm: afterMm === null ? null : mm(afterMm) };
          }) } };
        } });
      return withProblems(outcome, [...new Set(missed), ...job.problems, ...rows.flatMap((row) => row.on_coupled_stretch
        ? [`The teeth of ${row.net} lie where it is coupled with ${row.on_coupled_stretch}: the pair stays coupled, but its gap is wider at each tooth.`] : [])]);
    },
  });
}

/** Pairs that one of these nets left with too large a length difference. */
function unequalPairs(review: ReviewBoard, nets: readonly string[]): string[] {
  const { board } = review;
  return resolveDiffPairsFull(board.pcb.board.diffPairs, board.pcb.netNames).pairs.flatMap((pair) => {
    const members = [pair.pNetId, pair.nNetId].map((id) => ({ net: board.netName(id)!, path: review.netPath(id) }));
    const [p, n] = members.map(({ path }) => path.kind === "defined" ? path.lengthMm : NaN);
    const limitMm = pair.maxSkewMm ?? DIFF_PAIR_DEFAULTS.maxSkewMm;
    return members.some(({ net }) => nets.includes(net)) && Math.abs(p! - n!) > limitMm + 1e-6
      ? [`The nets of pair ${pair.name} differ by ${mm(Math.abs(p! - n!))} mm now, the limit is ${limitMm} mm: call pcb_tune_length with pair "${pair.name}".`] : [];
  });
}

interface Job {
  /** What was asked for, for the result. */
  facts: Record<string, unknown>;
  netIds: string[];
  lengths: ReadonlyMap<string, number>;
  targetMm: number;
  toleranceMm: number;
  problems: string[];
}

function whyNoLength(path: Extract<NetPath, { kind: "undefined" }>): string {
  if (path.reason === "open") return "it has open connections; route it first";
  if (path.reason === "terminals") return "it joins fewer than two pads";
  if (path.reason === "via") return "it changes to an inner layer, and the length of a via is only known from the top to the bottom layer; route it on the outer layers";
  return undefinedReasonText(path.reason);
}

function jobOf(board: BoardModel, args: TuneArgs): Job {
  const { net, pair: pairName, group: groupName, target_mm: targetMm } = args;
  if ([net, pairName, groupName].filter((item) => item !== undefined).length !== 1) throw new BoardInputError("Give one of net, pair and group.");
  const review = measuredBoard(board);
  const lengths = new Map<string, number>();
  const missing: string[] = [];
  const branched: string[] = [];
  const measure = (netIds: readonly string[]) => {
    for (const netId of netIds) {
      const path = review.netPath(netId);
      if (path.kind === "defined") {
        lengths.set(netId, path.lengthMm);
        if (path.topology === "tree") branched.push(board.netName(netId)!);
      } else missing.push(`${board.netName(netId)} has no length: ${whyNoLength(path)}.`);
    }
  };
  const branchNote = () => branched.length ? [`More than two pads on ${branched.join(", ")}: the length is that of all tracks of the net together${pairName === undefined ? "" : ", and the design rule check does not compare the two nets of such a pair"}.`] : [];
  const { board: settings } = board.pcb;
  if (net !== undefined) {
    if (targetMm === undefined) throw new BoardInputError("Give target_mm, the length the net is to have.");
    const netId = board.netId(net);
    measure([netId]);
    if (missing.length) throw new BoardInputError(missing[0]!);
    return { facts: {}, netIds: [netId], lengths, targetMm, toleranceMm: args.tolerance_mm ?? NET_TOLERANCE_MM, problems: branchNote() };
  }
  if (pairName !== undefined) {
    if (targetMm !== undefined) throw new BoardInputError("A pair takes no target_mm: its shorter net gets the length of the longer one.");
    const pair = pairOf(board, pairName);
    const netIds = [pair.pNetId, pair.nNetId];
    measure(netIds);
    if (missing.length) throw new BoardInputError(missing.join(" "));
    return { facts: { pair: pair.name }, netIds, lengths, targetMm: Math.max(...lengths.values()), toleranceMm: args.tolerance_mm ?? pair.maxSkewMm ?? DIFF_PAIR_DEFAULTS.maxSkewMm, problems: branchNote() };
  }
  const groups = settings.lengthMatchGroups ?? [];
  const group = groups.find((item) => item.name.toLowerCase() === groupName!.trim().toLowerCase() || item.id === groupName);
  if (!group) throw new BoardInputError(`No length group ${groupName}. ${groups.length ? `This board has: ${groups.map((item) => item.name).join(", ")}.` : "Set one up with pcb_set_rules."}`);
  const netIds = [...new Set(group.netIds)].filter((id) => id in board.pcb.netNames);
  measure(netIds);
  const target = targetMm === undefined ? resolveLengthTarget(group, lengths) : { targetMm };
  if (!target || !lengths.size) throw new BoardInputError(`Group ${group.name} has fewer than two nets with a length. ${missing.join(" ")}`);
  return { facts: { group: group.name }, netIds: netIds.filter((id) => lengths.has(id)), lengths, targetMm: target.targetMm, toleranceMm: args.tolerance_mm ?? group.toleranceMm, problems: [...missing, ...branchNote()] };
}

interface Row { net: string; before_mm: number; reachable_mm?: number; blocked_by?: string; bends?: number; layers?: PcbCopperLayerId[]; on_coupled_stretch?: string }

function tune(board: BoardModel, job: Job, args: TuneArgs): { traces: PcbTrace[]; rows: Row[]; short: Row[] } {
  const area = areaBox(args.area);
  const { pairs } = resolveDiffPairsFull(board.pcb.board.diffPairs, board.pcb.netNames);
  const changed = new Map<string, PcbTrace>();
  const rows: Row[] = [];
  const short: Row[] = [];
  let pcb = board.pcb;
  for (const netId of [...job.netIds].sort((a, b) => job.lengths.get(a)! - job.lengths.get(b)!)) {
    const lengthMm = job.lengths.get(netId)!;
    const row: Row = { net: board.netName(netId)!, before_mm: mm(lengthMm) };
    rows.push(row);
    const extraMm = job.targetMm - lengthMm;
    if (Math.abs(extraMm) <= job.toleranceMm) continue;
    let found: ReturnType<typeof bendsFor>;
    try {
      if (extraMm < 0) throw new BoardInputError(`${row.net} is ${mm(lengthMm)} mm long, ${mm(-extraMm)} mm more than the target of ${mm(job.targetMm)} mm. Meanders only add length: route it on a shorter way, or raise the target.`);
      found = bendsFor(new BoardModel(pcb, board.courtyards), netId, extraMm, job.toleranceMm, args, area, pairs.find((item) => item.pNetId === netId || item.nNetId === netId) ?? null);
    } catch (error) {
      if (!job.facts.group || !(error instanceof BoardInputError)) throw error;
      row.blocked_by = error.message;
      row.reachable_mm = row.before_mm;
      short.push(row);
      continue;
    }
    if (Math.abs(found.gainMm - extraMm) > Math.max(job.toleranceMm, 0.001)) {
      row.reachable_mm = mm(lengthMm + found.gainMm);
      row.blocked_by = found.reason;
      short.push(row);
      continue;
    }
    row.bends = found.bends.length;
    row.layers = board.layers.filter((layer) => found.bends.some((bend) => bend.run.layer === layer));
    if (found.beside) row.on_coupled_stretch = found.beside;
    for (const trace of pcb.traces) {
      const own = found.bends.filter((bend) => bend.run.traceId === trace.id);
      if (own.length) changed.set(trace.id, { ...trace, pointsNm: withBends(trace.pointsNm, own) });
    }
    pcb = { ...pcb, traces: pcb.traces.map((trace) => changed.get(trace.id) ?? trace) };
  }
  return { traces: [...changed.values()], rows, short };
}

/** The straight pieces of the tracks that carry the measured length, longest first. */
function runsOf(pcb: DesignerPcbProjection, path: Extract<NetPath, { kind: "defined" }>): TuneRun[] {
  const byKey = new Map(pcb.traces.map((trace) => [traceItemKey(trace.id), trace]));
  const runs: TuneRun[] = [];
  for (const { traceKey, s0, s1 } of path.segments) {
    const trace = byKey.get(traceKey);
    if (!trace) continue;
    let walked = 0;
    for (const [segment, b] of trace.pointsNm.slice(1).entries()) {
      const a = trace.pointsNm[segment]!;
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      const [fromNm, toNm] = [Math.max(0, Math.min(s0, s1) * NM_PER_MM - walked), Math.min(length, Math.max(s0, s1) * NM_PER_MM - walked)];
      if (toNm > fromNm) runs.push({ traceId: trace.id, layer: trace.layer, mode: trace.segmentMode, segment, a, b, fromNm, toNm });
      walked += length;
    }
  }
  return runs.sort((a, b) => b.toNm - b.fromNm - (a.toNm - a.fromNm));
}

function bendsFor(board: BoardModel, netId: string, extraMm: number, toleranceMm: number, args: TuneArgs, area: Box | null, pair: ResolvedDiffPair | null): { bends: Bend[]; gainMm: number; beside: string | null; reason: string } {
  const { pcb } = board;
  const review = measuredBoard(board);
  const path = review.netPath(netId);
  if (path.kind !== "defined") return { bends: [], gainMm: 0, beside: null, reason: whyNoLength(path) };
  const rooms = new Map<number, CopperRoom>();
  const widthOf = new Map(pcb.traces.map((trace) => [trace.id, trace.widthMm]));
  const roomFor = (traceId: string) => {
    const widthMm = widthOf.get(traceId)!;
    const room = rooms.get(widthMm) ?? new CopperRoom(review.ctx, netId, { widthMm });
    rooms.set(widthMm, room);
    return room;
  };
  const partnerId = pair && (pair.pNetId === netId ? pair.nNetId : pair.pNetId);
  const partner = pcb.traces.filter((trace) => trace.netId === partnerId);
  const gap = pair ? resolveTargetGap(pair, (id) => board.netClass(id)) : null;
  const windowMm = pair && gap?.kind === "gap" ? pair.couplingMaxGapMm ?? DIFF_PAIR_DEFAULTS.couplingMaxGapMm(gap.mm) : 0;
  /** Edge to edge from a line to the partner on the same layer. */
  const toPartner = (run: TuneRun, points: readonly PointNm[]) => {
    let least = Infinity;
    for (const trace of partner) {
      if (trace.layer !== run.layer) continue;
      const half = (trace.widthMm + widthOf.get(run.traceId)!) / 2;
      for (let i = 1; i < trace.pointsNm.length; i += 1) {
        for (let j = 1; j < points.length; j += 1) {
          least = Math.min(least, segmentToSegmentDistance(points[j - 1]!, points[j]!, trace.pointsNm[i - 1]!, trace.pointsNm[i]!) / NM_PER_MM - half);
        }
      }
    }
    return least;
  };
  const limits = new Set<string>();
  const blocked = (reason: string) => {
    limits.add(reason);
    return false;
  };
  const fits = (coupled: boolean) => (run: TuneRun, points: readonly PointNm[]) => {
    const base = [points[0]!, points.at(-1)!];
    if (area && points.some(({ x, y }) => x < area.minX * NM_PER_MM || x > area.maxX * NM_PER_MM || y < area.minY * NM_PER_MM || y > area.maxY * NM_PER_MM)) return blocked("the requested area boundary");
    const room = roomFor(run.traceId);
    const isOther = (obstacle: Obstacle) => !liesOn(obstacle, run);
    // A branch, a via or a pad on the piece that goes away would lose its track.
    if (room.trackBlocker(run.layer, base[0]!, base[1]!, (obstacle) => obstacle.passNetId === netId && isOther(obstacle))) return blocked(`a connection on the original track on ${run.layer}`);
    for (let i = 1; i < points.length; i++) {
      const hit = room.trackBlocker(run.layer, points[i - 1]!, points[i]!, isOther);
      if (hit) return blocked(`${hit.kind}${hit.netId ? " of " + board.netName(hit.netId) : ""} on ${run.layer}`);
    }
    if (!partner.length) return true;
    const besideMm = toPartner(run, base);
    const bentMm = toPartner(run, points);
    // On the side of the partner a tooth would close the gap.
    return (besideMm > windowMm ? !coupled && bentMm > windowMm : coupled && bentMm > besideMm - 1e-6)
      || blocked(`coupling with ${board.netName(partnerId)}`);
  };

  const runs = runsOf(pcb, path);
  const pitchMm = Math.max(0, ...runs.map((run) => roomFor(run.traceId).trackPitchMm(run.layer)));
  const pieceMm = Math.max(0, ...runs.map((run) => widthOf.get(run.traceId)!)) + OWN_GAP_MM;
  // A corner of the meander is cut by a quarter of the spacing, or half the amplitude.
  const leastSpacingMm = Math.max(pitchMm, 2 * Math.SQRT2 * pieceMm);
  const spacingMm = args.spacing_mm ?? Math.max(SPACING_MM, leastSpacingMm);
  if (spacingMm < leastSpacingMm - 1e-6) throw new BoardInputError(`spacing_mm ${spacingMm} is too close: the meanders of ${board.netName(netId)} need ${Math.ceil(leastSpacingMm * 1000) / 1000} mm from leg to leg.`);
  const amplitudeMm = args.amplitude_mm ?? AMPLITUDE_MM;
  const bends: Bend[] = [];
  let gainNm = 0;
  let beside = false;
  const add = (shape: BendShape, coupled: boolean, reachMm: number, leastMm: number) => {
    const extraNm = extraMm * NM_PER_MM - gainNm;
    if (extraNm <= 0 || reachMm < leastMm) return;
    const found = placeBends({ runs, extraNm, shape, amplitudeNm: mmToNm(reachMm), minAmplitudeNm: mmToNm(leastMm), spacingNm: mmToNm(shape === "u" ? spacingMm : pitchMm), apartNm: mmToNm(pitchMm), placed: bends, fits: fits(coupled) });
    // Even one meander adds too much: a tooth has to do it.
    if (found.gainNm > extraNm + (shape === "u" ? 0.001 : toleranceMm) * NM_PER_MM) return;
    bends.push(...found.bends);
    gainNm += found.gainNm;
    beside ||= coupled && found.bends.length > 0;
  };
  add("u", false, amplitudeMm, 2 * pieceMm);
  add("tooth", false, amplitudeMm, pieceMm / Math.SQRT2);
  if (gap?.kind === "gap") add("tooth", true, Math.min(amplitudeMm, windowMm - gap.mm), pieceMm / Math.SQRT2);
  if (amplitudeMm < pieceMm / Math.SQRT2) limits.add("amplitude below the minimum tooth height");
  const reason = limits.size
    ? `Bends rejected by ${[...limits].slice(0, 4).join(", ")}. Choose another straight stretch or reroute.`
    : "No remaining straight stretch fits a bend of the required size. Reroute with a longer straight stretch.";
  return { reason, bends, gainMm: gainNm / NM_PER_MM, beside: beside ? board.netName(partnerId) : null };
}

/** Whether an obstacle is the copper of this straight piece itself. */
function liesOn(obstacle: Obstacle, { traceId, a, b }: TuneRun): boolean {
  if (obstacle.kind !== "trace" || obstacle.id !== traceId) return false;
  const { xs, ys } = obstacle.shape;
  return [0, xs.length - 1].every((index) => segmentToSegmentDistance({ x: xs[index]!, y: ys[index]! }, { x: xs[index]!, y: ys[index]! }, a, b) < 2);
}
