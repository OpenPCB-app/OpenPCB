import type { PcbCopperLayerId, PcbNetClass, PcbPointMm } from "../../../../../sdks/designer";
import { resolveDiffPairsFull, resolveTargetGap } from "../../../../../shared/drc/diff-pair-resolver";
import { firstUncoupledPointMm, netTraceItems, pathCopper, traceCopper } from "../../../../../shared/drc/checks/diff-pair-paths";
import { undefinedReasonText } from "../../../../../shared/drc/checks/length";
import { DIFF_PAIR_DEFAULTS, offBandAllowance } from "../../../../../shared/drc/checks/signal-integrity";
import { isPadNeck } from "../../../../../shared/drc/pad-neck";
import { coupledSpans } from "../../../../../shared/drc/si/coupled-span";
import { resolveLengthTarget } from "../../../../../shared/drc/si/length-target";
import { traceItemKey, viaItemKey } from "../../../../../shared/pcb-connectivity/copper-items";
import type { NetPath } from "../../../../../shared/pcb-connectivity/net-path";
import { exceeds } from "../../../../../shared/pcb-geometry/tolerance";
import { mm, xy, type BoardPad } from "./board-model";
import { beyondLimit, distanceMm, NO_LIMIT, push, type CheckResult, type Fields, type Finding, type ReviewBoard } from "./review-board";

// ---- Routing by net -------------------------------------------------------

/** The shortest set of straight lines that joins the pads, from centre to centre. The shapes of one pin are joined already. */
export function straightTreeMm(pads: readonly BoardPad[]): number {
  const between = (a: BoardPad, b: BoardPad) => a.name === b.name ? 0 : distanceMm(a.centerMm, b.centerMm);
  const left = pads.slice(1).map((pad) => ({ pad, mm: between(pad, pads[0]!) }));
  let total = 0;
  while (left.length) {
    const next = left.reduce((best, item, index) => item.mm < left[best]!.mm ? index : best, 0);
    const [reached] = left.splice(next, 1);
    total += reached!.mm;
    for (const item of left) item.mm = Math.min(item.mm, between(item.pad, reached!.pad));
  }
  return total;
}

function lengthOf(points: readonly PcbPointMm[]): number {
  return points.reduce((sum, point, index) => index ? sum + distanceMm(point, points[index - 1]!) : 0, 0);
}

