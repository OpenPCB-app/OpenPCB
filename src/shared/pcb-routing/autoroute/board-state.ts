import type {
  DesignerPcbProjection,
  PcbCopperLayerId,
  PcbPointMm,
  RatsnestEndpoint,
  RatsnestSegment,
} from "../../../sdks/designer";
import { copperLayersForCount } from "../../../sdks/designer";
import {
  buildDrcContext,
  type DrcContext,
  type DrcPad,
} from "../../drc/drc-context";
import type { CopperPadAnchor } from "../../pcb-connectivity";
import {
  ratsnestFromConnectivity,
  ratsnestNetIds,
} from "../../pcb-connectivity/ratsnest";

/** One zone island of a net. */
export interface IslandPiece {
  /** The zone that poured it; the same in every state of one board. */
  zone: string;
  layer: PcbCopperLayerId;
  rings: ReadonlyArray<ReadonlyArray<PcbPointMm>>;
  areaMm2: number;
}

/** Copper of one net that is already joined. */
export interface CopperGroup {
  pads: DrcPad[];
  traceIds: string[];
  viaIds: string[];
  islands: IslandPiece[];
}

export interface NetCopper {
  netId: string;
  groups: CopperGroup[];
}

/** The board a routing attempt starts from: its copper and what it joins. */
export interface BoardState {
  ctx: DrcContext;
  layers: readonly PcbCopperLayerId[];
  airwires: RatsnestSegment[];
  copperOf(netId: string): NetCopper;
  /** Index into `copperOf(netId).groups`, or -1 when the pin has no copper. */
  groupOf(netId: string, endpoint: RatsnestEndpoint): number;
  netOf(endpoint: RatsnestEndpoint): string | null;
  positionOf(endpoint: RatsnestEndpoint): PcbPointMm | null;
}

/** Tracks and vias that end in nothing, as the DRC judges it. */
export function looseEnds(board: BoardState): Set<string> {
  const { endpointContacts, viaLayerContacts } = board.ctx.connectivity();
  const loose = new Set<string>();
  for (const item of board.ctx.copperItems()) {
    if (item.kind === "trace") {
      const ends = endpointContacts.get(item.key) ?? [];
      if (ends.some((touched) => touched.size === 0)) loose.add(item.id);
    } else if (item.kind === "via") {
      const layers = [...(viaLayerContacts.get(item.key)?.values() ?? [])];
      if (layers.filter((touched) => touched.size > 0).length < 2) {
        loose.add(item.id);
      }
    }
  }
  return loose;
}

/** Vias that nobody drew a track to: they were placed to tie zones together. */
export function stitchingVias(board: BoardState): Set<string> {
  const { viaLayerContacts } = board.ctx.connectivity();
  const manual = new Set(
    board.ctx.vias
      .filter((v) => v.via.provenance === "manual")
      .map((v) => v.via.id),
  );
  const out = new Set<string>();
  for (const item of board.ctx.copperItems()) {
    if (item.kind !== "via") continue;
    const touched = [
      ...(viaLayerContacts.get(item.key)?.values() ?? []),
    ].flatMap((keys) => [...keys]);
    if (
      manual.has(item.id) ||
      (touched.length > 0 && touched.every((key) => key.startsWith("pour:")))
    ) {
      out.add(item.id);
    }
  }
  return out;
}

export function endpointKey(e: RatsnestEndpoint): string {
  return e.kind === "pad"
    ? `pad|${e.placementId}|${e.padNumber}`
    : `free|${e.freePadId}`;
}

function anchorKey(anchor: CopperPadAnchor): string {
  return anchor.kind === "pad"
    ? `pad|${anchor.placementId}|${anchor.padNumber}`
    : `free|${anchor.freePadId}`;
}

export function withoutCopper(
  projection: DesignerPcbProjection,
  removed: ReadonlySet<string>,
): DesignerPcbProjection {
  if (removed.size === 0) return projection;
  return {
    ...projection,
    traces: projection.traces.filter((t) => !removed.has(t.id)),
    vias: projection.vias.filter((v) => !removed.has(v.id)),
  };
}

