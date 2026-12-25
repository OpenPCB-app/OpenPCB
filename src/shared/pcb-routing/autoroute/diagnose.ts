import type { DrcRuleCode } from "../../../sdks/designer";
import { regionContainsPoint } from "../../pcb-geometry/board-region";
import { MinHeap } from "./min-heap";
import type { RouteGrid } from "./grid";
import { conflictsOf } from "./negotiate";
import { nodePoint } from "./net-terminals";
import { POCKET_MM2, type Router, type RouteTask } from "./router";
import { widthOn } from "./rules";
import { NM, pointShapeDistance } from "./shape";
import type {
  AutorouteBlocker,
  AutorouteConnectionRecord,
  AutorouteExit,
} from "./types";

const MAX_BLOCKERS = 8;

/** A track this far away from a shut-in pin counts as out. */
const EXIT_MM = 1.5;

type Diagnosis = Pick<
  AutorouteConnectionRecord,
  "reason" | "blockers" | "reachedMm" | "waypointIndex" | "exit"
>;

/** Why a join has no new copper. */
export type Failure = Diagnosis & {
  violationCodes?: DrcRuleCode[];
};

/** Why a join has no route: what stands in the way, and how far one gets. */
export function diagnose(router: Router, task: RouteTask): Diagnosis {
  const { net } = task;
  for (const g of [task.fromGroup, task.toGroup]) {
    if (
      net.terminals.groups.includes(g) ||
      net.necks.some((n) => n.group === g) ||
      net.islands[g]!.length > 0
    ) {
      continue;
    }
    const pads = net.groups[g]!.pads;
    const onLayer = pads.some((p) =>
      p.layers.some((l) => router.grid.layers.includes(l)),
    );
    if (!onLayer) return { reason: "layer-not-allowed" };
    const pad = pads[0];
    if (!pad) return { reason: "no-path" };
    const at = { x: pad.center.x * NM, y: pad.center.y * NM };
    const { boardRegion } = router.board.ctx;
    const blockers = regionContainsPoint(boardRegion, pad.center)
      ? blockersAt(router, task, [{ ...at, layer: 0, any: true }])
      : [
          {
            kind: "board-edge" as const,
            id: "outline",
            netId: null,
            layer: null,
            positionMm: pad.center,
          },
        ];
    const layer = router.grid.layers.findIndex((l) => pad.layers.includes(l));
    const spot = layer * router.grid.cells + nearestCell(router.grid, at);
    const exit =
      blockers[0]?.kind === "board-edge"
        ? undefined
        : exitOf(router, task, [spot]);
    return { reason: "pad-enclosed", blockers, ...(exit ? { exit } : {}) };
  }

  const before = task.route;
  if (!task.hopeless && router.routeTask(task, 4)) {
    const { route } = task;
    const mine = router.copperOf(net, route!);
    const blockers: AutorouteBlocker[] = [];
    for (const other of conflictsOf(router, task).slice(0, MAX_BLOCKERS)) {
      const at = router.conflictPoint(
        mine,
        router.copperOf(other.net, other.route!),
      )!;
      blockers.push({
        kind: "new-route",
        id: other.net.netId,
        netId: other.net.netId,
        layer: router.grid.layers[at.layer]!,
        positionMm: { x: at.x / NM, y: at.y / NM },
      });
    }
    const shared = new Set(router.sharedNodes(task).tracks);
    const stop = route!.nodes.findIndex((n) => shared.has(n));
    const last = route!.nodes[Math.max(0, stop - 1)];
    router.setRoute(task, before);
    return {
      reason: "congested",
      blockers,
      ...(last !== undefined ? { reachedMm: reached(router, last) } : {}),
    };
  }
  if (router.search.aborted) return { reason: "time-limit" };
  return diagnoseClosed(router, task);
}

/** No path even through other new copper: read the walls of the pocket. */
function diagnoseClosed(router: Router, task: RouteTask): Diagnosis {
  const { grid } = router;
  const { net } = task;
  const field = router.fields[net.profile.index]!.tracks;
  const closed = router.explain(task);
  if (router.search.aborted) return { reason: "time-limit" };
  const stop =
    closed?.waypointIndex === undefined
      ? {}
      : { waypointIndex: closed.waypointIndex };
  if (!closed || closed.nodes.length === 0) {
    const shut = task.waypoints.find(
      (w) => w.cell < 0 && w.index === closed?.waypointIndex,
    );
    return {
      reason: "no-path",
      ...(shut
        ? {
            blockers: blockersAt(router, task, [
              { x: shut.x, y: shut.y, layer: 0, any: true },
            ]),
          }
        : {}),
      ...stop,
    };
  }
  const { nodes, other } = closed;
  const goal = other < 0 ? null : nodePoint(grid, other);
  const farFrom = (n: number): number => {
    if (!goal) return 0;
    const p = nodePoint(grid, n);
    return Math.hypot(p.x - goal.x, p.y - goal.y);
  };
  let nearest = nodes[0]!;
  const walls = new Map<number, number>();
  for (const n of nodes) {
    if (farFrom(n) < farFrom(nearest)) nearest = n;
    const cell = n % grid.cells;
    const ix = cell % grid.width;
    for (const [step, inside] of [
      [1, ix + 1 < grid.width],
      [-1, ix > 0],
      [grid.width, cell + grid.width < grid.cells],
      [-grid.width, cell >= grid.width],
    ] as const) {
      const owner = inside ? field[n + step]! : 0;
      if (owner !== 0 && owner !== net.index) {
        walls.set(n + step, farFrom(n + step));
      }
    }
  }
  const blockers = blockersAt(
    router,
    task,
    [...walls]
      .sort((a, b) => a[1] - b[1])
      .map(([n]) => ({
        ...nodePoint(grid, n),
        layer: Math.floor(n / grid.cells),
        any: false,
      })),
  );
  const enclosed = nodes.length * (grid.step / NM) ** 2 < POCKET_MM2;
  const exit = enclosed ? exitOf(router, task, nodes) : undefined;
  return {
    reason: enclosed ? "pad-enclosed" : "no-path",
    blockers,
    reachedMm: reached(router, nearest),
    ...(exit ? { exit } : {}),
    ...stop,
  };
}

