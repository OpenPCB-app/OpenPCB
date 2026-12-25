import type { PcbCopperLayerId, PcbPlacedPart, PcbPointMm } from "../../../../../sdks/designer";
import { copperWeightOn } from "../../../../../shared/drc/fab-presets";
import { isInternalCopperLayer, requiredTraceWidthMm } from "../../../../../shared/drc/ipc2221-spacing";
import { islandSpansOnTrace } from "../../../../../shared/pcb-connectivity/island-contact";
import { pointAtArc } from "../../../../../shared/pcb-connectivity/trace-arc";
import type { NetGraph } from "../../../../../shared/pcb-connectivity/net-path-graph";
import { pointInPolygon } from "../../../../../shared/pcb-geometry/pcb-clearance-geometry";
import { roundedGap, roundedPoint } from "../../../../../shared/pcb-geometry/rounded-shape";
import { CONNECT_EPS_MM } from "../../../../../shared/pcb-geometry/tolerance";
import { mm, padSize, xy, type BoardPad } from "./board-model";
import { beyondLimit, count, Groups, NO_LIMIT, push, ReviewBoard, type CheckResult, type Fields, type Finding } from "./review-board";

// ---- Decoupling -----------------------------------------------------------

interface Capacitor { ref: string; placement: PcbPlacedPart; supplyPads: BoardPad[]; groundPads: BoardPad[] }

function capacitorsByNet(review: ReviewBoard): Map<string, Capacitor[]> {
  const found = new Map<string, Capacitor[]>();
  for (const placement of review.board.pcb.placements) {
    const kind = review.partOf.get(placement.id)?.propertiesJson.valueStructured?.kind;
    if (kind !== "capacitor" && !/^C\d/i.test(placement.reference)) continue;
    const pads = review.padsOf(placement);
    const groundPads = pads.filter((pad) => pad.netId !== null && review.groundNets.has(pad.netId));
    if (!groundPads.length) continue;
    const others = new Map<string, BoardPad[]>();
    for (const pad of pads) if (pad.netId && !review.groundNets.has(pad.netId)) push(others, pad.netId, pad);
    for (const [netId, supplyPads] of others) push(found, netId, { ref: placement.reference, placement, supplyPads, groundPads });
  }
  return found;
}

/** The closest pair of pads of two sets. */
function closest(a: readonly BoardPad[], b: readonly BoardPad[]): { a: BoardPad; b: BoardPad; gapMm: number } {
  let best: { a: BoardPad; b: BoardPad; gapMm: number } | null = null;
  for (const one of a) for (const other of b) {
    const gapMm = ReviewBoard.gapMm(one, other);
    if (!best || gapMm < best.gapMm) best = { a: one, b: other, gapMm };
  }
  return best!;
}

/** Where the ground pad of a capacitor gets to its plane. */
function groundReturn(review: ReviewBoard, pads: readonly BoardPad[]): Fields {
  let via: number | null = null;
  for (const pad of pads) {
    for (const item of review.groundVias) {
      if (item.netId !== pad.netId) continue;
      via = Math.min(via ?? Infinity, Math.max(0, roundedGap(pad.record.rounded, roundedPoint(item.center, item.radiusMm))));
    }
  }
  const zone = pads.map((pad) => review.zoneUnder(pad)?.layer).find(Boolean);
  return { ground_via_mm: via === null ? "no via on its net" : mm(via), ...(zone ? { ground_pad_in_zone: zone } : {}) };
}

