import type { GridRoute, Router, RouteTask } from "./router";

/** Rounds without a better result before the search gives up. */
const STAGNATION_ROUNDS = 10;
/** With this few joins left over, moving neighbours by hand is quicker. */
const FEW_LEFT = 3;
const STAGNATION_ROUNDS_FEW_LEFT = 4;
const MAX_ROUNDS = 60;
const PRESENT_START = 1;
const PRESENT_START_LATE = 4;
const PRESENT_GROWTH = 1.5;
const PRESENT_MAX = 60;
/** A route may push at most this many others aside in the repair phase. */
const MAX_DISPLACED = 4;

export interface NegotiationOutcome {
  iterations: number;
  stoppedBy: "done" | "stagnation" | "stopped";
}

type Placement = Array<GridRoute | null>;

const placement = (router: Router): Placement =>
  router.tasks.map((t) => t.route);

function restore(router: Router, saved: Placement): void {
  router.tasks.forEach((task, i) => {
    if (task.route !== saved[i]) router.setRoute(task, saved[i]!);
  });
}

/** Tasks whose routes break a clearance against the given one. */
export function conflictsOf(router: Router, task: RouteTask): RouteTask[] {
  if (!task.route || task.route.nodes.length === 0) return [];
  const mine = router.copperOf(task.net, task.route);
  return router.tasks.filter(
    (other) =>
      other.net !== task.net &&
      other.route !== null &&
      other.route.nodes.length > 0 &&
      router.conflictPoint(mine, router.copperOf(other.net, other.route)) !==
        null,
  );
}

/** Few and short joins first: they have the least room to move. */
function routingOrder(router: Router): RouteTask[] {
  return [...router.tasks].sort(
    (a, b) => a.directNm - b.directNm || a.index - b.index,
  );
}

/**
 * Negotiated congestion: every join is routed as if it might share space, then
 * those that do are routed again while sharing gets dearer, until none is left.
 * What cannot be settled is dropped, and tried again against its neighbours.
 *
 * Inner planes of other nets stay closed at first. A join that is missing in
 * the end may cross them at a high price; if that is not enough, everything is
 * laid anew with the planes as cheap as outer zones. `polish` takes back the
 * crossings that were not needed.
 */
export function negotiate(
  router: Router,
  onRound: (iteration: number, legal: number) => void,
): NegotiationOutcome {
  let iterations = 0;
  const count = (legal: number): void => {
    iterations += 1;
    onRound(iterations, legal);
  };
  let stoppedBy = layAll(router, count);
  const unfinished = (): RouteTask[] =>
    router.shouldStop() ? [] : missingTasks(router);
  if (letThroughPlanes(router, unfinished())) {
    repair(router);
    pushMissing(router, count);
  }
  const { length } = unfinished();
  if (length > 0 && router.adopted.size === 0) {
    const before = placement(router);
    if (letThroughPlanes(router, router.tasks)) {
      for (const task of router.tasks) router.setRoute(task, null);
      forget(router);
      const outcome = router.withCheapPlanes(() => layAll(router, count));
      if (missingTasks(router).length < length) {
        stoppedBy = outcome;
      } else {
        restore(router, before);
        if (length > FEW_LEFT) pushMissing(router, count);
      }
    }
  }
  if (router.shouldStop()) stoppedBy = "stopped";
  return { iterations, stoppedBy };
}

/** True if this opens a way that one of the joins did not have before. */
const letThroughPlanes = (
  router: Router,
  tasks: readonly RouteTask[],
): boolean => tasks.filter((t) => router.allowPlanes(t, true)).length > 0;

/** Old fights keep good ground dear. */
function forget(router: Router): void {
  router.search.trackHistory.fill(0);
  router.search.viaHistory.fill(0);
}

