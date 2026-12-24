import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, PcbCopperLayerId, PcbTrace, PcbVia } from "../../../../../sdks/designer";
import { DIFF_PAIR_DEFAULTS } from "../../../../../shared/drc/checks/signal-integrity";
import { type ResolvedDiffPair, resolveTargetGap } from "../../../../../shared/drc/diff-pair-resolver";
import { checkPendingCopper } from "../../../../../shared/drc/legality";
import { coupledSpans, type CoupledPath } from "../../../../../shared/drc/si/coupled-span";
import { padRecordKey } from "../../../../../shared/pcb-connectivity/copper-items";
import { polylineLength } from "../../../../../shared/pcb-geometry/pcb-trace-geometry";
import { RuleBook } from "../../../../../shared/pcb-routing/autoroute/rules";
import { routePair, type PairPads, type PairRouteResult } from "../../../../../shared/pcb-routing/pair-route";
import { NM_PER_MM } from "../../../../../shared/pcb-routing/types";
import { violationRow } from "./board-checks";
import { boardTool, readBoard, refusal, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { at, BoardInputError, BoardModel, mm, xy, type BoardPad } from "./board-model";
import { measuredBoard, pairOf } from "./measured-board";
import { clearNames } from "./printed-names";
import { checkPairsAndGroups } from "./review-routing";
import { blockerName } from "./route-tool";

interface PairArgs {
  pair: string; stops: Array<string | [string, string]>; layers?: string[]; through?: Array<[number, number]>;
  width_mm?: number; gap_mm?: number; may_swap?: boolean; replace_existing?: boolean;
}

const MAX_STOPS = 12;
const MAX_POINTS = 20;

export function pairTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_route_pair", effect: "write",
    description: "Route a differential pair as a pair: both tracks side by side at the width and gap of its rule, around whatever is in the way, from two pads to two pads. " +
      "It leaves the pads in the middle between them, brings both tracks together at once, turns by 45 degrees only, and changes layer with two vias side by side where that is much shorter. " +
      "Give stops in the order the signal takes them, e.g. connector, ESD part, chip: each two neighbours are one leg. For an ESD part whose signal goes in on two pins and out on two others, give both as stops of their own, pins in, then pins out. " +
      "P and N never cross in silence: where the pads lie the other way round, the call says so, and may_swap allows two vias at which they change sides. If there is no way, nothing is stored and the result names what is in the way and where. " +
      "The result gives length, length difference, coupled and uncoupled length and the gap as measured. Set the pair with pcb_set_rules first; make a length difference good with pcb_tune_length afterwards. Route pairs before other nets, and place the parts so that P and N lie the same way round.",
    properties: {
      pair: { type: "string", description: "Name of the pair, or one of its nets." },
      stops: { type: "array", minItems: 2, maxItems: MAX_STOPS, items: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 }] },
        description: "Each a component with one pad on each net (\"J1\"), or its two pads ([\"U2.1\", \"U2.3\"])." },
      layers: { type: "array", items: { type: "string" }, description: "Copper layers it may use. Default: all. One layer: no vias." },
      through: { type: "array", maxItems: MAX_POINTS, items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, description: "Points [x_mm, y_mm] the middle of the pair passes in order. Only with two stops." },
      width_mm: { type: "number", exclusiveMinimum: 0, description: "Default: the net class." },
      gap_mm: { type: "number", exclusiveMinimum: 0, description: "Copper to copper. Default: the pair, or its net class." },
      may_swap: { type: "boolean", description: "P and N may change sides at two vias if that is needed or shorter. Default false." },
      replace_existing: { type: "boolean", description: "First remove all tracks and vias of both nets. Default: keep them." },
    },
    required: ["pair", "stops"],
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const wanted = args as unknown as PairArgs;
      const plan = planPair(board, wanted, context.signal);
      if (!plan.ok) return refusal(context, plan.code, `Nothing was changed. ${plan.message}`, { status: "refused", design_revision: board.pcb.revision, ...plan.data });
      const { traces, vias, gone, facts, legs, notes, pair } = plan;
      const names = clearNames(board, plan.after, new Set(vias.map((via) => via.id)));
      let whole: Record<string, unknown> = {};
      const outcome = await runBoardEdit(deps, context, designer, input, { toolName: "pcb_route_pair", before: board,
        commands: [
          ...gone.traces.map(({ id }): DesignerBatchableCommand => ({ type: "pcb_delete_trace", traceId: id })),
          ...gone.vias.map(({ id }): DesignerBatchableCommand => ({ type: "pcb_delete_via", viaId: id })),
          { type: "pcb_commit_route",
            traces: traces.map((trace) => ({ layer: trace.layer, pointsNm: trace.pointsNm, widthMm: trace.widthMm, netId: trace.netId, netClassId: trace.netClassId, segmentMode: trace.segmentMode })),
            vias: vias.map((via) => ({ centerMm: via.centerMm, netId: via.netId, netClassId: via.netClassId, diameterMmOverride: via.diameterMm, drillMmOverride: via.drillMm, fromLayer: via.fromLayer, toLayer: via.toLayer, viaType: via.viaType })) },
          ...names.commands,
        ],
        summary: `${pair.name} routed as a pair, ${legs.length} leg(s), ${vias.length} via(s).${gone.traces.length + gone.vias.length ? ` ${gone.traces.length + gone.vias.length} old track(s) and via(s) removed.` : ""}`,
        describe: (after) => {
          // As pcb_review_layout measures it: over the whole of both nets, by the design rule check's own measures.
          const { measured, findings } = checkPairsAndGroups(measuredBoard(after));
          const unknown = findings.find((item) => item.what === "length_not_measurable" && item.row.pair === pair.name);
          whole = { ...measured?.pairs?.find((row) => row.pair === pair.name), ...(unknown ? { length_not_judged: unknown.row.reasons } : {}) };
          return { routing: { ...facts, legs, whole_pair: whole }, ...names.report };
        } });
      const { difference_mm: differenceMm = 0, uncoupled_mm: uncoupledMm = 0, off_target_mm: offTargetMm = 0 } = whole as Record<string, number | undefined>;
      const maxSkewMm = pair.maxSkewMm ?? DIFF_PAIR_DEFAULTS.maxSkewMm;
      const maxUncoupledMm = pair.maxUncoupledMm ?? DIFF_PAIR_DEFAULTS.maxUncoupledMm;
      return withProblems(outcome, [...notes, ...names.problems,
        ...(differenceMm > maxSkewMm ? [`The lengths differ by ${differenceMm} mm, the limit is ${maxSkewMm} mm: call pcb_tune_length with pair "${pair.name}".`] : []),
        ...(offTargetMm > 0 ? [`Over ${offTargetMm} mm the gap is not the one of the rule: the tracks stand further apart where they leave pads that are not side by side, run straight through a part, or change sides. The design rule check reports that as DIFF_PAIR_GAP.`] : []),
        ...(uncoupledMm > maxUncoupledMm ? [`${uncoupledMm} mm run without the other net beside them, the limit is ${maxUncoupledMm} mm.`] : [])]);
    },
  });
}