export function checkDecoupling(review: ReviewBoard): CheckResult {
  const capacitors = capacitorsByNet(review);
  const findings: Finding[] = [];
  const near: Array<{ value: number; row: Fields; capacitor: string; net: string; pin: string }> = [];
  const pinsOfNet = new Map<string, string[]>();
  let pins = 0;
  for (const chip of review.chips) {
    const bare: Array<{ pin: string; net: string; at: PcbPointMm }> = [];
    for (const { netId, pads } of chip.supplyPins) {
      pins += 1;
      const net = review.net(netId);
      push(pinsOfNet, netId, pads[0]!.name);
      const choices = (capacitors.get(netId) ?? []).filter((item) => item.placement !== chip.placement);
      if (!choices.length) {
        bare.push({ pin: pads[0]!.name, net, at: pads[0]!.centerMm });
        continue;
      }
      const best = choices.map((item) => ({ item, ...closest(pads, item.supplyPads) })).reduce((a, b) => b.gapMm < a.gapMm ? b : a);
      const route = review.trackRoute(netId, best.a, best.b);
      near.push({ value: best.gapMm, capacitor: best.item.ref, net: netId, pin: best.a.name, row: {
        pin: best.a.name, net, capacitor: best.b.name, gap_mm: mm(best.gapMm), at_mm: xy(best.a.centerMm),
        ...(route ? { track_mm: mm(route.lengthMm), ...(route.vias ? { vias: route.vias } : {}) } : { track_mm: review.connected(best.a, best.b) ? "through a zone" : "not connected yet" }),
        ...(review.board.side(best.item.placement) === review.board.side(chip.placement) ? {} : { capacitor_side: review.board.side(best.item.placement) }),
        ...groundReturn(review, best.item.groundPads) } });
    }
    if (bare.length) {
      findings.push({ what: "supply_pin_without_capacitor", weight: bare.length, row: { part: chip.ref, pins: bare.map((item) => `${item.pin} (${item.net})`).slice(0, 12), at_mm: xy(bare[0]!.at),
        measured: "no capacitor between this net and ground on the board", limit: NO_LIMIT } });
    }
  }
  for (const [netId, names] of pinsOfNet) {
    const refs = (capacitors.get(netId) ?? []).map((item) => item.ref);
    if (refs.length && refs.length < names.length) {
      findings.push({ what: "fewer_capacitors_than_supply_pins", weight: names.length - refs.length, row: { net: review.net(netId), measured: `${count(refs.length, "capacitor")} for ${count(names.length, "supply pin")}`,
        capacitors: refs.slice(0, 8), pins: names.slice(0, 12), limit: NO_LIMIT } });
    }
  }
  const rows = near.sort((a, b) => b.value - a.value).map((item) => {
    const shared = near.filter((other) => other !== item && other.capacitor === item.capacitor && other.net === item.net).map((other) => other.pin);
    return { value: item.value, row: shared.length ? { ...item.row, also_nearest_for: shared.slice(0, 8) } : item.row };
  });
  findings.push(...beyondLimit(review, "capacitor_mm", "capacitor_too_far", rows));
  return {
    lookedAt: { chips: review.chips.length, supply_pins: pins, capacitors_to_ground: new Set([...capacitors.values()].flat().map((item) => item.placement.id)).size },
    findings, measured: { nearest_capacitor: rows.map((item) => item.row) },
    how: "Supply pins are pins of type power_in or power_out on a net that is not ground. gap_mm runs from copper edge to copper edge to the nearest capacitor between that net and ground, track_mm along the tracks between the edges of pads and vias. " +
      "ground_via_mm runs from the capacitor's ground pad to the nearest via of its net. Values and capacitor types are not judged.",
  };
}

// ---- Current --------------------------------------------------------------

/** One stretch of copper between two joints of a net. */
export interface Piece { u: number; v: number; score: number; kind: "track" | "via" | "zone"; lengthMm: number; layer?: PcbCopperLayerId; widthMm?: number; at?: PcbPointMm; viaKey?: string }

const UNLIMITED = Number.MAX_VALUE;

