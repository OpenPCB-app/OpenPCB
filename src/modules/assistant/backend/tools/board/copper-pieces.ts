import type { PcbTrace, PcbVia } from "../../../../../sdks/designer";
import { computeBoardConnectivity } from "../../../../../shared/pcb-connectivity/board-connectivity";
import { computeConnectivity } from "../../../../../shared/pcb-connectivity/connectivity-graph";
import type { CopperItem, PadCopperItem, TraceCopperItem, ViaCopperItem } from "../../../../../shared/pcb-connectivity/copper-items";
import { boundsOverlap, copperTouch, sharedLayers } from "../../../../../shared/pcb-connectivity/touch";
import { zonePourNets } from "../../../../../shared/pcb-areas/pour-params";
import { CONNECT_EPS_MM } from "../../../../../shared/pcb-geometry/tolerance";
import { buildProjectionPours } from "../../../../../shared/rendering/copper-fill/projection-pours";
import { projectPointToSegment } from "../../../../../shared/pcb-geometry/segment-predicates";
import { boxOf, type BoardModel } from "./board-model";

/** Tracks and vias that hang together, seen from pad to pad: a track that goes on behind a pad is another piece. */
export interface CopperPiece {
  traces: PcbTrace[];
  vias: PcbVia[];
  netId: string | null;
  /** The parts whose pads it joins, and the free pads. */
  placementIds: Set<string>;
  freePadIds: Set<string>;
}

/** All tracks and vias of the board in pieces. Zones do not count: a via into a plane ends its piece. */
export function copperPieces(board: BoardModel): CopperPiece[] {
  const { items, result } = computeBoardConnectivity(copperOf(board));
  const pads = items.filter((item): item is PadCopperItem => item.kind === "pad");
  const lines = items.filter((item): item is TraceCopperItem | ViaCopperItem => item.kind === "trace" || item.kind === "via");
  const byNet = new Map<string | null, { pads: PadCopperItem[]; lines: Array<TraceCopperItem | ViaCopperItem> }>();
  const netGroup = (netId: string | null) => { const known = byNet.get(netId) ?? { pads: [], lines: [] }; byNet.set(netId, known); return known; };
  for (const pad of pads) netGroup(pad.netId).pads.push(pad);
  for (const line of lines) netGroup(line.netId).lines.push(line);

  const pieces: CopperPiece[] = [];
  for (const [netId, { pads: ownPads, lines: ownLines }] of byNet) {
    const padsAt = new Map(ownLines.map((line) => [line.key, new Set(ownPads.filter((pad) => touches(line, pad)))]));
    const joins = (a: CopperItem, b: CopperItem): boolean => {
      if (!touches(a, b)) return false;
      if (![...padsAt.get(a.key)!].some((pad) => padsAt.get(b.key)!.has(pad))) return true;
      // Both reach the same pad and meet there. They are one piece only if an end that is on no pad lies on the other.
      return endsOn(a, b) || endsOn(b, a);
    };
    const endsOn = (a: CopperItem, b: CopperItem) => a.kind === "trace" && result.endpointContacts.get(a.key)!.some((contacts) =>
      contacts.has(b.key) && ![...padsAt.get(a.key)!].some((pad) => contacts.has(pad.key)));
    const left = new Set(ownLines);
    for (const start of ownLines) {
      if (!left.delete(start)) continue;
      const members = [start];
      for (const member of members) for (const other of left) if (joins(member, other)) { left.delete(other); members.push(other); }
      const reached = new Set(members.flatMap((member) => [...padsAt.get(member.key)!]));
      const ids = new Set(members.map((member) => member.id));
      pieces.push({ netId, traces: board.pcb.traces.filter((item) => ids.has(item.id)), vias: board.pcb.vias.filter((item) => ids.has(item.id)),
        placementIds: new Set([...reached].flatMap(({ anchor }) => anchor.kind === "pad" ? [anchor.placementId] : [])),
        freePadIds: new Set([...reached].flatMap(({ anchor }) => anchor.kind === "freePad" ? [anchor.freePadId] : [])) });
    }
  }
  return pieces;
}

function touches(a: CopperItem, b: CopperItem): boolean {
  return boundsOverlap(a.bounds, b.bounds, CONNECT_EPS_MM) && sharedLayers(a, b).length > 0 && copperTouch(a, b);
}

function copperOf({ pcb }: BoardModel) {
  return { layerCount: pcb.board.layerCount, placements: pcb.placements, padNetIds: new Map(Object.entries(pcb.padNets ?? {})), freePads: pcb.freePads, traces: pcb.traces, vias: pcb.vias };
}

export interface DeadCopper {
  /** Tracks and vias to take away. */
  ids: Set<string>;
  /** Tracks that are needed up to some point and end nowhere behind it: what is left of them. */
  shortened: Map<string, PcbTrace["pointsNm"]>;
}

/**
 * Of `candidates`, the copper that these nets do not need: it ends nowhere (or is named in `inTheWay`),
 * and every pad and zone stays joined without it.
 */