interface Stop { p: BoardPad; n: BoardPad; name: string }

function stopOf(board: BoardModel, pair: ResolvedDiffPair, stop: string | [string, string]): Stop {
  const nets = [pair.pNetId, pair.nNetId];
  const netNames = nets.map((id) => board.netName(id));
  if (typeof stop !== "string") {
    const pads = stop.map((name) => board.pad(name));
    const [p, n] = nets.map((id) => pads.find((pad) => pad.netId === id));
    if (p && n) return { p, n, name: `${p.name} / ${n.name}` };
    throw new BoardInputError(`${pads.map((pad) => `${pad.name} is on ${pad.net ?? "no net"}`).join(" and ")}. A stop needs one pad on ${netNames[0]} and one on ${netNames[1]}.`);
  }
  const placement = board.placement(stop);
  const own = board.padsOf(placement.id);
  const [p, n] = nets.map((id) => [...new Map(own.filter((pad) => pad.netId === id).map((pad) => [pad.name, pad])).values()]);
  if (p!.length === 1 && n!.length === 1) return { p: p![0]!, n: n![0]!, name: `${p![0]!.name} / ${n![0]!.name}` };
  const listed = [p!, n!].map((pads, index) => `${pads.length ? pads.map((pad) => pad.name).join(", ") : "no pad"} on ${netNames[index]}`).join(" and ");
  throw new BoardInputError(`${stop} has ${listed}. ${p!.length && n!.length ? "Name the two pads of this stop, e.g. " + JSON.stringify([p![0]!.name, n![0]!.name]) + "." : "Give a component that is on both nets."}`);
}