/** A track counts by its width over the width it needs. Where a zone covers a track, the zone carries the current. */
export function copperPieces(graph: NetGraph, needMm: (layer: PcbCopperLayerId) => number): Piece[] {
  const pieces: Piece[] = [];
  let nodes = graph.nodeCount;
  const zones = graph.pours.map((pour) => ({ pour, node: nodes++ }));
  const joinZone = (node: number, zone: number) => pieces.push({ u: node, v: zone, score: UNLIMITED, kind: "zone", lengthMm: 0 });
  for (const { pour, node: zone } of zones) {
    for (const key of pour.memberKeys) {
      if (graph.pinOfPadItem.has(key)) joinZone(graph.nodesOfItem.get(key)![0]!, zone);
    }
    for (const via of graph.vias) {
      if (pour.memberKeys.has(via.key)) joinZone(graph.nodesOfItem.get(via.key)![via.layers.indexOf(pour.layer)]!, zone);
    }
  }
  for (const edge of graph.edges) {
    if (edge.kind === "barrel") {
      pieces.push({ u: edge.u, v: edge.v, score: UNLIMITED, kind: "via", lengthMm: 0, viaKey: edge.viaKey });
      continue;
    }
    const { item, arc } = graph.traces.get(edge.traceKey)!;
    const covered = zones.filter(({ pour }) => pour.layer === item.layer && pour.memberKeys.has(item.key))
      .flatMap(({ pour, node }) => islandSpansOnTrace(arc, item.halfWidthMm, pour.rings, CONNECT_EPS_MM, edge.s0, edge.s1).map((span) => ({ ...span, zone: node })));
    const cuts = [...new Set([edge.s0, ...covered.flatMap(({ s0, s1 }) => [s0, s1]), edge.s1])].sort((a, b) => a - b);
    const joints = cuts.map((at) => at === edge.s0 ? edge.u : at === edge.s1 ? edge.v : nodes++);
    for (const span of covered) cuts.forEach((at, index) => { if (at >= span.s0 && at <= span.s1) joinZone(joints[index]!, span.zone); });
    for (let index = 1; index < cuts.length; index += 1) {
      const [from, to] = [cuts[index - 1]!, cuts[index]!];
      const middle = (from + to) / 2;
      if (covered.some((span) => span.s0 <= middle && middle <= span.s1)) continue;
      pieces.push({ u: joints[index - 1]!, v: joints[index]!, score: 2 * item.halfWidthMm / needMm(item.layer), kind: "track", lengthMm: to - from,
        layer: item.layer, widthMm: 2 * item.halfWidthMm, at: pointAtArc(arc, middle) });
    }
  }
  return pieces;
}

/** Of all ways to join the terminals, the one whose weakest link is the strongest; what leads to no terminal is left out. */
function strongestTree<T extends { u: number; v: number; score: number; lengthMm?: number }>(links: readonly T[], terminals: ReadonlySet<number>): T[] {
  const joined = new Groups<number>();
  let tree = [...links].sort((a, b) => b.score - a.score || (a.lengthMm ?? 0) - (b.lengthMm ?? 0)).filter((link) => joined.join(link.u, link.v));
  for (;;) {
    const uses = new Map<number, number>();
    for (const { u, v } of tree) for (const node of [u, v]) uses.set(node, (uses.get(node) ?? 0) + 1);
    const kept = tree.filter(({ u, v }) => ![u, v].some((node) => uses.get(node) === 1 && !terminals.has(node)));
    if (kept.length === tree.length) return tree;
    tree = kept;
  }
}

/** The pads that lose their supply when this link goes: the smaller side of the tree. */
function padsBehind(tree: readonly Piece[], link: Piece, padsAt: ReadonlyMap<number, string[]>): string[] {
  const sides = new Groups<number>();
  for (const piece of tree) if (piece !== link) sides.join(piece.u, piece.v);
  const behind = (node: number) => [...padsAt].filter(([at]) => sides.find(at) === sides.find(node)).flatMap(([, names]) => names);
  const [a, b] = [behind(link.u), behind(link.v)];
  return a.length < b.length ? a : b;
}

/** Vias that share the current between the same two pieces of copper, at the place with the fewest of them. */
function fewestVias(graph: NetGraph, pieces: readonly Piece[], terminals: ReadonlySet<number>): { amount: number; at: PcbPointMm; ids: string[] } | null {
  const copper = new Groups<number>();
  const used = new Set(terminals);
  for (const { kind, u, v } of pieces) if (kind !== "via") { copper.join(u, v); used.add(u).add(v); }
  const patches = new Set([...used].map((node) => copper.find(node)));
  const groups = new Map<string, { u: number; v: number; vias: NetGraph["vias"] }>();
  for (const via of graph.vias) {
    const touched = [...new Set(graph.nodesOfItem.get(via.key)!.map((node) => copper.find(node)))].filter((node) => patches.has(node)).sort((a, b) => a - b);
    for (let index = 1; index < touched.length; index += 1) {
      const [u, v] = [touched[index - 1]!, touched[index]!];
      const group = groups.get(`${u}|${v}`) ?? { u, v, vias: [] };
      group.vias.push(via);
      groups.set(`${u}|${v}`, group);
    }
  }
  const tree = strongestTree([...groups.values()].map((group) => ({ ...group, score: group.vias.length })), new Set([...terminals].map((node) => copper.find(node))));
  const weakest = tree.at(0) && tree.reduce((a, b) => b.score < a.score ? b : a);
  return weakest ? { amount: weakest.score, at: weakest.vias[0]!.center, ids: weakest.vias.map((via) => via.id) } : null;
}