function middleOf(points: readonly PcbPointMm[]): PcbPointMm {
  const [a, b] = [points[Math.ceil(points.length / 2) - 1]!, points[Math.floor(points.length / 2)]!];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function checkRouting(review: ReviewBoard): CheckResult {
  const { board, ctx } = review;
  const { endpointContacts, viaLayerContacts } = review.connectivity;
  const pads = new Map<string, BoardPad[]>();
  for (const pad of board.pads) if (pad.netId) push(pads, pad.netId, pad);
  const traces = new Map<string, typeof ctx.traces>();
  for (const trace of ctx.traces) if (trace.netId) push(traces, trace.netId, trace);
  const vias = new Map<string, typeof ctx.vias>();
  for (const via of ctx.vias) if (via.netId) push(vias, via.netId, via);
  const openNets = new Set(board.pcb.ratsnest.map((item) => item.netId));
  const zoneNets = new Set(review.pours.map((pour) => pour.netId));

  const findings: Finding[] = [];
  const detours: Array<{ value: number; row: Fields }> = [];
  const excess = new Map<Fields, number>();
  const widths: Array<{ value: number; row: Fields }> = [];
  const returns: Array<{ value: number; row: Fields }> = [];
  let notCompared = 0;
  let layerChanges = 0;

  for (const [netId, list] of traces) {
    const net = review.net(netId);
    const routedMm = list.reduce((sum, trace) => sum + lengthOf(trace.pointsMm), 0);
    const viaCount = vias.get(netId)?.length ?? 0;
    const pins = pads.get(netId) ?? [];
    const straightMm = straightTreeMm(pins);
    if (openNets.has(netId) || zoneNets.has(netId) || straightMm === 0) notCompared += 1;
    else {
      const ratio = Math.round(100 * routedMm / straightMm) / 100;
      const row = { net, routed_mm: mm(routedMm), straight_mm: mm(straightMm), detour_ratio: ratio, vias: viaCount, layers: [...new Set(list.map((trace) => trace.layer))] };
      detours.push({ value: ratio, row });
      excess.set(row, routedMm - straightMm);
    }

    const path = review.netPath(netId);
    const branchMm = path.kind === "defined" ? path.branchLengthMm : 0;
    let ends = 0;
    for (const trace of list) {
      const contacts = endpointContacts.get(traceItemKey(trace.id));
      contacts?.forEach((touched, end) => {
        if (touched.size) return;
        ends += 1;
        findings.push({ what: "track_ends_nowhere", weight: lengthOf(trace.pointsMm), row: { net, layer: trace.layer, at_mm: xy(end ? trace.pointsMm.at(-1)! : trace.pointsMm[0]!), track_id: trace.id, track_mm: mm(lengthOf(trace.pointsMm)), limit: NO_LIMIT } });
      });
    }
    if (!ends && path.kind === "defined" && branchMm > Math.max(...list.map((trace) => trace.widthMm))) {
      findings.push({ what: "copper_stub", weight: branchMm, row: { net, ...stubPlace(path, list), measured_mm: mm(branchMm), limit: NO_LIMIT } });
    }

    const byWidth = new Map<number, number>();
    for (const trace of list) byWidth.set(trace.widthMm, (byWidth.get(trace.widthMm) ?? 0) + lengthOf(trace.pointsMm));
    const { name, traceWidthMm } = board.netClass(netId);
    if (byWidth.size > 1) {
      const sorted = [...byWidth].sort((a, b) => a[0] - b[0]);
      widths.push({ value: sorted.at(-1)![0] / sorted[0]![0], row: { net, mm_by_width: Object.fromEntries(sorted.map(([width, length]) => [String(mm(width)), mm(length)])), class_width_mm: traceWidthMm } });
    }
    const narrow = list.filter((trace) => trace.widthMm < traceWidthMm - 1e-6 && !isPadNeck(ctx, trace, netId, traceWidthMm)).sort((a, b) => a.widthMm - b.widthMm || lengthOf(b.pointsMm) - lengthOf(a.pointsMm));
    if (narrow[0]) {
      const lengthMm = narrow.reduce((sum, trace) => sum + lengthOf(trace.pointsMm), 0);
      findings.push({ what: "narrower_than_net_class", weight: lengthMm * traceWidthMm / narrow[0].widthMm, row: { net, layer: narrow[0].layer, at_mm: xy(middleOf(narrow[0].pointsMm)), width_mm: mm(narrow[0].widthMm), narrow_length_mm: mm(lengthMm),
        limit_mm: traceWidthMm, limit_from: `net class ${name}` } });
    }

    if (review.groundNets.has(netId) || review.supplyNets.has(netId)) continue;
    const changes = (vias.get(netId) ?? []).filter((via) => [...(viaLayerContacts.get(viaItemKey(via.via.id))?.values() ?? [])].filter((touched) => touched.size).length > 1);
    layerChanges += changes.length;
    const worst = changes.map((via) => ({ via, nearestMm: review.groundVias.reduce((least, item) => Math.min(least, distanceMm(item.center, via.center)), Infinity) })).sort((a, b) => b.nearestMm - a.nearestMm)[0];
    if (worst) returns.push({ value: worst.nearestMm, row: { net, at_mm: xy(worst.via.center), nearest_ground_via_mm: Number.isFinite(worst.nearestMm) ? mm(worst.nearestMm) : "no ground via on this board", layer_changes: changes.length } });
  }

  const noGroundVia = returns.filter((item) => item.value === Infinity);
  if (noGroundVia.length) {
    findings.push({ what: "layer_change_without_ground_via", weight: Infinity, row: { nets: noGroundVia.slice(0, 12).map((item) => item.row.net), nets_in_all: noGroundVia.length, at_mm: noGroundVia[0]!.row.at_mm, measured: "no ground via on this board", limit: NO_LIMIT } });
  }
  findings.push(...beyondLimit(review, "return_via_mm", "layer_change_without_ground_via", returns.filter((item) => item.value !== Infinity)),
    ...beyondLimit(review, "detour_ratio", "detour_too_long", detours));
  const rowsOf = (list: Array<{ value: number; row: Fields }>) => list.sort((a, b) => b.value - a.value).map((item) => item.row);
  return {
    lookedAt: { nets_with_tracks: traces.size, tracks: ctx.traces.length, vias: ctx.vias.length, signal_layer_changes: layerChanges, nets_left_out_of_detour: notCompared },
    findings,
    measured: { detour: [...excess].sort((a, b) => b[1] - a[1]).map(([row]) => row), ground_via_near_layer_change: rowsOf(returns), width_changes: rowsOf(widths) },
    how: "detour compares all tracks of a net with the shortest straight lines between its pads, longest extra length first; tracks at 45 degrees alone give up to 1.08. Nets with open connections or a zone are left out. " +
      "nearest_ground_via_mm runs from centre to centre and counts plated component holes on ground. A stub is copper that is on no way between two pads, measured up to the edge of a via; it is not measured on nets with a loop, a zone or an open connection.",
  };
}

/** The longest track part that the measured path does not use. */
function stubPlace(path: Extract<NetPath, { kind: "defined" }>, traces: ReadonlyArray<{ id: string; layer: PcbCopperLayerId; pointsMm: PcbPointMm[] }>): Fields {
  const used = new Map<string, number>();
  for (const segment of path.segments) used.set(segment.traceKey, (used.get(segment.traceKey) ?? 0) + segment.s1 - segment.s0);
  const worst = traces.map((trace) => ({ trace, freeMm: lengthOf(trace.pointsMm) - (used.get(traceItemKey(trace.id)) ?? 0) })).reduce((a, b) => b.freeMm > a.freeMm ? b : a).trace;
  return { layer: worst.layer, at_mm: xy(middleOf(worst.pointsMm)), track_id: worst.id };
}

// ---- Differential pairs and length groups ---------------------------------

function whyNoLength(path: NetPath): string | null {
  if (path.kind === "defined") return null;
  if (path.reason === "open") return "it has open connections";
  if (path.reason === "terminals") return "it has fewer than two pads with copper";
  return undefinedReasonText(path.reason);
}

export function checkPairsAndGroups(review: ReviewBoard): CheckResult {
  const { board: settings, netNames } = review.board.pcb;
  const { pairs, ambiguous, conflicts } = resolveDiffPairsFull(settings.diffPairs, netNames);
  const classes = new Map(settings.netClasses.map((item) => [item.id, item]));
  const classOf = (netId: string): PcbNetClass | null => classes.get(review.ctx.resolver.netClassIdOf(netId)) ?? null;
  const items = review.items;
  const findings: Finding[] = [];
  const rows: Array<{ value: number; row: Fields }> = [];
  const from = (own: unknown, name: string) => own === undefined ? `default of the DRC, ${name} sets none` : name;

  for (const pair of pairs) {
    const nets = [pair.pNetId, pair.nNetId];
    const names = nets.map((id) => review.net(id));
    const paths = nets.map((id) => review.netPath(id));
    const inPair = `pair ${pair.name}`;
    const reasons = paths.flatMap((path, index) => whyNoLength(path) ? [`${names[index]}: ${whyNoLength(path)}`] : []);
    const copper = paths.map((path) => path.kind === "defined" ? pathCopper(path) : []);
    const maxSkewMm = pair.maxSkewMm ?? DIFF_PAIR_DEFAULTS.maxSkewMm;
    const row: Fields = { pair: pair.name, nets: names, length_mm: paths.map((path) => path.kind === "defined" ? mm(path.lengthMm) : null) };
    let skewMm = 0;
    const [p, n] = paths;
    if (p?.kind === "defined" && n?.kind === "defined") {
      skewMm = Math.abs(p.lengthMm - n.lengthMm);
      Object.assign(row, { difference_mm: mm(skewMm), vias: [p.viaCount, n.viaCount] });
      const tree = paths.findIndex((path) => path.kind === "defined" && path.topology === "tree");
      if (tree >= 0) reasons.push(`${names[tree]}: ${undefinedReasonText("multi-terminal")}`);
      else if (exceeds(skewMm, maxSkewMm)) {
        findings.push({ what: "pair_length_difference", weight: skewMm - maxSkewMm, row: { pair: pair.name, nets: names, measured_mm: mm(skewMm), limit_mm: maxSkewMm, limit_from: from(pair.maxSkewMm, inPair) } });
      }
    }

    const target = resolveTargetGap(pair, classOf);
    const gapTolMm = pair.gapTolMm ?? DIFF_PAIR_DEFAULTS.gapTolMm;
    const couplingMaxGapMm = target.kind === "gap" ? pair.couplingMaxGapMm ?? DIFF_PAIR_DEFAULTS.couplingMaxGapMm(target.mm) : 0;
    if (target.kind !== "gap") row.gap = target.kind === "none" ? "not measured: neither the pair nor its net classes set a gap" : `not measured: ${target.detail}`;
    else if (exceeds(target.mm + gapTolMm, couplingMaxGapMm)) row.gap = `not measured: gap ${target.mm} + tolerance ${gapTolMm} mm is more than the largest coupled gap of ${mm(couplingMaxGapMm)} mm`;
    else if (copper[0]!.length || copper[1]!.length) {
      const params = { targetGapMm: target.mm, gapTolMm, couplingMaxGapMm, parallelMaxDeg: DIFF_PAIR_DEFAULTS.parallelMaxDeg };
      const members = copper.map((own, index) => ({ index, own, span: coupledSpans(own, traceCopper(netTraceItems(items, nets[1 - index]!)), params).p })).filter((member) => member.own.length);
      const off = members.reduce((a, b) => b.span.offBandMm > a.span.offBandMm ? b : a);
      const alone = members.reduce((a, b) => b.span.uncoupledMm > a.span.uncoupledMm ? b : a);
      const least = members.flatMap((member) => member.span.minGapMm ?? []);
      const maxUncoupledMm = pair.maxUncoupledMm ?? DIFF_PAIR_DEFAULTS.maxUncoupledMm;
      Object.assign(row, { target_gap_mm: target.mm, ...(least.length ? { smallest_gap_mm: mm(Math.min(...least)) } : {}), off_target_mm: mm(off.span.offBandMm), gap_changes: off.span.tight.length + off.span.wide.length, uncoupled_mm: mm(alone.span.uncoupledMm) });
      const apart = offBandAllowance(pair, members.map((member) => member.span));
      if (apart.verdict !== "allowed") {
        const at = off.span.bandExitPointMm ?? off.own[0]!.pointsMm[0]!;
        findings.push({ what: "pair_gap_off_target", weight: off.span.offBandMm, row: { pair: pair.name, net: names[off.index], at_mm: xy(at), measured_mm: mm(off.span.offBandMm), too_close_mm: mm(off.span.tightMm), too_wide_mm: mm(off.span.wideMm),
          limit: `gap ${target.mm} +/- ${gapTolMm} mm`, limit_from: `gap: ${pair.gapMm === undefined ? "net class" : inPair}; tolerance: ${from(pair.gapTolMm, inPair)}`,
          apart_mm: mm(apart.lengthMm), apart_limit_mm: apart.maxMm, apart_limit_from: from(pair.maxUncoupledMm, inPair) } });
      }
      if (exceeds(alone.span.uncoupledMm, maxUncoupledMm)) {
        const at = firstUncoupledPointMm(alone.own, alone.span.coupled, alone.span.copperLengthMm) ?? alone.own[0]!.pointsMm[0]!;
        findings.push({ what: "pair_uncoupled", weight: alone.span.uncoupledMm - maxUncoupledMm, row: { pair: pair.name, net: names[alone.index], at_mm: xy(at), measured_mm: mm(alone.span.uncoupledMm), limit_mm: maxUncoupledMm, limit_from: from(pair.maxUncoupledMm, inPair) } });
      }
    }
    if (reasons.length) findings.push({ what: "length_not_measurable", weight: 1, row: { pair: pair.name, reasons } });
    rows.push({ value: skewMm, row });
  }

  const groups: Array<{ value: number; row: Fields }> = [];
  for (const group of settings.lengthMatchGroups ?? []) {
    const members = [...new Set(group.netIds)].filter((id) => id in netNames);
    const lengths = new Map<string, number>();
    const reasons: string[] = [];
    for (const netId of members) {
      const path = review.netPath(netId);
      if (path.kind === "defined") lengths.set(netId, path.lengthMm);
      else reasons.push(`${review.net(netId)}: ${whyNoLength(path)}`);
    }
    const sorted = [...lengths].sort((a, b) => a[1] - b[1]);
    const spreadMm = sorted.length ? sorted.at(-1)![1] - sorted[0]![1] : 0;
    const target = resolveLengthTarget(group, lengths);
    groups.push({ value: spreadMm, row: { group: group.name, nets: members.length, spread_mm: mm(spreadMm), ...(target ? { target_mm: mm(target.targetMm) } : {}), tolerance_mm: group.toleranceMm,
      length_mm: Object.fromEntries(sorted.map(([netId, length]) => [review.net(netId), mm(length)]).slice(0, 20)) } });
    if (reasons.length) findings.push({ what: "length_not_measurable", weight: reasons.length, row: { group: group.name, reasons: reasons.slice(0, 8), nets_in_all: reasons.length } });
    if (!target) continue;
    for (const [netId, length] of sorted) {
      const offMm = Math.abs(length - target.targetMm);
      if (exceeds(offMm, group.toleranceMm)) {
        findings.push({ what: "length_group_out_of_range", weight: offMm - group.toleranceMm, row: { group: group.name, net: review.net(netId), measured_mm: mm(length), limit: `${mm(target.targetMm)} +/- ${group.toleranceMm} mm`,
          limit_from: `length group ${group.name}${group.target.kind === "longest" ? ", target is its longest net" : ""}` } });
      }
    }
  }
  const list = (entries: Array<{ value: number; row: Fields }>) => entries.sort((a, b) => b.value - a.value).map((item) => item.row);
  return {
    lookedAt: { pairs: pairs.length, length_groups: groups.length, ...(conflicts.length ? { unusable_pair_rows: conflicts.length } : {}), ...(ambiguous.length ? { ambiguous_pair_names: ambiguous.length } : {}) },
    findings, measured: { pairs: list(rows), length_groups: list(groups) },
    how: "Pairs come from the board's pair table and from net names ending in _P/_N, _DP/_DN or +/-; others, e.g. USB_DM, only from the table. " +
      (ambiguous.length ? `Not compared, because several nets fit: ${ambiguous.join(", ")}. ` : "") + "Lengths follow the tracks between the edges of pads and vias, as the design rule check does (KiCad also counts the parts inside them), and add the board thickness per through via." +
      (groups.length ? "" : " The board sets no length group, so no bus was compared: a set of nets that has to match is only seen after it is set up."),
  };
}