function planPair(board: BoardModel, args: PairArgs, signal?: AbortSignal) {
  const { pcb } = board;
  const pair = pairOf(board, args.pair);
  const nets = [pair.pNetId, pair.nNetId] as const;
  const stops = args.stops.map((stop) => stopOf(board, pair, stop));
  if (args.through && stops.length > 2) throw new BoardInputError("through goes with two stops. Route the leg with the points in a call of its own.");
  const layers = args.layers ? [...new Set(args.layers.map((name) => board.layer(name)))] : [...board.layers];
  const gone = args.replace_existing ? { traces: pcb.traces.filter((item) => nets.some((id) => id === item.netId)), vias: pcb.vias.filter((item) => nets.some((id) => id === item.netId)) } : { traces: [], vias: [] };
  const removed = new Set([...gone.traces, ...gone.vias].map((item) => item.id));
  const cleared = { ...pcb, traces: pcb.traces.filter((item) => !removed.has(item.id)), vias: pcb.vias.filter((item) => !removed.has(item.id)) };
  const base = measuredBoard(new BoardModel(cleared, board.courtyards));
  const sizes = sizesOf(board, base.ctx, pair, args, layers);

  const { componentOf } = base.connectivity;
  /** Which copper an earlier leg joins with which. */
  const joins = new Map<number, number>();
  const copperAt = (pad: BoardPad) => {
    let component = keysOf(pad).map((key) => componentOf.get(key)).find((item) => item !== undefined);
    while (component !== undefined && joins.has(component)) component = joins.get(component);
    return component;
  };
  for (const [index, to] of stops.slice(1).entries()) {
    const from = stops[index]!;
    const shared = [from.p, from.n].find((pad) => pad.name === to.p.name || pad.name === to.n.name);
    if (shared) throw new BoardInputError(`Stops ${index + 1} and ${index + 2} have the same pad ${shared.name}. A leg goes from two pads to two others.`);
    const joined = (["p", "n"] as const).filter((side) => copperAt(from[side]) === copperAt(to[side]));
    if (joined.length) throw new BoardInputError(`${joined.map((side) => `${from[side].name} and ${to[side].name}`).join(", ")} are joined already, by copper on the board or by the legs before: one more way makes a loop. Leave this leg out${args.replace_existing ? "" : ", or set replace_existing to lay the pair anew"}.`);
    for (const side of ["p", "n"] as const) joins.set(copperAt(to[side])!, copperAt(from[side])!);
  }

  const traces: PcbTrace[] = [];
  const vias: PcbVia[] = [];
  const legs: Record<string, unknown>[] = [];
  const notes: string[] = [];
  const changes: Found["changes"] = [];
  let shown = new BoardModel(cleared, board.courtyards);
  // First straight through the parts: a leg that passes under one would close that way.
  const isThrough = (index: number) => partOf(stops[index]!) === partOf(stops[index + 1]!);
  for (const index of stops.slice(1).map((_, leg) => leg).sort((a, b) => Number(isThrough(b)) - Number(isThrough(a)))) {
    signal?.throwIfAborted();
    const [from, to] = [stops[index]!, stops[index + 1]!];
    const { ctx } = traces.length ? measuredBoard(shown) : base;
    const pads = (stop: Stop): PairPads => {
      const [p, n] = [stop.p, stop.n].map((pad) => ctx.pads.find((item) => item.key === padRecordKey(pad.record))!);
      return { p: p!, n: n! };
    };
    const [start, end] = [pads(from), pads(to)];
    for (const [stop, pair] of [[from, start], [to, end]] as const) {
      const own = board.layers.filter((layer) => pair.p.layers.includes(layer) && pair.n.layers.includes(layer));
      if (!own.some((layer) => layers.includes(layer))) throw new BoardInputError(`${stop.name}: ${own.length ? `these pads are on ${own.join(", ")}. Allow that layer.` : "the two pads are on different sides of the board, so no pair can start there."}`);
    }
    const found = routePair(ctx, pair, { ...sizes, windowMm: windowOf(pair, sizes.gapMm) }, { from: start, to: end, layers, throughMm: (args.through ?? []).map(([x, y]) => ({ x, y })), maySwap: args.may_swap ?? false });
    if (!found.ok) return { ok: false as const, ...failure(shown, found, from, to, sizes, layers, args.through !== undefined) };
    const [newTraces, newVias] = copperOf(board, found, sizes.widthMm, index);
    const illegal = checkPendingCopper(ctx, { traces: newTraces, vias: newVias }).find((item) => item.severity === "error");
    traces.push(...newTraces);
    vias.push(...newVias);
    shown = new BoardModel({ ...cleared, traces: [...cleared.traces, ...traces], vias: [...cleared.vias, ...vias] }, board.courtyards);
    if (illegal) {
      const row = violationRow(shown, illegal);
      return { ok: false as const, code: "refused_by_rules", message: `The way found from ${from.name} to ${to.name} breaks a rule: ${illegal.code}, ${(row.between as string[]).join(" and ")}${row.at_mm ? ` at ${JSON.stringify(row.at_mm)}` : ""}. Give through points beside it, or other layers.`, data: { blocked_by: [row] } };
    }
    legs[index] = { from: from.name, to: to.name, ...measureLeg(found, pair, sizes) };
    changes.push(...found.changes);
    if (found.turned) {
      const { swappedLengthMm } = found.turned;
      notes.push(`P and N lie the other way round at ${to.name}, seen from ${from.name}, so the pair goes around the pads to come in without a crossing: ${mm(found.lengthMm)} mm. Turning a part, or swapping its pins where it allows that, makes it straight${args.may_swap || swappedLengthMm === null || swappedLengthMm > found.lengthMm ? "" : `; with may_swap P and N change sides at two vias and the way is about ${mm(swappedLengthMm)} mm`}.`);
    }
  }
  if (changes.length) notes.push(`The pair changes layer at ${changes.map((change) => at(change.atMm)).join(", ")}: put ground vias beside each place, so that the return current can follow (pcb_stitch, pattern "around", with the ground net).`);
  const inner = [...new Set(traces.map((trace) => trace.layer))].filter((layer) => layer !== board.layers[0] && layer !== board.layers.at(-1));
  if (changes.length && inner.length) notes.push(`Part of the pair lies on ${inner.join(", ")}. The length of a via is only known from the top to the bottom layer, so the design rule check cannot compare the two nets and pcb_tune_length cannot match them. Where their lengths matter, allow only the outer layers.`);
  for (const change of changes) if (change.kind === "swap") notes.push(`P and N change sides at ${at(change.atMm)}.`);
  return { ok: true as const, pair, traces, vias, gone, legs, notes, after: shown.pcb,
    facts: { pair: pair.name, nets: nets.map((id) => board.netName(id)), width_mm: mm(sizes.widthMm), gap_mm: mm(sizes.gapMm) } };
}