export function checkCurrent(review: ReviewBoard): CheckResult {
  const unusable = review.ctx.resolver.electricalProblems.find((item) => item.ruleId.startsWith("designRules.electrical."));
  if (unusable && review.request.currentsA.size) return { lookedAt: { nets_with_a_given_current: 0 }, findings: [], how: `Not measured: the board rule ${unusable.detail}.` };
  const rules = review.ctx.designRules.electrical;
  const rise = review.request.temperatureRiseC ?? rules?.tempRiseC ?? 10;
  const unset = "default of the DRC, the board sets none";
  const outer = copperWeightOn("F.Cu", review.board.pcb.board);
  const inner = copperWeightOn("In1.Cu", review.board.pcb.board);
  const weight = ({ oz, declared }: typeof outer) => `${oz} oz (${declared ? "board rule" : unset})`;
  const drills = new Map(review.board.pcb.vias.map((via) => [via.id, via.drillMm]));
  const findings: Finding[] = [];
  const rows: Array<{ value: number; row: Fields }> = [];
  for (const [netId, currentA] of review.request.currentsA) {
    const needMm = (layer: PcbCopperLayerId) => {
      const internal = isInternalCopperLayer(layer);
      return requiredTraceWidthMm(currentA, rise, (internal ? inner : outer).oz, internal);
    };
    const graph = review.graph(netId);
    const padsAt = new Map<number, string[]>();
    for (const [key, node] of graph.terminalNode) {
      const pin = graph.terminals.get(key)!;
      push(padsAt, node, pin.kind === "pad" ? `${review.board.ref(pin.placementId)}.${pin.padNumber}` : `pad:${pin.freePadId}`);
    }
    const terminals = new Set(padsAt.keys());
    const pieces = copperPieces(graph, needMm);
    const tree = strongestTree(pieces, terminals);
    const tracks = tree.filter((piece) => piece.kind === "track").sort((a, b) => a.score - b.score);
    const net = review.net(netId);

    const narrow = new Map<string, { piece: Piece; feeds: string[]; lengthMm: number }>();
    for (const piece of tracks) {
      if (piece.score >= 1 - 1e-9) break;
      const feeds = padsBehind(tree, piece, padsAt);
      const key = JSON.stringify([piece.layer, piece.widthMm, feeds]);
      const known = narrow.get(key);
      if (known) {
        known.lengthMm += piece.lengthMm;
        if (piece.lengthMm > known.piece.lengthMm) known.piece = piece;
      } else narrow.set(key, { piece, feeds, lengthMm: piece.lengthMm });
    }
    for (const { piece, feeds, lengthMm } of narrow.values()) {
      findings.push({ what: "track_too_narrow_for_current", weight: 1 / piece.score, row: { net, current_a: currentA, layer: piece.layer, at_mm: xy(piece.at!), width_mm: mm(piece.widthMm!), length_mm: mm(lengthMm),
        feeds: feeds.length > 8 ? [...feeds.slice(0, 8), `${feeds.length - 8} more`] : feeds, limit_mm: mm(needMm(piece.layer!)), limit_from: `IPC-2221 for ${currentA} A and ${rise} C rise` } });
    }

    const vias = fewestVias(graph, pieces, terminals);
    const worst = tracks[0];
    const open = review.board.pcb.ratsnest.filter((item) => item.netId === netId).length;
    rows.push({ value: worst ? 1 / worst.score : 0, row: { net, current_a: currentA,
      ...(worst ? { narrowest_mm: mm(worst.widthMm!), layer: worst.layer, at_mm: xy(worst.at!), needs_mm: mm(needMm(worst.layer!)) } : { narrowest_mm: "no track on the way" }),
      ...(vias ? { fewest_parallel_vias: vias.amount, vias_at_mm: xy(vias.at), via_drills_mm: [...new Set(vias.ids.map((id) => mm(drills.get(id)!)))], a_per_via: mm(currentA / vias.amount), via_limit: NO_LIMIT } : {}),
      ...(tree.some((piece) => piece.kind === "zone") ? { through_a_zone: true } : {}), ...(open ? { open_connections: open } : {}) } });
  }
  return {
    lookedAt: { nets_with_a_given_current: rows.length }, findings, measured: { current_path: rows.sort((a, b) => b.value - a.value).map((item) => item.row) },
    how: rows.length === 0 ? "Not measured: give currents_a, e.g. {\"VIN\": 2.5}. A current stored in a net class is checked by designer_run_drc." :
      `IPC-2221: area = (I / (k * dT^0.44))^(1/0.725) square mil, k = 0.048 on outer and 0.024 on inner layers, 1 oz = 1.378 mil. dT = ${rise} C (${review.request.temperatureRiseC !== null ? "temperature_rise_c" : rules?.tempRiseC === undefined ? unset : "board rule"}), ` +
      `copper outside ${weight(outer)}, inside ${weight(inner)}. Every track on the way between the pads of the net is taken to carry the whole current, so a branch to a small load is judged too strictly: see feeds. Tracks side by side are not added up. ` +
      "Not measured: necks and thermal spokes of zones. Vias have no limit, because the board stores no plating thickness; the current is taken to split evenly.",
  };
}

