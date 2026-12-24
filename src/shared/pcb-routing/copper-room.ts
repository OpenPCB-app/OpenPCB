import {
  copperLayersForCount,
  type PcbCopperLayerId,
  type PcbPointMm,
} from "../../sdks/designer";
import type { LegalityContext } from "../drc/drc-context";
import { regionContainsPoint } from "../pcb-geometry/board-region";
import {
  collectObstacles,
  ObstacleIndex,
  type Obstacle,
} from "./autoroute/obstacles";
import { RuleBook, type RouteProfile } from "./autoroute/rules";
import { NM, pointShapeDistance, segmentWithin } from "./autoroute/shape";
import type { AutorouteRefusal, AutorouteRequest } from "./autoroute/types";
import type { PointNm } from "./types";

/** Clearances met to half a nanometre count as met, as in the DRC. */
const TOUCH_NM = 0.4;

export interface CopperSizes {
  widthMm?: number;
  viaDiameterMm?: number;
  viaDrillMm?: number;
}

/** What keeps copper away from a place, and how much is missing there. */
export interface RoomBlocker {
  obstacle: Pick<Obstacle, "kind" | "id" | "netId" | "layer">;
  missingMm: number;
}

/**
 * Whether a track or a via of one net fits at a place, by the clearances the
 * autorouter and the commit gate use. Exact geometry, no grid.
 */
export class CopperRoom {
  readonly layers: readonly PcbCopperLayerId[];
  readonly profile: RouteProfile;
  /** Sizes that a rule of the board does not allow. */
  readonly refusals: readonly AutorouteRefusal[];
  readonly obstacles: readonly Obstacle[];
  /** Least distance between the centres of two vias of this net. */
  readonly viaPitchMm: number;
  private readonly index: ObstacleIndex;
  private readonly rules: RuleBook;

  constructor(
    private readonly ctx: LegalityContext,
    readonly netId: string,
    sizes: CopperSizes = {},
    /** Layers the tracks run on; they decide the least width. */
    trackLayers: readonly PcbCopperLayerId[] = [],
  ) {
    this.layers = copperLayersForCount(ctx.layerCount);
    const request: AutorouteRequest = {
      connections: { kind: "nets", netIds: [netId] },
      ...sizes,
    };
    const rules = new RuleBook(
      ctx,
      request,
      trackLayers.length ? trackLayers : this.layers,
    );
    this.profile = rules.profileFor(
      netId,
      ctx.pads.filter((pad) => pad.netId === netId).map((pad) => pad.center),
    );
    this.rules = rules;
    this.refusals = rules.refusals;
    const holeGapNm = rules.holeToHole(netId, {
      netId,
      isVia: true,
      atMm: null,
    });
    this.viaPitchMm = Math.max(
      this.profile.viaDiameterMm,
      this.profile.viaDrillMm + holeGapNm / NM,
    );
    this.obstacles = collectObstacles(ctx, rules, request, this.layers, []);
    const { minX, minY, maxX, maxY } = ctx.boardRegion.bounds;
    this.index = new ObstacleIndex(this.obstacles, [this.profile], {
      minX: minX * NM,
      minY: minY * NM,
      maxX: maxX * NM,
      maxY: maxY * NM,
    });
  }

  /** Distance the centre of a via of this size keeps from the board edge. */
  get viaToEdgeMm(): number {
    const edge = this.obstacles.find((o) => o.kind === "board-edge");
    return edge ? edge.viaReach(this.profile) / NM : 0;
  }

  /** Distance the centres of two tracks of this net keep side by side. */
  trackPitchMm(layer: PcbCopperLayerId): number {
    const { netId, rules, profile } = this;
    return (
      profile.widthMm +
      rules.clearance("traceToTrace", layer, netId, netId, null) / NM
    );
  }

  /** What stands closest in the way of a via there; copper of its own net does not. */
  viaBlocker(at: PcbPointMm): RoomBlocker | null {
    if (!regionContainsPoint(this.ctx.boardRegion, at)) {
      return {
        obstacle: {
          kind: "board-edge",
          id: "outline",
          netId: null,
          layer: null,
        },
        missingMm: this.viaToEdgeMm,
      };
    }
    const [x, y] = [at.x * NM, at.y * NM];
    const reach = this.index.reach("via", 0);
    let worst: RoomBlocker | null = null;
    this.index.near("via", 0, x, y, x, y, (i) => {
      const o = this.obstacles[i]!;
      if (reach[i] === 0 || o.passNetId === this.netId) return false;
      const missing =
        reach[i]! - o.shape.radius - pointShapeDistance(o.shape, x, y);
      if (missing > TOUCH_NM && missing / NM > (worst?.missingMm ?? 0)) {
        worst = { obstacle: o, missingMm: missing / NM };
      }
      return false;
    });
    return worst;
  }

  /** What a straight track comes too close to; null = it fits. `meets` says which obstacles count. */
  trackBlocker(
    layer: PcbCopperLayerId,
    a: PointNm,
    b: PointNm,
    meets: (obstacle: Obstacle) => boolean,
  ): Obstacle | null {
    const bit = 1 << this.layers.indexOf(layer);
    const reach = this.index.reach("track", 0);
    let found: Obstacle | null = null;
    this.index.near("track", 0, a.x, a.y, b.x, b.y, (i) => {
      const o = this.obstacles[i]!;
      if (reach[i] === 0 || (o.layerMask & bit) === 0 || !meets(o))
        return false;
      if (segmentWithin(o.shape, reach[i]!, a.x, a.y, b.x, b.y)) found = o;
      return found !== null;
    });
    return found;
  }
}