const partOf = ({ p: { record: { anchor } } }: Stop): string => anchor.kind === "pad" ? anchor.placementId : anchor.freePadId;

/** A pad has one item per layer where its copper differs from layer to layer. */
function keysOf(pad: BoardPad): string[] {
  return [padRecordKey(pad.record), ...pad.layers.map((layer) => padRecordKey(pad.record, layer))];
}

function sizesOf(board: BoardModel, ctx: ReturnType<typeof measuredBoard>["ctx"], pair: ResolvedDiffPair, args: PairArgs, layers: readonly PcbCopperLayerId[]): { widthMm: number; gapMm: number } {
  const nets = [pair.pNetId, pair.nNetId];
  const rules = new RuleBook(ctx, { connections: { kind: "nets", netIds: nets }, ...(args.width_mm === undefined ? {} : { widthMm: args.width_mm }) }, layers);
  const widthMm = Math.max(...nets.map((id) => rules.profileFor(id, ctx.pads.filter((pad) => pad.netId === id).map((pad) => pad.center)).widthMm));
  if (rules.refusals.length) throw new BoardInputError(`${rules.refusals[0]!.message}.`);
  const target = resolveTargetGap(pair, (id) => board.netClass(id));
  const gapMm = args.gap_mm ?? (target.kind === "gap" ? target.mm : null);
  if (gapMm === null) throw new BoardInputError(target.kind === "conflict" ? `Pair ${pair.name}: ${target.detail}. Give gap_mm, or set it with pcb_set_rules.` : `Pair ${pair.name} has no gap. Give gap_mm, or set it with pcb_set_rules (diff_pairs).`);
  const leastMm = Math.max(...layers.map((layer) => rules.clearance("traceToTrace", layer, nets[0]!, nets[1]!, null))) / NM_PER_MM;
  if (gapMm < leastMm - 1e-6) throw new BoardInputError(`A gap of ${gapMm} mm is less than the ${mm(leastMm)} mm clearance between ${nets.map((id) => board.netName(id)).join(" and ")}. Where the pair may be that close, state it as the gap of the pair with pcb_set_rules (diff_pairs); otherwise give a larger gap_mm.`);
  return { widthMm, gapMm };
}

