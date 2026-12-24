import type {
  PcbCopperLayerId,
  PcbPointMm,
  RatsnestEndpoint,
} from "../../../sdks/designer";
import { endpointKey, type BoardState } from "./board-state";
import { chooseGrid } from "./grid";
import { collectObstacles, ObstacleIndex } from "./obstacles";
import { Router, type RouterCosts, type TaskPlan } from "./router";
import type { RuleBook } from "./rules";
import { NM } from "./shape";
import type { AutorouteRequest } from "./types";
import type { ZoneReserve } from "./zone-damage";

/** One join the caller wants, between two pins. */
export interface Wanted {
  netId: string;
  from: RatsnestEndpoint;
  to: RatsnestEndpoint;
}

export const joinKey = (w: Wanted): string =>
  `${w.netId}|${endpointKey(w.from)}|${endpointKey(w.to)}`;

const DEFAULT_VIA_COST_MM = 3;
const DEFAULT_PLANE_COST_FACTOR = 2;
const LAST_RESORT_PLANE_COST_FACTOR = 10;

/**
 * The joins to route for a list of wanted pin pairs. A net with zone copper is
 * joined to its zone, pin group by pin group, instead of pin to pin.
 */
function plansFor(
  board: BoardState,
  wanted: readonly Wanted[],
  waypointsMm: readonly PcbPointMm[],
): TaskPlan[] {
  const plans: TaskPlan[] = [];
  const zoneJoins = new Set<string>();
  for (const w of wanted) {
    const a = board.groupOf(w.netId, w.from);
    const b = board.groupOf(w.netId, w.to);
    if (a < 0 || b < 0 || a === b) continue;
    const { groups } = board.copperOf(w.netId);
    let hub = -1;
    let hubArea = 0;
    groups.forEach((group, g) => {
      const area = group.islands.reduce((sum, i) => sum + i.areaMm2, 0);
      if (area > hubArea) {
        hubArea = area;
        hub = g;
      }
    });
    if (hub < 0 || waypointsMm.length > 0) {
      const p = board.positionOf(w.from)!;
      const q = board.positionOf(w.to)!;
      plans.push({
        key: joinKey(w),
        netId: w.netId,
        fromGroup: a,
        toGroup: b,
        directMm: Math.hypot(p.x - q.x, p.y - q.y),
        waypointsMm,
      });
      continue;
    }
    for (const g of [a, b]) {
      const key = `${w.netId}|${g}`;
      if (g === hub || zoneJoins.has(key)) continue;
      zoneJoins.add(key);
      const pads = groups[g]!.pads.map((p) => p.key).sort();
      plans.push({
        key: `${w.netId}|zone|${pads[0] ?? g}`,
        netId: w.netId,
        fromGroup: g,
        toGroup: hub,
        directMm: 0,
        waypointsMm: [],
      });
    }
  }
  return plans;
}

/** Everything one routing pass over one state of the board needs. */
export function prepareRouter(
  board: BoardState,
  rules: RuleBook,
  request: AutorouteRequest,
  trackLayers: readonly PcbCopperLayerId[],
  wanted: readonly Wanted[],
  reserves: readonly ZoneReserve[],
  innerPlanes: RouterCosts["innerPlanes"],
  shouldStop: () => boolean,
): Router | null {
  const plans = plansFor(board, wanted, request.waypointsMm ?? []);
  if (plans.length === 0) return null;
  const netIds = [...new Set(plans.map((p) => p.netId))];
  for (const netId of netIds) profileOf(board, rules, netId);

  const zoneLayers = new Set(
    netIds.flatMap((netId) =>
      board
        .copperOf(netId)
        .groups.flatMap((g) => g.islands.map((i) => i.layer)),
    ),
  );
  const layers = board.layers.filter(
    (l) => trackLayers.includes(l) || zoneLayers.has(l),
  );
  const { bounds } = board.ctx.boardRegion;
  const area = {
    minX: bounds.minX * NM,
    minY: bounds.minY * NM,
    maxX: bounds.maxX * NM,
    maxY: bounds.maxY * NM,
  };
  const grid = chooseGrid({
    ...area,
    layers,
    trackPitch: Math.min(
      ...rules.profiles.map(
        (p) =>
          p.widthMm * NM +
          rules.clearance("traceToTrace", layers[0]!, p.netId, p.netId, null),
      ),
    ),
    padPitch: finestPitch(board, new Set(netIds)),
  });
  const index = new ObstacleIndex(
    collectObstacles(board.ctx, rules, request, board.layers, reserves),
    rules.profiles,
    area,
  );
  return new Router(
    board,
    grid,
    rules,
    index,
    plans,
    layers.reduce(
      (mask, l, i) => (trackLayers.includes(l) ? mask | (1 << i) : mask),
      0,
    ),
    {
      viaMm: request.viaCostMm ?? DEFAULT_VIA_COST_MM,
      planeFactor: request.planeCostFactor ?? DEFAULT_PLANE_COST_FACTOR,
      innerPlaneFactor:
        request.planeCostFactor ??
        (innerPlanes === "open"
          ? DEFAULT_PLANE_COST_FACTOR
          : LAST_RESORT_PLANE_COST_FACTOR),
      innerPlanes,
    },
    shouldStop,
  );
}

export function profileOf(board: BoardState, rules: RuleBook, netId: string) {
  const pads = board.copperOf(netId).groups.flatMap((g) => g.pads);
  return rules.profileFor(
    netId,
    pads.map((p) => p.center),
  );
}

/** Smallest centre distance in a part that a routed net has a pad on, in nm. */
function finestPitch(board: BoardState, netIds: ReadonlySet<string>): number {
  const byPart = new Map<
    string,
    Array<{ x: number; y: number; own: boolean }>
  >();
  for (const pad of board.ctx.pads) {
    if (pad.anchor.kind !== "pad") continue;
    const list = byPart.get(pad.anchor.placementId) ?? [];
    list.push({
      ...pad.center,
      own: pad.netId !== null && netIds.has(pad.netId),
    });
    byPart.set(pad.anchor.placementId, list);
  }
  let finest = Infinity;
  for (const pads of byPart.values()) {
    for (let i = 0; i < pads.length; i += 1) {
      if (!pads[i]!.own) continue;
      for (let j = 0; j < pads.length; j += 1) {
        if (i === j) continue;
        const d = Math.hypot(pads[i]!.x - pads[j]!.x, pads[i]!.y - pads[j]!.y);
        // Shapes of one pin lie on top of each other; that is no pitch.
        if (d > 0.1) finest = Math.min(finest, d);
      }
    }
  }
  return finest * NM;
}
