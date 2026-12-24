import { DEFAULT_BOARD_THICKNESS_MM, type DesignerPin, type DesignerPlacedPart, type DesignerSchematicProjection, type PcbPlacedPart,
  type PcbPointMm } from "../../../../../sdks/designer";
import { buildDrcContext, type DrcContext } from "../../../../../shared/drc/drc-context";
import { buildBoardCopperItems } from "../../../../../shared/pcb-connectivity/board-connectivity";
import { computeConnectivity, type ConnectivityResult } from "../../../../../shared/pcb-connectivity/connectivity-graph";
import { padRecordKey, type CopperItem, type PourCopperItem } from "../../../../../shared/pcb-connectivity/copper-items";
import { computeNetPaths, type NetPaths } from "../../../../../shared/pcb-connectivity/net-path";
import { buildNetGraph, logicalPinKey, type NetGraph } from "../../../../../shared/pcb-connectivity/net-path-graph";
import type { Junction } from "../../../../../shared/pcb-connectivity/net-path-types";
import { roundedGap } from "../../../../../shared/pcb-geometry/rounded-shape";
import { mm, type BoardModel, type BoardPad } from "./board-model";

export type Fields = Record<string, unknown>;

/** What a finding is about, the ones that most often break a working board first. The report keeps this order. */
export const FINDING_ORDER = [
  "part_outside_board", "track_too_narrow_for_current", "supply_pin_without_capacitor", "track_over_gap_in_plane", "no_plane_next_to_layer",
  "capacitor_too_far", "pair_length_difference", "pair_gap_off_target", "pair_uncoupled", "length_group_out_of_range", "length_not_measurable",
  "exposed_pad_without_vias", "layer_change_without_ground_via", "no_ground_zone", "zone_in_pieces", "track_ends_nowhere", "copper_stub",
  "detour_too_long", "narrower_than_net_class", "fewer_capacitors_than_supply_pins", "supply_net_in_default_class", "courtyard_over_board_edge",
  "connector_far_from_edge", "no_visible_pin_1", "print_over_hole", "signals_on_plane_layer", "net_without_ground_return", "overlapping_silkscreen_texts",
  "stale_class_assignment", "unused_net_class", "no_mounting_hole",
] as const;

export interface Finding {
  what: (typeof FINDING_ORDER)[number];
  /** Order among findings of the same kind, largest first. */
  weight: number;
  row: Fields;
}

export interface CheckResult {
  /** How many items were looked at, so that an empty result reads as "checked" and not as "skipped". */
  lookedAt: Record<string, number>;
  findings: Finding[];
  /** Measured values, worst first, by table name. */
  measured?: Record<string, readonly Fields[]>;
  /** How it was measured, what was estimated, and where the limits come from. */
  how: string;
}

export const LIMITS = {
  capacitor_mm: "supply pad to capacitor pad", over_gap_mm: "longest stretch of a track over a gap in the plane", return_via_mm: "layer change to the nearest ground via",
  detour_ratio: "routed length divided by the straight length", connector_edge_mm: "connector to the board edge",
} as const;

export interface ReviewRequest {
  currentsA: ReadonlyMap<string, number>;
  temperatureRiseC: number | null;
  limits: Partial<Record<keyof typeof LIMITS, number>>;
}

export const NO_LIMIT = "no limit set";

const GROUND_NAME = /(^|[^A-Z])[A-Z]?(GND([A-Z]|REF)?|VSS[A-Z]?)($|[^A-Z])|^(0V0?|GROUND|EARTH)$/i;
/** VEE, V- and VNEG are negative supplies, no return path. */
const SUPPLY_NAME = /^[+-]?([A-Z]?V(CC|DD|EE|BAT|BUS|IN|OUT|SYS)(IO|[A-Z])?|(V(CC|DD|BAT|BUS|IN|OUT|SYS)_)?\d+(\.\d+)?V\d*)$|^V(CC|DD|EE|S)?[+-]$|^V(NEG|POS)$/i;
const CHIP_REF = /^(U|IC)\d/i;
const CONNECTOR_REF = /^(J|P|CN|CON)\d/i;
const CONNECTOR_FOOTPRINT = /connector|receptacle|header|terminalblock|jack|socket/i;

