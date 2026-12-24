import type {
  DesignerPcbProjection,
  RatsnestSegment,
} from "../../../../../sdks";
import {
  buildBoardRegion,
  regionContainsPoint,
} from "../../../../../shared/pcb-geometry/board-region";
import type { PcbSelection } from "../pcb-selection";

/** Every net that a selected part, track, via, pad or zone is on. */
export function netsOfSelection(
  projection: DesignerPcbProjection,
  selection: PcbSelection,
): Set<string> {
  const nets = new Set<string>();
  for (const [pad, netId] of Object.entries(projection.padNets ?? {})) {
    if (selection.placementIds.has(pad.slice(0, pad.indexOf("|")))) {
      nets.add(netId);
    }
  }
  for (const [items, ids] of [
    [projection.traces, selection.traceIds],
    [projection.vias, selection.viaIds],
    [projection.freePads, selection.freePadIds],
    [projection.zones, selection.zoneIds],
  ] as const) {
    for (const { id, netId } of items) {
      if (netId && ids?.has(id)) nets.add(netId);
    }
  }
  return nets;
}

function hasTwoPadsOnOneNet({
  padNets,
  freePads,
}: DesignerPcbProjection): boolean {
  const seen = new Set<string>();
  for (const netId of [
    ...Object.values(padNets ?? {}),
    ...freePads.map((pad) => pad.netId),
  ]) {
    if (!netId) continue;
    if (seen.has(netId)) return true;
    seen.add(netId);
  }
  return false;
}

/** Each name once, R2 before R10. */
export function sortedNames(names: Iterable<string>): string[] {
  return [...new Set(names)].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
}

/** What one press of the button routes. */
export interface AutorouteScope {
  /** Null = the whole board. Chosen nets with nothing open are left out. */
  netIds: string[] | null;
  /** Names of the nets, when they were chosen. */
  netNames: string[];
  connections: number;
  /** Parts beside the board, and the connections that wait for them. */
  partsToPlace: string[];
  waiting: number;
  /** Whether the schematic asks for any connection on this board. */
  isWired: boolean;
}

export function autorouteScope(
  projection: DesignerPcbProjection,
  netIds: ReadonlySet<string> | null,
): AutorouteScope {
  const open = projection.ratsnest.filter((r) => netIds?.has(r.netId) ?? true);
  const { outline, cutouts } = projection.board;
  const region = buildBoardRegion(outline, cutouts ?? []);
  const references = new Map(
    projection.placements.map((p) => [p.id, p.reference]),
  );
  const partsToPlace = new Set<string>();
  const isWaiting = ({ from, to, fromMm, toMm }: RatsnestSegment): boolean => {
    const outside = [
      { end: from, at: fromMm },
      { end: to, at: toMm },
    ].filter(({ at }) => !regionContainsPoint(region, at));
    for (const { end } of outside) {
      const reference =
        end.kind === "pad" ? references.get(end.placementId) : undefined;
      if (reference) partsToPlace.add(reference);
    }
    return outside.length > 0;
  };
  const waiting = open.filter(isWaiting).length;
  const openNets = netIds ? [...new Set(open.map((r) => r.netId))] : null;
  return {
    netIds: openNets,
    netNames: (openNets ?? []).map((id) => projection.netNames[id] ?? id),
    connections: open.length,
    partsToPlace: sortedNames(partsToPlace),
    waiting,
    isWired: hasTwoPadsOnOneNet(projection),
  };
}