function layAll(
  router: Router,
  onRound: (legal: number) => void,
): NegotiationOutcome["stoppedBy"] {
  const settled = router.adopted.size > 0;
  for (const task of routingOrder(router)) {
    if (task.route !== null || task.hopeless) continue;
    if (router.shouldStop()) break;
    // Moving a settled route would open and close other gaps in the zones, and
    // the next round would start over: go round it if that is possible.
    if (settled && router.routeTask(task, Infinity)) continue;
    const found =
      router.routeTask(task, PRESENT_START) ||
      (!router.search.aborted &&
        router.allowPlanes(task, true) &&
        router.routeTask(task, PRESENT_START));
    if (!found && !router.search.aborted) task.hopeless = true;
  }
  const stoppedBy = settle(router, null, PRESENT_START, onRound);
  repair(router);
  pushMissing(router, onRound);
  return stoppedBy;
}

function pushMissing(router: Router, onRound: (legal: number) => void): void {
  // It takes long, and so many lack room. Another way comes first, if any is left.
  if (
    missingTasks(router).length > FEW_LEFT &&
    router.adopted.size === 0 &&
    router.tasks.some((t) => router.mayOpenPlanes(t))
  ) {
    return;
  }
  for (let fresh = false; ; ) {
    let again = false;
    for (const task of missingTasks(router)) {
      if (router.shouldStop()) break;
      if (insist(router, task, onRound)) again = true;
    }
    if (again) continue;
    const { length } = missingTasks(router);
    if (fresh || length === 0 || length > FEW_LEFT) break;
    // The last few get a try without the memory of old fights.
    fresh = true;
    forget(router);
  }
}

/**
 * Reroutes what shares space until nothing does, and leaves the router with the
 * largest legal placement it met. A `pinned` route stays where it is: the
 * others have to move.
 */
function settle(
  router: Router,
  pinned: RouteTask | null,
  presentStart: number,
  onRound: (legal: number) => void,
): NegotiationOutcome["stoppedBy"] {
  const order = routingOrder(router);
  let best: Placement | null = null;
  let bestDropped = Infinity;
  let present = presentStart;
  let stale = 0;
  let stoppedBy: NegotiationOutcome["stoppedBy"] = "done";
  for (let round = 1; ; round += 1) {
    const legal = legalPlacement(router);
    const missing = legal.placement.filter((r) => r === null).length;
    onRound(router.tasks.length - missing);
    if (missing < bestDropped) {
      bestDropped = missing;
      best = legal.placement;
      stale = 0;
    } else {
      stale += 1;
    }
    if (legal.conflicting.size === 0) break;
    if (router.shouldStop()) {
      stoppedBy = "stopped";
      break;
    }
    const settled = router.tasks.filter((t) => t.hopeless).length;
    const patience =
      presentStart === PRESENT_START && bestDropped - settled <= FEW_LEFT
        ? STAGNATION_ROUNDS_FEW_LEFT
        : STAGNATION_ROUNDS;
    if (stale >= patience || round >= MAX_ROUNDS) {
      stoppedBy = "stagnation";
      break;
    }
    present = Math.min(PRESENT_MAX, present * PRESENT_GROWTH);
    for (const task of legal.conflicting) {
      const shared = router.sharedNodes(task);
      for (const n of shared.tracks) router.search.trackHistory[n]! += 0.5;
      for (const c of shared.vias) router.search.viaHistory[c]! += 0.5;
    }
    for (const task of order) {
      if (!legal.conflicting.has(task) || !task.route) continue;
      if (router.shouldStop()) break;
      const shared = router.sharedNodes(task);
      if (shared.tracks.length === 0 && shared.vias.length === 0) continue;
      const moving = router.dependants(task);
      if (pinned && moving.includes(pinned)) continue;
      reroute(router, moving, present);
    }
  }
  restore(router, best!);
  return stoppedBy;
}

/**
 * Lays a missing join through the others and lets them settle around it; if
 * they cannot, all of them settle again, the new one included.
 */
function insist(
  router: Router,
  task: RouteTask,
  onRound: (legal: number) => void,
): boolean {
  const before = placement(router);
  const missing = before.filter((r) => r === null).length;
  for (const pinned of [task, null]) {
    if (router.shouldStop() || !router.routeTask(task, PRESENT_START)) break;
    settle(router, pinned, PRESENT_START_LATE, onRound);
    repair(router);
    if (placement(router).filter((r) => r === null).length < missing) {
      return true;
    }
    restore(router, before);
  }
  return false;
}