export interface SupplyPin { pin: DesignerPin; netId: string; pads: BoardPad[] }

export interface Chip { ref: string; placement: PcbPlacedPart; pads: BoardPad[]; supplyPins: SupplyPin[] }

export interface GroundVia { center: PcbPointMm; radiusMm: number; netId: string }

interface Copper { items: readonly CopperItem[]; connectivity: ConnectivityResult; itemsByNet: Map<string, CopperItem[]>; junctionsByNet: Map<string, Junction[]>; paths: NetPaths }

/** One revision of a board with what every check needs: which nets are ground and supply, which parts are chips, the copper graph. */
export class ReviewBoard {
  readonly ctx: DrcContext;
  readonly groundNets: ReadonlySet<string>;
  readonly supplyNets: ReadonlySet<string>;
  /** Parts with supply pins, and every other U and IC. */
  readonly chips: readonly Chip[];
  /** Chips whose symbol types no pin as power: their supply pins were taken from the net names. */
  readonly chipsByNetName: readonly string[];
  readonly partOf = new Map<string, DesignerPlacedPart>();
  private readonly padsByPlacement = new Map<string, BoardPad[]>();
  private readonly graphs = new Map<string, NetGraph>();
  private copperValue: Copper | null = null;

  constructor(readonly board: BoardModel, readonly schematic: DesignerSchematicProjection | null, readonly request: ReviewRequest) {
    this.ctx = buildDrcContext(board.pcb);
    for (const pad of board.pads) {
      const { anchor } = pad.record;
      if (anchor.kind === "pad") push(this.padsByPlacement, anchor.placementId, pad);
    }
    const parts = new Map(schematic?.parts.map((part) => [part.id, part]));
    for (const placement of board.pcb.placements) {
      const part = parts.get(placement.partId);
      if (part) this.partOf.set(placement.id, part);
    }

    const ground = new Set<string>();
    const supply = new Set<string>();
    const symbols = new Map(schematic?.primitives.map((item) => [item.id, item.kind as string]));
    for (const [id, name] of Object.entries(board.pcb.netNames)) {
      const short = name.split("/").at(-1)!.trim();
      if (GROUND_NAME.test(short)) ground.add(id);
      else if (SUPPLY_NAME.test(short)) supply.add(id);
    }
    for (const net of schematic?.nets ?? []) {
      if (!(net.id in board.pcb.netNames)) continue;
      const kinds = net.primitiveIds.map((id) => symbols.get(id));
      if (kinds.includes("gnd")) ground.add(net.id);
      if (kinds.includes("pwr")) supply.add(net.id);
    }
    for (const placement of board.pcb.placements) {
      for (const { netId } of this.powerPins(placement)) supply.add(netId);
    }
    for (const id of ground) supply.delete(id);
    this.groundNets = ground;
    this.supplyNets = supply;

    const chips: Chip[] = [];
    const byName: string[] = [];
    for (const placement of board.pcb.placements) {
      if (this.isConnector(placement)) continue;
      const pads = this.padsOf(placement);
      const typed = this.powerPins(placement).filter((item) => !ground.has(item.netId));
      if (!typed.length && !CHIP_REF.test(placement.reference)) continue;
      const named = typed.length ? [] : this.connectedPins(placement).filter((item) => supply.has(item.netId));
      if (named.length) byName.push(placement.reference);
      chips.push({ ref: placement.reference, placement, pads, supplyPins: typed.length ? typed : named });
    }
    this.chips = chips;
    this.chipsByNetName = byName;
  }