export function readBoard(projection: DesignerPcbProjection): BoardState {
  const ctx = buildDrcContext(projection);
  const result = ctx.connectivity();
  const items = ctx.copperItems();
  const { board } = projection;
  const airwires = ratsnestFromConnectivity({
    items,
    result,
    records: ctx.copperRecords,
    netNames: new Map(Object.entries(projection.netNames)),
    netClasses: board.netClasses,
    ...(board.perNetClassAssignments
      ? { perNetClassAssignments: board.perNetClassAssignments }
      : {}),
    netIds: ratsnestNetIds({
      padNetIds: new Map(Object.entries(projection.padNets ?? {})),
      freePads: projection.freePads,
    }),
  });

  const padByKey = new Map(ctx.pads.map((p) => [p.key, p]));
  const byNet = new Map<string, typeof items>();
  for (const item of items) {
    if (item.netId === null) continue;
    const list = byNet.get(item.netId) as (typeof items)[number][] | undefined;
    if (list) list.push(item);
    else byNet.set(item.netId, [item]);
  }
  const cache = new Map<string, NetCopper & { pins: Map<string, number> }>();
  const read = (netId: string): NetCopper & { pins: Map<string, number> } => {
    const known = cache.get(netId);
    if (known) return known;
    const mine = byNet.get(netId) ?? [];
    // Every copper shape of one pin is one terminal, whatever joins them.
    const parent = new Map<number, number>();
    const find = (id: number): number => {
      let root = id;
      while (parent.has(root)) root = parent.get(root)!;
      return root;
    };
    const pinComponent = new Map<string, number>();
    let lone = -1;
    const componentOf = mine.map(
      (item) => result.componentOf.get(item.key) ?? lone--,
    );
    mine.forEach((item, i) => {
      if (item.kind !== "pad") return;
      const pin = anchorKey(item.anchor);
      const seen = pinComponent.get(pin);
      if (seen === undefined) pinComponent.set(pin, componentOf[i]!);
      else if (find(seen) !== find(componentOf[i]!)) {
        parent.set(find(componentOf[i]!), find(seen));
      }
    });
    const groups: CopperGroup[] = [];
    const indexOf = new Map<number, number>();
    mine.forEach((item, i) => {
      const root = find(componentOf[i]!);
      let index = indexOf.get(root);
      if (index === undefined) {
        index = groups.length;
        indexOf.set(root, index);
        groups.push({ pads: [], traceIds: [], viaIds: [], islands: [] });
      }
      const group = groups[index]!;
      switch (item.kind) {
        case "pad": {
          // An unplated pad is one item per layer, under a longer key.
          const pin = anchorKey(item.anchor);
          const pad =
            padByKey.get(item.key) ??
            ctx.pads.find(
              (p) =>
                (p.anchor.kind === "pad" || p.anchor.kind === "freePad") &&
                anchorKey(p.anchor) === pin,
            );
          if (pad) group.pads.push(pad);
          break;
        }
        case "trace":
          group.traceIds.push(item.id);
          break;
        case "via":
          group.viaIds.push(item.id);
          break;
        case "pour":
          group.islands.push({
            zone: `${item.layer}|${item.pourIndex}`,
            layer: item.layer,
            rings: item.rings,
            areaMm2: ringArea(item.rings[0] ?? []),
          });
      }
    });
    const pins = new Map<string, number>();
    for (const [pin, component] of pinComponent) {
      pins.set(pin, indexOf.get(find(component))!);
    }
    const copper = { netId, groups, pins };
    cache.set(netId, copper);
    return copper;
  };

  const pinRecords = new Map<
    string,
    { netId: string | null; at: PcbPointMm }
  >();
  for (const record of ctx.copperRecords.pads) {
    const pin = anchorKey(record.anchor);
    if (!pinRecords.has(pin)) {
      pinRecords.set(pin, { netId: record.netId, at: record.center });
    }
  }
  return {
    ctx,
    layers: copperLayersForCount(board.layerCount),
    airwires,
    copperOf: read,
    groupOf: (netId, endpoint) =>
      read(netId).pins.get(endpointKey(endpoint)) ?? -1,
    netOf: (endpoint) => pinRecords.get(endpointKey(endpoint))?.netId ?? null,
    positionOf: (endpoint) => pinRecords.get(endpointKey(endpoint))?.at ?? null,
  };
}

function ringArea(ring: readonly PcbPointMm[]): number {
  let twice = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    twice += a.x * b.y - b.x * a.y;
  }
  return Math.abs(twice) / 2;
}