/**
 * The widest way from a pocket to open ground, on its own layers and with the
 * clearances of the rules: at each node the obstacle that leaves the least room
 * decides, and the best way is the one whose tightest node has the most.
 */
function exitOf(
  router: Router,
  task: RouteTask,
  pocket: readonly number[],
): AutorouteExit | undefined {
  const { grid, index, board } = router;
  const { profile, netId } = task.net;
  const half = (profile.widthMm / 2) * NM;
  const reach = index.reach("track", profile.index);
  const room = (node: number): { half: number; clearance: number } => {
    const p = nodePoint(grid, node);
    const layer = grid.layers[Math.floor(node / grid.cells)]!;
    const bit = 1 << board.layers.indexOf(layer);
    const least = { half: EXIT_MM * NM, clearance: 0 };
    index.near("track", profile.index, p.x, p.y, p.x, p.y, (i) => {
      const o = index.obstacles[i]!;
      if (reach[i] === 0 || (o.layerMask & bit) === 0) return false;
      if (o.passNetId === netId) return false;
      const spare = pointShapeDistance(o.shape, p.x, p.y) - reach[i]! + half;
      if (spare < least.half) {
        least.half = spare;
        least.clearance = reach[i]! - half - o.shape.radius;
      }
      return false;
    });
    return least;
  };
  const from = nodePoint(grid, pocket[0]!);
  const open = new MinHeap();
  const tightest = new Map<number, { half: number; clearance: number }>();
  const offer = (node: number, so: { half: number; clearance: number }) => {
    const here = room(node);
    const way = here.half < so.half ? here : so;
    const known = tightest.get(node);
    if (known && known.half >= way.half) return;
    tightest.set(node, way);
    open.push(-way.half, node);
  };
  for (const node of pocket) offer(node, { half: Infinity, clearance: 0 });
  const done = new Set<number>();
  const radius = EXIT_MM * NM + Math.sqrt(pocket.length) * grid.step;
  while (open.size > 0) {
    const node = open.pop();
    if (done.has(node)) continue;
    done.add(node);
    const way = tightest.get(node)!;
    const p = nodePoint(grid, node);
    if (Math.hypot(p.x - from.x, p.y - from.y) > radius) {
      return {
        widthMm: widthOn(profile, grid.layers[Math.floor(node / grid.cells)]!),
        clearanceMm: way.clearance / NM,
        widestMm: Math.max(0, Math.floor((way.half * 2) / 1000) / 1000),
      };
    }
    const cell = node % grid.cells;
    const ix = cell % grid.width;
    for (const [step, inside] of [
      [1, ix + 1 < grid.width],
      [-1, ix > 0],
      [grid.width, cell + grid.width < grid.cells],
      [-grid.width, cell >= grid.width],
    ] as const) {
      if (inside && !done.has(node + step)) offer(node + step, way);
    }
  }
  return undefined;
}

function nearestCell(grid: RouteGrid, at: { x: number; y: number }): number {
  const on = (v: number, n: number): number =>
    Math.min(n - 1, Math.max(0, Math.round(v / grid.step)));
  return (
    on(at.y - grid.originY, grid.height) * grid.width +
    on(at.x - grid.originX, grid.width)
  );
}

function reached(router: Router, node: number) {
  const p = nodePoint(router.grid, node);
  return {
    x: p.x / NM,
    y: p.y / NM,
    layer: router.grid.layers[Math.floor(node / router.grid.cells)]!,
  };
}

/** Fixed objects that keep the task's track off the given points. */
function blockersAt(
  router: Router,
  task: RouteTask,
  points: ReadonlyArray<{ x: number; y: number; layer: number; any: boolean }>,
): AutorouteBlocker[] {
  const { index, board, grid } = router;
  const { profile, netId } = task.net;
  const reach = index.reach("track", profile.index);
  const found = new Map<string, AutorouteBlocker>();
  for (const p of points) {
    if (found.size >= MAX_BLOCKERS) break;
    const bit = p.any ? ~0 : 1 << board.layers.indexOf(grid.layers[p.layer]!);
    index.near("track", profile.index, p.x, p.y, p.x, p.y, (i) => {
      const o = index.obstacles[i]!;
      if (reach[i] === 0 || (o.layerMask & bit) === 0) return false;
      if (o.passNetId === netId) return false;
      const gap = pointShapeDistance(o.shape, p.x, p.y) + o.shape.radius;
      if (gap > reach[i]! + grid.step) return false;
      const key = `${o.kind}|${o.id}`;
      if (!found.has(key)) {
        found.set(key, {
          kind: o.kind,
          id: o.id,
          netId: o.netId,
          layer: o.layer,
          positionMm: { x: p.x / NM, y: p.y / NM },
        });
      }
      return found.size >= MAX_BLOCKERS;
    });
  }
  return [...found.values()];
}