const windowOf = (pair: ResolvedDiffPair, gapMm: number): number => pair.couplingMaxGapMm ?? DIFF_PAIR_DEFAULTS.couplingMaxGapMm(gapMm);

type Found = Extract<PairRouteResult, { ok: true }>;

function copperOf(board: BoardModel, found: Found, widthMm: number, leg: number): [PcbTrace[], PcbVia[]] {
  return [
    found.tracks.map(({ netId, layer, pointsNm }, index) => ({ id: `leg ${leg + 1}, ${index + 1}`, layer, pointsNm, widthMm, netId, netClassId: board.netClass(netId).id, segmentMode: "manhattan-45", provenance: "route" })),
    found.vias.map(({ netId, centerMm, diameterMm, drillMm }, index) => ({ id: `leg ${leg + 1}, via ${index + 1}`, centerMm, diameterMm, drillMm, netId, netClassId: board.netClass(netId).id,
      fromLayer: board.layers[0]!, toLayer: board.layers.at(-1)!, viaType: "through", protection: "tented", provenance: "route" })),
  ];
}

/** The leg by itself, from pad middle to pad middle. */
function measureLeg(found: Found, pair: ResolvedDiffPair, { widthMm, gapMm }: { widthMm: number; gapMm: number }): Record<string, unknown> {
  const [p, n] = [pair.pNetId, pair.nNetId].map((netId) => found.tracks.filter((track) => track.netId === netId));
  const path = (tracks: Found["tracks"]): CoupledPath[] => tracks.map(({ layer, pointsNm }) => ({ layer, halfWidthMm: widthMm / 2, pointsMm: pointsNm.map(({ x, y }) => ({ x: x / NM_PER_MM, y: y / NM_PER_MM })) }));
  const lengths = [p!, n!].map((tracks) => tracks.reduce((sum, track) => sum + polylineLength(track.pointsNm), 0) / NM_PER_MM);
  const spans = coupledSpans(path(p!), path(n!), { targetGapMm: gapMm, gapTolMm: pair.gapTolMm ?? DIFF_PAIR_DEFAULTS.gapTolMm, couplingMaxGapMm: windowOf(pair, gapMm), parallelMaxDeg: DIFF_PAIR_DEFAULTS.parallelMaxDeg });
  return {
    layers: [...new Set(found.tracks.map((track) => track.layer))], vias: found.vias.length,
    length_mm: lengths.map(mm), difference_mm: mm(Math.abs(lengths[0]! - lengths[1]!)),
    coupled_mm: mm(Math.min(spans.p.coupledMm, spans.n.coupledMm)), uncoupled_mm: mm(Math.max(spans.p.uncoupledMm, spans.n.uncoupledMm)),
    ...(found.changes.length ? { layer_changes: found.changes.map((change) => ({ at_mm: xy(change.atMm), ...(change.kind === "swap" ? { p_and_n_change_sides: true } : {}) })) } : {}),
  };
}

