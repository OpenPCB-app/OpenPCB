import type { PcbCopperLayerId, PcbPointMm } from "../../../sdks/designer";
import type { DrcHole, DrcPad, LegalityContext } from "../../drc/drc-context";
import { FAB_PRESETS } from "../../drc/fab-presets";
import { copperToHoleClearanceMm } from "../../drc/rule-resolver";
import type { RouteProfile, RuleBook } from "./rules";
import { makeShape, NM, type NmShape } from "./shape";
import type {
  AutorouteAvoidArea,
  AutorouteBlockerKind,
  AutorouteRequest,
} from "./types";
import type { ZoneReserve } from "./zone-damage";

export interface Obstacle {
  kind: AutorouteBlockerKind;
  /** Board id, as it goes into a blocker record. */
  id: string;
  netId: string | null;
  /** Copper of this net may touch it; null = nobody's may. */
  passNetId: string | null;
  /** Bit per copper layer of the BOARD, in stack order. */
  layerMask: number;
  layer: PcbCopperLayerId | null;
  shape: NmShape;
  /** Distance a track / via centre keeps from the core, in nm; 0 = ignores it. */
  trackReach: (profile: RouteProfile) => number;
  viaReach: (profile: RouteProfile) => number;
  /** Closer than this a track shows in the mask opening: legal, not wanted. */
  maskReach: (profile: RouteProfile) => number;
}

const none = (): number => 0;

export function padRef(pad: DrcPad): string {
  return pad.anchor.kind === "pad"
    ? `${pad.anchor.placementId}|${pad.anchor.padNumber}`
    : pad.anchor.kind === "freePad"
      ? pad.anchor.freePadId
      : pad.key;
}

function holeRef(hole: DrcHole): string {
  switch (hole.anchor.kind) {
    case "pad":
      return `${hole.anchor.placementId}|${hole.anchor.padNumber}`;
    case "freePad":
      return hole.anchor.freePadId;
    case "freeHole":
      return hole.anchor.freeHoleId;
    case "via":
      return hole.anchor.viaId;
    default:
      return "hole";
  }
}

export function padShape(pad: DrcPad): NmShape {
  if (!pad.exactShape) return makeShape(pad.ring, 0, true);
  return makeShape(pad.rounded.core, pad.rounded.radiusMm, true);
}

export function areaPoints(area: AutorouteAvoidArea): PcbPointMm[] {
  if (area.shape.kind === "polygon") return area.shape.pointsMm;
  const { minMm, maxMm } = area.shape;
  return [
    { x: minMm.x, y: minMm.y },
    { x: maxMm.x, y: minMm.y },
    { x: maxMm.x, y: maxMm.y },
    { x: minMm.x, y: maxMm.y },
  ];
}