// ---- Exposed pads ---------------------------------------------------------

/** How much larger than the median pad of its part a pad must be to count as a heat pad. It only selects pads, it judges nothing. */
const HEAT_PAD_FACTOR = 4;

export function checkThermal(review: ReviewBoard): CheckResult {
  const findings: Finding[] = [];
  const rows: Array<{ value: number; row: Fields }> = [];
  const area = (pad: BoardPad) => pad.record.widthMm * pad.record.heightMm;
  for (const chip of review.chips) {
    const areas = chip.pads.map(area).sort((a, b) => a - b);
    const median = areas[Math.floor((areas.length - 1) / 2)] ?? 0;
    const large = new Map<string, BoardPad>();
    for (const pad of chip.pads) {
      if (!pad.netId || pad.record.drillMm > 0 || area(pad) < HEAT_PAD_FACTOR * median || !(review.groundNets.has(pad.netId) || review.supplyNets.has(pad.netId))) continue;
      const known = large.get(pad.number);
      if (!known || area(pad) > area(known)) large.set(pad.number, pad);
    }
    for (const pad of large.values()) {
      const holes = [
        ...review.ctx.vias.filter((via) => via.netId === pad.netId && via.layers.some((layer) => pad.layers.includes(layer))).map((via) => ({ center: via.center, radiusMm: via.radiusMm })),
        ...chip.pads.filter((other) => other.number === pad.number && other.record.drillMm > 0 && other.record.plated).map((other) => ({ center: other.centerMm, radiusMm: Math.min(other.record.widthMm, other.record.heightMm) / 2 })),
      ];
      const inside = holes.filter((hole) => pointInPolygon(hole.center, pad.record.ring));
      const outside = holes.filter((hole) => !inside.includes(hole)).map((hole) => ({ ...hole, gapMm: Math.max(0, roundedGap(pad.record.rounded, roundedPoint(hole.center, hole.radiusMm))) }));
      const beside = outside.filter((hole) => hole.gapMm <= 2 * hole.radiusMm).length;
      const nearest = outside.reduce((least, hole) => Math.min(least, hole.gapMm), Infinity);
      const zone = review.zoneUnder(pad)?.layer;
      const row = { pad: pad.name, net: pad.net, at_mm: xy(pad.centerMm), ...padSize(pad), vias_in_pad: inside.length, vias_beside: beside,
        ...(inside.length + beside === 0 ? { nearest_via_mm: Number.isFinite(nearest) ? mm(nearest) : "none on this net" } : {}), ...(zone ? { in_zone: zone } : {}) };
      rows.push({ value: -(inside.length + beside), row });
      if (inside.length + beside === 0) findings.push({ what: "exposed_pad_without_vias", weight: area(pad), row: { ...row, limit: NO_LIMIT } });
    }
  }
  return {
    lookedAt: { chips: review.chips.length, exposed_pads: rows.length }, findings, measured: { exposed_pads: rows.sort((a, b) => b.value - a.value).map((item) => item.row) },
    how: `An exposed pad is an undrilled pad on a ground or supply net with at least ${HEAT_PAD_FACTOR} times the area of the median pad of its chip (a guess from the pad sizes). A via is beside it when the gap is no larger than the via. ` +
      "No power loss is known, so the number of vias is not judged.",
  };
}