export function deadCopper(board: BoardModel, netIds: ReadonlySet<string>, candidates: ReadonlySet<string>, inTheWay: ReadonlySet<string>): DeadCopper {
  const { pcb } = board;
  const zoneIds = new Set(pcb.zones.filter((zone) => zone.enabled && zone.netId && netIds.has(zone.netId)).map((zone) => zone.id));
  const pours = zoneIds.size ? buildProjectionPours({ ...pcb, padNets: pcb.padNets ?? {} }, { nets: zonePourNets(pcb.board, pcb.netNames), zoneIds }) : [];
  const { items } = computeBoardConnectivity({ ...copperOf(board),
    pours: pours.flatMap(({ zone, result }) => zone.netId ? [{ layer: zone.layer, netId: zone.netId, result }] : []) });
  const dead: DeadCopper = { ids: new Set(), shortened: new Map() };
  for (const netId of netIds) {
    let own = items.filter((item) => item.netId === netId);
    let state = computeConnectivity(own);
    const take = (next: CopperItem[]): boolean => {
      const without = computeConnectivity(next);
      if (partsWithPads(next, without) > partsWithPads(own, state)) return false;
      own = next;
      state = without;
      return true;
    };
    const needed = new Set<string>();
    for (;;) {
      const next = own.find((item) => (item.kind === "trace" || item.kind === "via") && candidates.has(item.id) && !needed.has(item.id) &&
        (inTheWay.has(item.id) || endsNowhere(item, state)));
      if (!next || (next.kind !== "trace" && next.kind !== "via")) break;
      if (take(own.filter((item) => item !== next))) { dead.ids.add(next.id); dead.shortened.delete(next.id); continue; }
      needed.add(next.id);
      if (next.kind !== "trace") continue;
      let track = next;
      for (const end of [0, 1] as const) {
        if (state.endpointContacts.get(track.key)![end].size) continue;
        const shorter = shortenedAt(track, end, own);
        if (!shorter || !take(own.map((item) => item === track ? shorter : item))) continue;
        track = shorter;
        dead.shortened.set(track.id, track.pointsMm.map(({ x, y }) => ({ x: Math.round(x * 1e6), y: Math.round(y * 1e6) })));
      }
    }
  }
  return dead;
}

/** The track without its loose end: up to the first place where other copper of the net meets it. */
function shortenedAt(track: TraceCopperItem, end: 0 | 1, own: readonly CopperItem[]): TraceCopperItem | null {
  const path = track.pointsMm.map(({ x, y }) => ({ x: Math.round(x * 1e6), y: Math.round(y * 1e6) }));
  if (end === 1) path.reverse();
  const meets = own.flatMap((item) => item === track || item.kind === "pour" || !touches(track, item) ? [] : item.kind === "trace" ? [item.pointsMm[0]!, item.pointsMm.at(-1)!] : [item.center])
    .map(({ x, y }) => ({ x: x * 1e6, y: y * 1e6 }));
  for (let index = 1; index < path.length; index += 1) {
    const [from, to] = [path[index - 1]!, path[index]!];
    const reach = track.halfWidthMm * 1e6;
    const hits = meets.map((point) => projectPointToSegment(point, from, to)).filter((hit) => hit.distance <= reach).map((hit) => hit.t);
    if (!hits.length) continue;
    // Whole steps along the segment keep a diagonal exactly diagonal.
    const length = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
    const steps = Math.round(Math.min(...hits) * length);
    const start = { x: Math.round(from.x + (to.x - from.x) * steps / length), y: Math.round(from.y + (to.y - from.y) * steps / length) };
    const rest = steps === length ? path.slice(index) : [start, ...path.slice(index)];
    if (rest.length < 2) return null;
    const pointsMm = (end === 1 ? rest.reverse() : rest).map(({ x, y }) => ({ x: x / 1e6, y: y / 1e6 }));
    const box = boxOf(pointsMm);
    return { ...track, pointsMm, bounds: { minX: box.minX - track.halfWidthMm, minY: box.minY - track.halfWidthMm, maxX: box.maxX + track.halfWidthMm, maxY: box.maxY + track.halfWidthMm } };
  }
  return null;
}

type Connectivity = ReturnType<typeof computeConnectivity>;

function endsNowhere(item: TraceCopperItem | ViaCopperItem, { endpointContacts, viaLayerContacts }: Connectivity): boolean {
  if (item.kind === "trace") return endpointContacts.get(item.key)!.some((contacts) => contacts.size === 0);
  return [...viaLayerContacts.get(item.key)!.values()].filter((contacts) => contacts.size > 0).length < 2;
}

/** In how many separate pieces the copper leaves the pads and zones of a net. */
function partsWithPads(items: readonly CopperItem[], { componentOf }: Connectivity): number {
  return new Set(items.filter((item) => item.kind === "pad" || item.kind === "pour").map((item) => componentOf.get(item.key))).size;
}