/** Everything fixed that new copper has to keep away from. */
export function collectObstacles(
  ctx: LegalityContext,
  rules: RuleBook,
  request: AutorouteRequest,
  boardLayers: readonly PcbCopperLayerId[],
  reserves: readonly ZoneReserve[],
): Obstacle[] {
  const out: Obstacle[] = [];
  const maskOf = (layers: readonly PcbCopperLayerId[]): number =>
    layers.reduce((mask, l) => mask | (1 << boardLayers.indexOf(l)), 0);
  const allLayers = maskOf(boardLayers);
  const half = (p: RouteProfile): number => (p.widthMm / 2) * NM;
  const viaRadius = (p: RouteProfile): number => (p.viaDiameterMm / 2) * NM;
  const drillRadius = (p: RouteProfile): number => (p.viaDrillMm / 2) * NM;

  const copper = (
    base: Pick<Obstacle, "kind" | "id" | "netId" | "passNetId" | "shape">,
    layers: readonly PcbCopperLayerId[],
    tierNetId: string | null,
    kinds: [
      "traceToTrace" | "traceToPad" | "traceToVia",
      "traceToVia" | "padToVia" | "viaToVia",
    ],
    atMm: PcbPointMm,
    maskReach: Obstacle["maskReach"] = none,
  ): void => {
    const widest = (kind: (typeof kinds)[number], p: RouteProfile): number => {
      let nm = 0;
      for (const layer of layers) {
        nm = Math.max(
          nm,
          rules.clearance(kind, layer, p.netId, tierNetId, atMm),
        );
      }
      return nm;
    };
    out.push({
      ...base,
      layerMask: maskOf(layers),
      layer: layers.length === 1 ? layers[0]! : null,
      trackReach: (p) => half(p) + widest(kinds[0], p) + base.shape.radius,
      viaReach: (p) => viaRadius(p) + widest(kinds[1], p) + base.shape.radius,
      maskReach,
    });
  };

  for (const t of ctx.traces) {
    if (!ctx.validCopperLayers.has(t.layer)) continue;
    const tier = ctx.tierNetOf(t);
    for (let i = 1; i < t.pointsMm.length; i += 1) {
      const parts = rules.splitAtAreas(t.pointsMm[i - 1]!, t.pointsMm[i]!);
      for (const { a, b } of parts) {
        copper(
          {
            kind: "trace",
            id: t.id,
            netId: t.netId,
            passNetId: tier,
            shape: makeShape([a, b], t.halfWidthMm, false),
          },
          [t.layer],
          tier,
          ["traceToTrace", "traceToVia"],
          { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        );
      }
    }
  }
  // A via stays out of the mask opening of every pad: solder would run into the
  // barrel there, which is the reason not to put it in the pad itself either.
  // The opening of a square pad grows square, hence √2 at its corners.
  const maskGap =
    (ctx.board.solderMaskExpansionMm * Math.SQRT2 +
      (ctx.fabricator === "custom"
        ? 0
        : (FAB_PRESETS[ctx.fabricator].maskToCopperMm ?? 0))) *
    NM;
  for (const pad of ctx.pads) {
    if (pad.layers.length === 0) continue;
    const tier = ctx.tierNetOf(pad);
    copper(
      {
        kind: "pad",
        id: padRef(pad),
        netId: pad.netId,
        passNetId: tier,
        shape: padShape(pad),
      },
      pad.layers,
      tier,
      ["traceToPad", "padToVia"],
      pad.center,
      (p) => half(p) + padShape(pad).radius + maskGap,
    );
    const outer = pad.layers.filter((l) => l === "F.Cu" || l === "B.Cu");
    if (outer.length > 0) {
      const shape = padShape(pad);
      out.push({
        kind: "pad",
        id: padRef(pad),
        netId: pad.netId,
        passNetId: request.allowViaInPad === true ? tier : null,
        layerMask: maskOf(pad.layers),
        layer: pad.layers.length === 1 ? pad.layers[0]! : null,
        shape,
        trackReach: none,
        viaReach: (p) => viaRadius(p) + shape.radius + maskGap,
        maskReach: none,
      });
    }
  }
  for (const v of ctx.vias) {
    const tier = ctx.tierNetOf(v);
    copper(
      {
        kind: "via",
        id: v.via.id,
        netId: v.netId,
        passNetId: tier,
        shape: makeShape([v.center], v.radiusMm, false),
      },
      v.layers,
      tier,
      ["traceToVia", "viaToVia"],
      v.center,
    );
  }

  const copperToHole = copperToHoleClearanceMm(ctx.designRules) * NM;
  for (const hole of ctx.holes) {
    const shape = hole.slot
      ? makeShape([hole.slot.a, hole.slot.b], hole.slot.widthMm / 2, false)
      : makeShape([hole.center], hole.drillMm / 2, false);
    const bare = hole.kind === "npth";
    out.push({
      kind: "hole",
      id: holeRef(hole),
      netId: hole.netId,
      passNetId: null,
      layerMask: allLayers,
      layer: null,
      shape,
      trackReach: bare ? (p) => half(p) + copperToHole + shape.radius : none,
      viaReach: (p) =>
        shape.radius +
        Math.max(
          bare ? viaRadius(p) + copperToHole : 0,
          drillRadius(p) +
            rules.holeToHole(p.netId, {
              netId: hole.netId,
              isVia: hole.kind === "via",
              atMm: hole.center,
            }),
        ),
      maskReach: none,
    });
  }

  const area = (
    kind: "keepout" | "avoid-area",
    id: string,
    pointsMm: readonly PcbPointMm[],
    layers: readonly PcbCopperLayerId[],
    tracks: boolean,
    vias: boolean,
  ): void => {
    if (pointsMm.length < 3) return;
    out.push({
      kind,
      id,
      netId: null,
      passNetId: null,
      layerMask: maskOf(layers),
      layer: layers.length === 1 ? layers[0]! : null,
      shape: makeShape(pointsMm, 0, true),
      trackReach: tracks ? half : none,
      viaReach: vias ? viaRadius : none,
      maskReach: none,
    });
  };
  for (const keepout of ctx.keepouts) {
    const { tracks, vias } = keepout.restrictions;
    area("keepout", keepout.id, keepout.pointsMm, keepout.layers, tracks, vias);
  }
  request.avoidAreas?.forEach((avoid, i) => {
    const layers = avoid.layers ?? boardLayers;
    area("avoid-area", String(i), areaPoints(avoid), layers, true, true);
  });

  for (const edge of ctx.boardRegion.edges) {
    out.push({
      kind: "board-edge",
      id: edge.ring === 0 ? "outline" : `cutout:${edge.ring - 1}`,
      netId: null,
      passNetId: null,
      layerMask: allLayers,
      layer: null,
      shape: makeShape([edge.a, edge.b], 0, false),
      trackReach: (p) => half(p) + p.edgeMm * NM,
      viaReach: (p) =>
        Math.max(
          viaRadius(p) + p.edgeMm * NM,
          drillRadius(p) + ctx.holeToBoardEdgeMm * NM,
        ),
      maskReach: none,
    });
  }

  for (const r of reserves) {
    const zone = ctx.copperZones.find(
      (z) => z.netId === r.netId && z.layer === r.layer,
    );
    const shape = makeShape(r.pointsMm, r.halfWidthMm, false);
    const gap = (kind: "pourToTrace" | "pourToVia", p: RouteProfile): number =>
      Math.max(
        (zone?.clearanceMm ?? 0) * NM,
        rules.clearance(kind, r.layer, p.netId, r.netId, r.pointsMm[0]!),
      );
    out.push({
      kind: "zone",
      id: zone?.id ?? r.netId,
      netId: r.netId,
      passNetId: r.netId,
      layerMask: maskOf([r.layer]),
      layer: r.layer,
      shape,
      trackReach: (p) => half(p) + gap("pourToTrace", p) + shape.radius,
      viaReach: (p) => viaRadius(p) + gap("pourToVia", p) + shape.radius,
      maskReach: none,
    });
  }
  return out;
}

/** Bins over obstacles; every query is exact geometry, no grid involved. */
export class ObstacleIndex {
  private readonly bins: number[][] = [];
  private readonly columns: number;
  private readonly rows: number;
  private readonly seen: Uint32Array;
  private query = 0;
  private readonly tracks: Float64Array[] = [];
  private readonly vias: Float64Array[] = [];
  private readonly masks: Float64Array[] = [];
  private readonly maxTrack: number[] = [];
  private readonly maxVia: number[] = [];

  constructor(
    readonly obstacles: readonly Obstacle[],
    profiles: readonly RouteProfile[],
    private readonly bounds: {
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
    },
    private readonly bin = 2 * NM,
  ) {
    this.columns = Math.floor((bounds.maxX - bounds.minX) / bin) + 1;
    this.rows = Math.floor((bounds.maxY - bounds.minY) / bin) + 1;
    for (let i = 0; i < this.columns * this.rows; i += 1) this.bins.push([]);
    this.seen = new Uint32Array(obstacles.length);
    obstacles.forEach((o, i) => {
      const s = o.shape;
      this.eachBin(s.minX, s.minY, s.maxX, s.maxY, 0, (b) => b.push(i));
    });
    for (const p of profiles) {
      const track = Float64Array.from(obstacles, (o) => o.trackReach(p));
      const via = Float64Array.from(obstacles, (o) => o.viaReach(p));
      const mask = Float64Array.from(obstacles, (o) => o.maskReach(p));
      this.tracks.push(track);
      this.vias.push(via);
      this.masks.push(mask);
      this.maxTrack.push(
        [...track, ...mask].reduce((a, b) => Math.max(a, b), 0),
      );
      this.maxVia.push(via.reduce((a, b) => Math.max(a, b), 0));
    }
  }

  reach(kind: "track" | "via" | "mask", profile: number): Float64Array {
    return { track: this.tracks, via: this.vias, mask: this.masks }[kind][
      profile
    ]!;
  }

  private eachBin(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    halo: number,
    visit: (bin: number[]) => void,
  ): void {
    const { bounds, bin } = this;
    const clamp = (v: number, n: number): number =>
      Math.min(n - 1, Math.max(0, Math.floor(v / bin)));
    const x0 = clamp(minX - halo - bounds.minX, this.columns);
    const x1 = clamp(maxX + halo - bounds.minX, this.columns);
    const y0 = clamp(minY - halo - bounds.minY, this.rows);
    const y1 = clamp(maxY + halo - bounds.minY, this.rows);
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) visit(this.bins[y * this.columns + x]!);
    }
  }

  /** Obstacles whose inflated copper box meets the box, each once. */
  near(
    kind: "track" | "via",
    profile: number,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    visit: (index: number) => boolean,
  ): void {
    const halo =
      kind === "track" ? this.maxTrack[profile]! : this.maxVia[profile]!;
    this.query += 1;
    let stop = false;
    this.eachBin(
      Math.min(ax, bx),
      Math.min(ay, by),
      Math.max(ax, bx),
      Math.max(ay, by),
      halo,
      (bin) => {
        if (stop) return;
        for (const i of bin) {
          if (this.seen[i] === this.query) continue;
          this.seen[i] = this.query;
          if (visit(i)) {
            stop = true;
            return;
          }
        }
      },
    );
  }
}