function failure(board: BoardModel, found: Extract<PairRouteResult, { ok: false }>, from: Stop, to: Stop, { widthMm, gapMm }: { widthMm: number; gapMm: number }, layers: readonly PcbCopperLayerId[], hasPoints: boolean): { code: string; message: string; data: Record<string, unknown> } {
  const blockers = found.blockers.map((blocker) => ({ what: blockerName(board, blocker.obstacle), at_mm: xy(blocker.atMm), layer: blocker.layer }));
  const inTheWay = blockers.length ? ` In the way: ${blockers.map((blocker) => `${blocker.what} at ${JSON.stringify(blocker.at_mm)} on ${blocker.layer}`).join("; ")}.` : "";
  const ownLeg = found.blockers.map(({ obstacle: { kind, id } }) => kind === "trace" || kind === "via" ? /^leg \d+/.exec(id)?.[0] : undefined).find(Boolean);
  const turn = ownLeg ? ` ${ownLeg.replace("l", "L")} of this call closes the way: turn the part, or name its stops in the other order.` : "";
  const pair = `the pair (2 x ${mm(widthMm)} mm, gap ${mm(gapMm)} mm)`;
  const way = `from ${from.name} to ${to.name}`;
  const more = layers.length < board.layers.length ? ", allow another layer" : "";
  const said = (() => {
    switch (found.reason) {
      case "exit": return ["no_way", `At ${(found.end === "from" ? from : to).name} ${pair} has no way out of the pads: both tracks have to run straight out, come together and go on side by side.${inTheWay}${turn} Give the pads room, or name two pads that lie beside each other.`] as const;
      case "point": return ["no_way", `At through[${found.index}] there is no room for ${pair}.${inTheWay} Move that point.`] as const;
      case "swap": return ["pair_must_cross", `P and N lie the other way round at ${from.name} and ${to.name}: on every way they would have to cross. Turn a part or swap its pins, where it allows that, or set may_swap: then they change sides at two vias near ${at(found.swapAtMm!)}.`] as const;
      case "no-path": return ["no_way", `There is no way for ${pair} ${way}.${inTheWay}${turn} Move what is in the way${more}, or make width_mm or gap_mm smaller if the impedance allows it.`] as const;
      case "effort": return ["no_way", `No way was found for ${pair} ${way}: there are gaps wide enough, but not with room to turn. ${hasPoints ? "Move the through points" : "Give through points"}, or make more room at the pads${more}.`] as const;
    }
  })();
  return { code: said[0], message: said[1], data: { ...(blockers.length ? { blocked_by: blockers } : {}) } };
}