  net(netId: string): string { return this.board.netName(netId)!; }
  padsOf(placement: PcbPlacedPart): BoardPad[] { return this.padsByPlacement.get(placement.id) ?? []; }
  /** A chip in a socket keeps its reference and is no connector. */
  isConnector({ reference, footprint }: PcbPlacedPart): boolean { return CONNECTOR_REF.test(reference) || (CONNECTOR_FOOTPRINT.test(footprint.name) && !CHIP_REF.test(reference)); }

  /** The pins of a part whose pads carry a net. A symbol pin and its pads share the number. */
  private connectedPins(placement: PcbPlacedPart): SupplyPin[] {
    const pads = this.padsOf(placement);
    return (this.partOf.get(placement.id)?.pins ?? []).flatMap((pin) => {
      const own = pads.filter((pad) => pad.number.trim() === pin.number?.trim() && pad.netId !== null);
      return own[0] ? [{ pin, netId: own[0].netId!, pads: own }] : [];
    });
  }

  private powerPins(placement: PcbPlacedPart): SupplyPin[] {
    return this.connectedPins(placement).filter(({ pin }) => pin.electricalType === "power_in" || pin.electricalType === "power_out");
  }

  /** Two-pad distance between copper edges; 0 when they touch. */
  static gapMm(a: BoardPad, b: BoardPad): number { return Math.max(0, roundedGap(a.record.rounded, b.record.rounded)); }

  /** Joined by copper of any kind. */
  connected(a: BoardPad, b: BoardPad): boolean {
    const { componentOf } = this.connectivity;
    const id = componentOf.get(padRecordKey(a.record));
    return id !== undefined && id === componentOf.get(padRecordKey(b.record));
  }

  /** Vias and plated component holes on ground nets. */
  get groundVias(): readonly GroundVia[] {
    return this.groundViaList ??= [
      ...this.ctx.vias.filter((item) => item.netId !== null && this.groundNets.has(item.netId)).map((item) => ({ center: item.center, radiusMm: item.radiusMm, netId: item.netId! })),
      ...this.board.pads.filter((pad) => pad.record.drillMm > 0 && pad.record.plated && pad.netId !== null && this.groundNets.has(pad.netId))
        .map((pad) => ({ center: pad.centerMm, radiusMm: Math.min(pad.record.widthMm, pad.record.heightMm) / 2, netId: pad.netId! })),
    ];
  }
  private groundViaList: GroundVia[] | null = null;

  /** Every filled piece of every zone that has a net. */
  get pours(): readonly PourCopperItem[] {
    return this.pourList ??= this.items.filter((item): item is PourCopperItem => item.kind === "pour");
  }
  private pourList: PourCopperItem[] | null = null;

  zoneUnder(pad: BoardPad): PourCopperItem | undefined {
    const key = padRecordKey(pad.record);
    return this.pours.find((pour) => pour.memberKeys.has(key));
  }

  /** All copper as one graph. Built here and not taken from the DRC context, which leaves out where the pieces meet. */
  private get copper(): Copper {
    if (this.copperValue) return this.copperValue;
    const { pcb } = this.board;
    const items = buildBoardCopperItems({ layerCount: pcb.board.layerCount, placements: pcb.placements, padNetIds: new Map(Object.entries(pcb.padNets ?? {})),
      freePads: pcb.freePads, traces: pcb.traces, vias: pcb.vias, pours: this.ctx.pourResults().flatMap(({ zone, result }) => zone.netId === null ? [] : [{ layer: zone.layer, netId: zone.netId, result }]) });
    const connectivity = computeConnectivity(items, { junctions: true });
    const netOf = new Map<string, string>();
    const itemsByNet = new Map<string, CopperItem[]>();
    for (const item of [...items].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
      if (!item.netId) continue;
      netOf.set(item.key, item.netId);
      push(itemsByNet, item.netId, item);
    }
    const junctionsByNet = new Map<string, Junction[]>();
    for (const junction of connectivity.junctions ?? []) {
      const netId = netOf.get(junction.a);
      if (netId) push(junctionsByNet, netId, junction);
    }
    return this.copperValue = { items, connectivity, itemsByNet, junctionsByNet,
      paths: computeNetPaths({ items, connectivity, layerCount: pcb.board.layerCount, boardThicknessMm: pcb.board.boardThicknessMm ?? DEFAULT_BOARD_THICKNESS_MM }) };
  }