function reroute(
  router: Router,
  tasks: readonly RouteTask[],
  present: number,
): boolean {
  for (const t of tasks) router.setRoute(t, null);
  let all = true;
  for (const t of tasks) {
    router.ripUps += 1;
    if (!router.routeTask(t, present)) all = false;
  }
  return all;
}

/** The current placement less the fewest routes that make it legal. */
function legalPlacement(router: Router): {
  placement: Placement;
  conflicting: Set<RouteTask>;
} {
  const suspects = router.tasks.filter((t) => {
    if (!t.route || t.route.nodes.length === 0) return false;
    const shared = router.sharedNodes(t);
    return shared.tracks.length > 0 || shared.vias.length > 0;
  });
  const against = new Map<RouteTask, Set<RouteTask>>();
  const link = (a: RouteTask, b: RouteTask): void => {
    const set = against.get(a);
    if (set) set.add(b);
    else against.set(a, new Set([b]));
  };
  for (const task of suspects) {
    for (const other of conflictsOf(router, task)) {
      link(task, other);
      link(other, task);
    }
  }
  const conflicting = new Set(router.tasks.filter((t) => against.has(t)));
  const kept = placement(router);
  // Greedy cover: drop what frees the most others per route lost with it.
  for (;;) {
    let worst: RouteTask | null = null;
    let worstScore = 0;
    for (const task of conflicting) {
      if (kept[task.index] === null) continue;
      let count = 0;
      for (const other of against.get(task)!) {
        if (kept[other.index] !== null) count += 1;
      }
      const score = count / router.dependants(task).length;
      if (score > worstScore) {
        worstScore = score;
        worst = task;
      }
    }
    if (!worst) break;
    for (const t of router.dependants(worst)) kept[t.index] = null;
  }
  return { placement: kept, conflicting };
}

const missingTasks = (router: Router): RouteTask[] =>
  routingOrder(router).filter((t) => t.route === null && !t.hopeless);

/**
 * Starting from a legal placement: put the missing joins in where they fit, and
 * where they do not, let one push a few others aside if those find a new way.
 */
export function repair(router: Router): void {
  for (const task of missingTasks(router)) {
    if (router.shouldStop()) return;
    router.routeTask(task, Infinity);
  }
  for (let pass = 0; pass < 3; pass += 1) {
    let improved = false;
    for (const task of missingTasks(router)) {
      if (router.shouldStop()) return;
      if (pushIn(router, task)) improved = true;
    }
    if (!improved) return;
  }
}

function pushIn(router: Router, task: RouteTask): boolean {
  const before = placement(router);
  for (const present of [4, 20]) {
    if (!router.routeTask(task, present)) break;
    const displaced = new Set<RouteTask>();
    for (const other of conflictsOf(router, task)) {
      for (const t of router.dependants(other)) displaced.add(t);
    }
    if (displaced.size > 0 && displaced.size <= MAX_DISPLACED) {
      const order = [...displaced].sort(
        (a, b) => a.directNm - b.directNm || a.index - b.index,
      );
      if (reroute(router, order, Infinity)) return true;
    } else if (displaced.size === 0) {
      return true;
    }
    restore(router, before);
    if (router.shouldStop()) return false;
  }
  return false;
}

/**
 * Takes every route up once more and lets it find its best way between the
 * others as they now lie: this removes the detours and vias that were only
 * needed while the space was contested.
 */
export function polish(router: Router): void {
  forget(router);
  for (const task of routingOrder(router)) {
    if (router.shouldStop()) return;
    const { route } = task;
    if (!route || route.nodes.length === 0) continue;
    if (router.adopted.has(route)) continue;
    if (router.dependants(task).length > 1) continue;
    router.setRoute(task, null);
    if (router.allowPlanes(task, false)) {
      if (router.routeTask(task, Infinity)) continue;
      router.allowPlanes(task, true);
    }
    if (!router.routeTask(task, Infinity)) router.setRoute(task, route);
  }
}