  get items(): readonly CopperItem[] { return this.copper.items; }
  get connectivity(): ConnectivityResult { return this.copper.connectivity; }
  netPath(netId: string) { return this.copper.paths.netPath(netId); }

  graph(netId: string): NetGraph {
    const known = this.graphs.get(netId);
    if (known) return known;
    const graph = buildNetGraph(this.copper.itemsByNet.get(netId) ?? [], this.copper.junctionsByNet.get(netId) ?? []);
    this.graphs.set(netId, graph);
    return graph;
  }

  /** The shortest way over tracks and vias from one pad to another; null when tracks alone do not join them. */
  trackRoute(netId: string, from: BoardPad, to: BoardPad): { lengthMm: number; vias: number } | null {
    const graph = this.graph(netId);
    const start = graph.terminalNode.get(logicalPinKey(from.record.anchor));
    const goal = graph.terminalNode.get(logicalPinKey(to.record.anchor));
    if (start === undefined || goal === undefined) return null;
    const links = new Map<number, Array<{ to: number; mm: number; via: string | null }>>();
    for (const edge of graph.edges) {
      const mm = edge.kind === "copper" ? edge.weightMm : 0;
      const via = edge.kind === "barrel" ? edge.viaKey : null;
      push(links, edge.u, { to: edge.v, mm, via });
      push(links, edge.v, { to: edge.u, mm, via });
    }
    const best = new Map([[start, 0]]);
    const reachedBy = new Map<number, { from: number; via: string | null }>();
    const open = new Set([start]);
    while (open.size) {
      const node = [...open].reduce((a, b) => best.get(b)! < best.get(a)! ? b : a);
      if (node === goal) break;
      open.delete(node);
      for (const link of links.get(node) ?? []) {
        const length = best.get(node)! + link.mm;
        if (length >= (best.get(link.to) ?? Infinity)) continue;
        best.set(link.to, length);
        reachedBy.set(link.to, { from: node, via: link.via });
        open.add(link.to);
      }
    }
    if (!best.has(goal)) return null;
    const vias = new Set<string>();
    for (let step = reachedBy.get(goal); step; step = reachedBy.get(step.from)) if (step.via) vias.add(step.via);
    return { lengthMm: best.get(goal)!, vias: vias.size };
  }
}

export function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function count(amount: number, one: string): string { return `${amount} ${one}${amount === 1 ? "" : "s"}`; }

export function distanceMm(a: PcbPointMm, b: PcbPointMm): number { return Math.hypot(a.x - b.x, a.y - b.y); }

/** Rows beyond the limit the caller gave become findings; without a limit there is nothing to judge. Compared as shown, so that a value equal to the limit is within it. */
export function beyondLimit(
  review: ReviewBoard, limit: keyof typeof LIMITS, what: Finding["what"], rows: ReadonlyArray<{ value: number; row: Fields }>,
): Finding[] {
  const max = review.request.limits[limit];
  if (max === undefined) return [];
  return rows.filter(({ value }) => mm(value) > max).map(({ value, row }) => ({ what, weight: value, row: { ...row, limit: max, limit_from: `limits.${limit}` } }));
}

/** Union-find over any keys. */
export class Groups<K> {
  private readonly parent = new Map<K, K>();
  find(key: K): K {
    let root = key;
    while (this.parent.has(root)) root = this.parent.get(root)!;
    for (let walk = key; walk !== root;) {
      const next = this.parent.get(walk)!;
      this.parent.set(walk, root);
      walk = next;
    }
    return root;
  }
  /** False when both were in one group already. */
  join(a: K, b: K): boolean {
    const [from, to] = [this.find(a), this.find(b)];
    if (from === to) return false;
    this.parent.set(from, to);
    return true;
  }
}
