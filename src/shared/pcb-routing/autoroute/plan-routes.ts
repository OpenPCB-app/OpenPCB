import type {
  DesignerPcbProjection,
  DrcRuleCode,
  PcbTrace,
} from "../../../sdks/designer";
import { copperLayersForCount } from "../../../sdks/designer";
import type { LegalityContext } from "../../drc/drc-context";
import { isInternalCopperLayer } from "../../drc/ipc2221-spacing";
import {
  endpointKey,
  looseEnds,
  readBoard,
  stitchingVias,
  withoutCopper,
  type BoardState,
} from "./board-state";
import { refusalsFor, select } from "./check-request";
import { diagnose, type Failure } from "./diagnose";
import { negotiate, polish } from "./negotiate";
import { padRef } from "./obstacles";
import { joinKey, prepareRouter, profileOf, type Wanted } from "./pass";
import {
  refusedCopper,
  without,
  withCopper,
  traceLengthMm,
  type PlacedCopper,
} from "./placed-copper";
import { assemble } from "./result";
import {
  necksIn,
  shapeRoutes,
  type RouteShape,
  type TrackRun,
} from "./route-shape";
import type { NewCopper, Router, RouterCosts } from "./router";
import { acceptedCodes, RuleBook, widthOn } from "./rules";
import { NM } from "./shape";
import type {
  AutorouteHooks,
  AutorouteNeck,
  AutorouteProgress,
  AutorouteRequest,
  AutorouteResult,
  AutorouteStatistics,
} from "./types";
import {
  brokenNets,
  explainDropped,
  lostJoins,
  lostTies,
  openJoins,
  sameGroup,
  zoneDamage,
  withoutHarmful,
  zoneNetsOf,
  type ZoneDamage,
  type ZoneReserve,
} from "./zone-damage";

const DEFAULT_TIME_LIMIT_MS = 120_000;
const MAX_ZONE_ROUNDS = 5;
const MAX_RIP_UP_ROUNDS = 6;

export interface Attempt {
  /** The board with `removed` taken off, before new copper. */
  base: BoardState;
  removed: ReadonlySet<string>;
  wanted: Wanted[];
  /** Pins that new copper cut from their zone and that were routed as well. */
  mended: Wanted[];
  placed: PlacedCopper[];
  /** By join key. */
  failures: Map<string, Failure>;
  after: BoardState;
}

export class RouteRun {
  readonly startedAt: number;
  readonly statistics: AutorouteStatistics = {
    gridStepMm: 0,
    gridNodes: 0,
    searches: 0,
    expansions: 0,
    ripUps: 0,
    iterations: 0,
    elapsedMs: 0,
    stoppedBy: "done",
  };
  private nextId = 1;
  private readonly takenIds: ReadonlySet<string>;
  readonly layers;
  readonly accepted: ReadonlySet<DrcRuleCode>;
  /** What a join without another way may do; see `RouterCosts`. */
  innerPlanes: RouterCosts["innerPlanes"] = "open";
  private cancelled = false;
  private late = false;
  private readonly now: () => number;

  constructor(
    readonly projection: DesignerPcbProjection,
    readonly request: AutorouteRequest,
    private readonly hooks: AutorouteHooks,
  ) {
    this.now = hooks.now ?? (() => performance.now());
    this.startedAt = this.now();
    this.accepted = acceptedCodes(request);
    this.takenIds = new Set([
      ...projection.traces.map((t) => t.id),
      ...projection.vias.map((v) => v.id),
    ]);
    const all = copperLayersForCount(projection.board.layerCount);
    this.layers = all.filter((l) => request.layers?.includes(l) ?? true);
  }

  readonly shouldStop = (): boolean => {
    if (!this.cancelled && this.hooks.shouldCancel?.()) this.cancelled = true;
    const limit = this.request.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS;
    if (this.now() - this.startedAt >= limit) this.late = true;
    return this.cancelled || this.late;
  };

  get isCancelled(): boolean {
    return this.cancelled;
  }

  get isLate(): boolean {
    return this.late;
  }

  elapsed(): number {
    return this.now() - this.startedAt;
  }

  report(progress: AutorouteProgress): void {
    this.hooks.onProgress?.(progress);
  }

  freshId(kind: "trace" | "via"): string {
    for (;;) {
      const id = `autoroute-${kind}-${this.nextId}`;
      this.nextId += 1;
      if (!this.takenIds.has(id)) return id;
    }
  }

  // ── one attempt ───────────────────────────────────────────────────────────

  /**
   * Routes `wanted` on the board without `removed`; legal and proven. New
   * copper makes the zones recede, so after each round the zones are filled
   * again. Pins they no longer join are routed too, with every new route still
   * free to move; where that fails, and where a zone got too narrow, the zone's
   * way is reserved and the routes go round it. What still harms a zone after
   * the last round goes.
   */
  attempt(removed: ReadonlySet<string>, wanted: Wanted[]): Attempt {
    const start = withoutCopper(this.projection, removed);
    const base = readBoard(start);
    const zoneNets = zoneNetsOf(base);
    const mendable = zoneNets.filter(
      (id) => !this.request.excludeNetIds?.includes(id),
    );
    const nothing: Attempt = {
      base,
      removed,
      wanted,
      mended: [],
      placed: [],
      failures: new Map(),
      after: base,
    };
    let best = nothing;
    let bestDamage: ZoneDamage[] = [];
    let bestOpen = Infinity;
    let board = base;
    let earlier: Router | null = null;
    let mended: Wanted[] = [];
    const reserves: ZoneReserve[] = [];
    for (let round = 0; round <= MAX_ZONE_ROUNDS; round += 1) {
      const todo = [...openJoins(board, wanted), ...mended];
      const failures: Attempt["failures"] = new Map();
      const pass = this.pass(board, todo, reserves, failures, earlier);
      if (!pass) break;
      earlier = pass.router;
      const { placed } = pass;
      const after = readBoard(withCopper(start, placed));
      const damage = this.damageOf(base, after, placed);
      const blamed = new Set(damage.flatMap((d) => d.blamed));
      const open = openJoins(after, wanted);
      const lost = open.length + placed.length - without(placed, blamed).length;
      if (lost < bestOpen) {
        bestOpen = lost;
        best = { ...nothing, mended, placed, failures, after };
        bestDamage = damage;
      }
      const byZone = open.some((w) => zoneNets.includes(w.netId));
      if ((!byZone && damage.length === 0) || this.shouldStop()) break;
      // A join is mended with a track once; after that the zone keeps its way.
      const tried = new Set(mended.map((w) => w.netId));
      const lasting = damage.filter(
        (d) => !d.cut || !mendable.includes(d.netId) || tried.has(d.netId),
      );
      reserves.push(...lasting.flatMap((d) => d.reserves));
      const staying = without(
        placed,
        new Set(lasting.flatMap((d) => d.blamed)),
      );
      const zones = new Map(
        zoneNets.map((id) => [
          id,
          readBoard(
            withCopper(
              start,
              staying.filter((p) => p.netId !== id),
            ),
          ),
        ]),
      );
      mended = mendable.flatMap((id) =>
        lostJoins(base, zones.get(id)!).filter((w) => w.netId === id),
      );
      board = {
        ...base,
        airwires: [...zones].flatMap(([id, state]) =>
          state.airwires.filter((w) => w.netId === id),
        ),
        copperOf: (id) => (zones.get(id) ?? base).copperOf(id),
        groupOf: (id, pin) => (zones.get(id) ?? base).groupOf(id, pin),
      };
    }
    return this.withoutDamage(start, best, bestDamage);
  }

  /** The attempt less the new copper that harms a zone. */
  private withoutDamage(
    start: DesignerPcbProjection,
    attempt: Attempt,
    known: ZoneDamage[],
  ): Attempt {
    let { placed, after } = attempt;
    const dropped = new Map<PlacedCopper, Failure>();
    for (let damage = known; damage.length > 0; ) {
      placed = withoutHarmful(placed, damage, dropped);
      after = readBoard(withCopper(start, placed));
      damage = this.damageOf(attempt.base, after, placed);
    }
    const failures = new Map(attempt.failures);
    explainDropped(failures, openJoins(after, attempt.wanted), dropped);
    return { ...attempt, placed, after, failures };
  }

  /** `zoneDamage`; on a big board each part of it takes its time, so it tells. */
  damageOf(
    before: BoardState,
    after: BoardState,
    placed: readonly PlacedCopper[],
  ): ZoneDamage[] {
    return zoneDamage(before, after, placed, () =>
      this.reportProof(placed.length),
    );
  }

  reportProof(routed: number): void {
    this.report({
      phase: "prove",
      iteration: this.statistics.iterations,
      routed,
      total: this.total,
    });
  }

  private total = 0;

  private pass(
    board: BoardState,
    todo: readonly Wanted[],
    reserves: readonly ZoneReserve[],
    failures: Attempt["failures"],
    earlier: Router | null,
  ): { router: Router; placed: PlacedCopper[] } | null {
    const rules = new RuleBook(board.ctx, this.request, this.layers);
    const router = prepareRouter(
      board,
      rules,
      this.request,
      this.layers,
      todo,
      reserves,
      this.innerPlanes,
      this.shouldStop,
    );
    if (!router) return null;
    if (earlier) router.adopt(earlier);
    const total = router.tasks.length;
    this.total = total;
    const iterationsBefore = this.statistics.iterations;
    const outcome = negotiate(router, (iteration, routed) => {
      this.report({
        phase: "route",
        iteration: iterationsBefore + iteration,
        routed,
        total,
      });
    });
    const routedNow = () => router.tasks.filter((t) => t.route).length;
    this.report({
      phase: "clean-up",
      iteration: iterationsBefore + outcome.iterations,
      routed: routedNow(),
      total,
    });
    polish(router);
    const { statistics } = this;
    statistics.iterations += outcome.iterations;
    statistics.stoppedBy =
      outcome.stoppedBy === "stagnation" && routedNow() < total
        ? "stagnation"
        : "done";
    this.reportProof(routedNow());
    const placed = this.emit(router, board.ctx, failures, todo);
    statistics.gridStepMm = router.grid.step / NM;
    statistics.gridNodes = router.grid.cells * router.grid.layers.length;
    statistics.searches += router.search.searches;
    statistics.expansions += router.search.expansions;
    statistics.ripUps += router.ripUps;
    return { router, placed };
  }

  /** Final copper of the pass, less what the DRC gate refuses. */
  private emit(
    router: Router,
    ctx: LegalityContext,
    failures: Attempt["failures"],
    todo: readonly Wanted[],
  ): PlacedCopper[] {
    const shapes = shapeRoutes(router);
    const copper = shapes.map((shape) =>
      shape ? this.toCopper(router, shape) : null,
    );
    copper.forEach((c, i) => {
      const route = router.tasks[i]!.route;
      if (!c || !route) return;
      for (const link of [route.start, route.end]) {
        const on = copper[link.task];
        if (on) c.needs.push(on);
      }
    });
    let placed = copper.filter((c): c is PlacedCopper => c !== null);
    const codes = new Map<PlacedCopper, Set<DrcRuleCode>>();
    for (;;) {
      const refused = refusedCopper(ctx, placed, new Set(), this.accepted);
      if (refused.size === 0) break;
      for (const [p, violations] of refused) {
        const seen = codes.get(p) ?? new Set();
        for (const v of violations) seen.add(v.code);
        codes.set(p, seen);
      }
      placed = without(placed, new Set(refused.keys()));
    }
    for (const task of router.tasks) {
      const own = copper[task.index];
      const joined =
        task.route !== null &&
        (task.route.nodes.length === 0 || (own && placed.includes(own)));
      const refusal = own && codes.get(own);
      if (joined) continue;
      let diagnosis: Failure;
      if (refusal) {
        diagnosis = { reason: "refused-by-drc", violationCodes: [...refusal] };
      } else if (task.route !== null) {
        diagnosis = { reason: "refused-by-drc" };
      } else if (this.isCancelled) diagnosis = { reason: "cancelled" };
      else if (this.shouldStop()) diagnosis = { reason: "time-limit" };
      else diagnosis = diagnose(router, task);
      for (const w of todo) {
        if (w.netId !== task.net.netId) continue;
        const pair = [w.from, w.to].map((e) =>
          router.board.groupOf(w.netId, e),
        );
        if (
          pair.includes(task.fromGroup) &&
          (task.directNm === 0 || pair.includes(task.toGroup))
        ) {
          failures.set(joinKey(w), diagnosis);
        }
      }
    }
    return placed;
  }

  private toCopper(router: Router, shape: RouteShape): PlacedCopper {
    const { net } = shape.task;
    const { profile } = net;
    const cls = router.board.ctx.netClasses.find(
      (c) => c.id === profile.netClassId,
    );
    const pins = new Set<string>();
    for (const g of [shape.task.fromGroup, shape.task.toGroup]) {
      for (const pad of net.groups[g]!.pads) {
        if (pad.anchor.kind === "pad" || pad.anchor.kind === "freePad") {
          pins.add(endpointKey(pad.anchor));
        }
      }
    }
    const toTrace = (run: TrackRun, widthMm: number): PcbTrace => ({
      id: this.freshId("trace"),
      netId: net.netId,
      netClassId: profile.netClassId,
      layer: router.grid.layers[run.layer]!,
      widthMm,
      pointsNm: run.points.map((p) => ({ x: p.x, y: p.y })),
      segmentMode: "manhattan-45",
    });
    const necks = necksIn(shape).map((run) => {
      const { pad, widthMm } = run.neck;
      const trace = toTrace(run, widthMm);
      const currentWidthMm = profile.currentWidthsMm.get(trace.layer) ?? 0;
      const record: AutorouteNeck = {
        netId: net.netId,
        traceId: trace.id,
        padId: padRef(pad),
        layer: trace.layer,
        positionMm: pad.center,
        widthMm,
        lengthMm: traceLengthMm(trace),
        fullWidthMm: widthOn(profile, trace.layer),
        ...(widthMm < currentWidthMm ? { currentWidthMm } : {}),
      };
      return { trace, record };
    });
    return {
      netId: net.netId,
      pins,
      needs: [],
      necks: necks.map((n) => n.record),
      traces: [
        ...shape.runs.map((run) => toTrace(run, widthOn(profile, router.grid.layers[run.layer]!))),
        ...necks.map((n) => n.trace),
      ],
      vias: shape.vias.map((p) => ({
        id: this.freshId("via"),
        netId: net.netId,
        netClassId: profile.netClassId,
        centerMm: { x: p.x / NM, y: p.y / NM },
        diameterMm: profile.viaDiameterMm,
        drillMm: profile.viaDrillMm,
        fromLayer: "F.Cu",
        toLayer: "B.Cu",
        viaType: "through",
        protection: cls?.defaultViaProtection ?? "tented",
        provenance: "route",
      })),
    };
  }

  // ── rip-up of existing copper ─────────────────────────────────────────────

  /**
   * Existing tracks and vias the open joins would have to go through. Copper of
   * a net that is open itself is asked for only when nothing else is in the way.
   */
  copperInTheWay(attempt: Attempt, rippable: ReadonlySet<string>): Set<string> {
    const open = openJoins(attempt.after, attempt.wanted);
    const openNets = new Set(open.map((w) => w.netId));
    for (const spared of [openNets, new Set<string>()]) {
      const ids = this.conflictsWith(attempt, open, rippable, spared);
      if (ids.size > 0 || this.shouldStop()) return ids;
    }
    return new Set();
  }

  private conflictsWith(
    attempt: Attempt,
    open: readonly Wanted[],
    rippable: ReadonlySet<string>,
    spared: ReadonlySet<string>,
  ): Set<string> {
    const found = new Set<string>();
    const { ctx } = attempt.base;
    const soft = [...ctx.traces, ...ctx.vias].filter(
      (item) =>
        item.netId !== null &&
        rippable.has(item.netId) &&
        !spared.has(item.netId),
    );
    if (open.length === 0 || soft.length === 0) return found;
    const idOf = (item: (typeof soft)[number]): string =>
      "via" in item ? item.via.id : item.id;
    const start = withCopper(
      withoutCopper(this.projection, attempt.removed),
      attempt.placed,
    );
    const board = readBoard(withoutCopper(start, new Set(soft.map(idOf))));
    const rules = new RuleBook(board.ctx, this.request, this.layers);
    const router = prepareRouter(
      board,
      rules,
      this.request,
      this.layers,
      open,
      [],
      this.innerPlanes,
      this.shouldStop,
    );
    if (!router) return found;
    const pieces: Array<{ id: string; copper: NewCopper }> = [];
    for (const item of soft) {
      const netId = item.netId!;
      const profile = profileOf(board, router.rules, netId);
      if ("via" in item) {
        const copper = {
          netId,
          profile: {
            ...profile,
            viaDiameterMm: item.radiusMm * 2,
            viaDrillMm: item.via.drillMm,
          },
          segments: [],
          vias: [{ x: item.center.x * NM, y: item.center.y * NM }],
        };
        pieces.push({ id: idOf(item), copper });
        continue;
      }
      const layer = router.grid.layers.indexOf(item.layer);
      if (layer < 0) continue;
      const copper = {
        netId,
        profile: { ...profile, widthMm: item.widthMm, widthsMm: new Map([[item.layer, item.widthMm]]) },
        segments: item.pointsMm.slice(1).map((p, i) => ({
          layer,
          ax: item.pointsMm[i]!.x * NM,
          ay: item.pointsMm[i]!.y * NM,
          bx: p.x * NM,
          by: p.y * NM,
        })),
        vias: [],
      };
      pieces.push({ id: idOf(item), copper });
    }
    for (const { copper } of pieces) router.addSoftCopper(copper);
    for (const task of router.tasks) {
      if (this.shouldStop()) break;
      if (!router.routeTask(task, 4)) continue;
      const mine = router.copperOf(task.net, task.route!);
      for (const { id, copper } of pieces) {
        if (router.conflictPoint(mine, copper)) found.add(id);
      }
    }
    this.statistics.searches += router.search.searches;
    this.statistics.expansions += router.search.expansions;
    return found;
  }

  /** `removed`, and the ends of tracks that hang in the air without it. */
  withLooseEnds(
    board: BoardState,
    removed: ReadonlySet<string>,
    nets: ReadonlySet<string>,
  ): Set<string> {
    const out = new Set(removed);
    const before = looseEnds(board);
    const keep = stitchingVias(board);
    for (;;) {
      const state = readBoard(withoutCopper(this.projection, out));
      const { size } = out;
      for (const id of looseEnds(state)) {
        const netId = this.netOf(id);
        if (netId === null || !nets.has(netId)) continue;
        if (!before.has(id) && !keep.has(id)) out.add(id);
      }
      if (out.size === size) return out;
    }
  }

  private netById: Map<string, string | null> | null = null;

  /** Net of an existing track or via. */
  netOf(id: string): string | null {
    this.netById ??= new Map(
      [...this.projection.traces, ...this.projection.vias].map((i) => [
        i.id,
        i.netId,
      ]),
    );
    return this.netById.get(id) ?? null;
  }

  netsOf(ids: Iterable<string>): Set<string> {
    return new Set([...ids].flatMap((id) => this.netOf(id) ?? []));
  }

  /** All tracks and vias of the nets, less the vias that tie zones together. */
  copperIdsOf(board: BoardState, netIds: ReadonlySet<string>): Set<string> {
    const keep = stitchingVias(board);
    const { traces, vias } = this.projection;
    return new Set(
      [...traces, ...vias]
        .filter((i) => i.netId !== null && netIds.has(i.netId))
        .map((i) => i.id)
        .filter((id) => !keep.has(id)),
    );
  }
}

/**
 * Takes existing copper out of the way of the joins that are still open: first
 * only the pieces they run into, then, if that does not help, all copper of
 * those nets. A step counts only when more is joined and nothing is lost.
 */
function improveByRipUp(
  run: RouteRun,
  board: BoardState,
  first: Attempt,
  rippable: ReadonlySet<string>,
): Attempt {
  let best = first;
  const known = new Set(first.wanted.map(joinKey));
  for (let round = 0; round < MAX_RIP_UP_ROUNDS; round += 1) {
    const open = openJoins(best.after, first.wanted);
    if (open.length === 0 || run.shouldStop()) break;
    const inTheWay = run.copperInTheWay(best, rippable);
    if (inTheWay.size === 0) break;
    const nets = run.netsOf(inTheWay);
    const pieces = new Set([...best.removed, ...inTheWay]);
    const whole = [...pieces, ...run.copperIdsOf(board, nets)];
    let better: Attempt | null = null;
    for (const ids of [pieces, new Set(whole)]) {
      if (better || run.shouldStop()) break;
      run.report({
        phase: "rip-up",
        iteration: run.statistics.iterations,
        routed: best.wanted.length - open.length,
        total: best.wanted.length,
      });
      const touched = run.netsOf(ids);
      const removed = run.withLooseEnds(board, ids, touched);
      const cleared = readBoard(withoutCopper(run.projection, removed));
      const rebuilt = cleared.airwires.filter(
        (w) =>
          touched.has(w.netId) && !known.has(joinKey(w)) && sameGroup(board, w),
      );
      const next = run.attempt(removed, [...first.wanted, ...rebuilt]);
      if (
        openJoins(next.after, first.wanted).length < open.length &&
        lossOf(board, next.after) <= lossOf(board, best.after)
      ) {
        better = next;
      }
    }
    if (!better) break;
    best = better;
  }
  return best;
}

/** What is still open after the rip-up may cut into the inner planes. */
function improveByCrossingPlanes(
  run: RouteRun,
  board: BoardState,
  best: Attempt,
): Attempt {
  const open = openJoins(best.after, best.wanted);
  if (open.length === 0 || run.shouldStop()) return best;
  run.innerPlanes = "last-resort";
  const next = run.attempt(best.removed, best.wanted);
  return openJoins(next.after, best.wanted).length < open.length &&
    lossOf(board, next.after) <= lossOf(board, best.after)
    ? next
    : best;
}

const lossOf = (board: BoardState, after: BoardState): number =>
  lostJoins(board, after).length + lostTies(board, after).length;

/** A net routed from nothing must not come out worse connected than it was. */
function keepRenewedOnlyIfWhole(
  run: RouteRun,
  board: BoardState,
  attempt: Attempt,
  renewed: ReadonlySet<string>,
  wanted: readonly Wanted[],
): Attempt {
  const lost = new Set(
    [...brokenNets(board, attempt.after)].filter((id) => renewed.has(id)),
  );
  if (lost.size === 0 || run.shouldStop()) return attempt;
  const keep = new Set([...renewed].filter((id) => !lost.has(id)));
  // Joins that were open before stay wanted; the net's old copper is back.
  const again = run.attempt(
    run.copperIdsOf(board, keep),
    wanted.filter((w) => !lost.has(w.netId) || !sameGroup(board, w)),
  );
  for (const w of wanted) {
    if (!lost.has(w.netId) || again.wanted.includes(w)) continue;
    again.wanted.push(w);
    const why = attempt.failures.get(joinKey(w));
    if (why) again.failures.set(joinKey(w), why);
  }
  return again;
}

/** The first waypoint that no allowed layer lets the net's track pass. */
function blockedWaypoint(
  run: RouteRun,
  board: BoardState,
  wanted: readonly Wanted[],
  rippable: ReadonlySet<string>,
): number | null {
  const ids = [...run.projection.traces, ...run.projection.vias]
    .filter((i) => i.netId !== null && rippable.has(i.netId))
    .map((i) => i.id);
  const cleared =
    ids.length > 0
      ? readBoard(withoutCopper(run.projection, new Set(ids)))
      : board;
  const router = prepareRouter(
    cleared,
    new RuleBook(cleared.ctx, run.request, run.layers),
    run.request,
    run.layers,
    wanted,
    [],
    "open",
    run.shouldStop,
  );
  const blocked = router?.tasks[0]?.waypoints.find((w) => w.cell < 0);
  return blocked?.index ?? null;
}

/**
 * Routes connections of a board. Pure and synchronous; the same input gives the
 * same output unless a time limit or a cancel cuts the search short.
 */
export function planRoutes(
  projection: DesignerPcbProjection,
  request: AutorouteRequest,
  hooks: AutorouteHooks = {},
): AutorouteResult {
  const run = new RouteRun(projection, request, hooks);
  run.report({ phase: "prepare", iteration: 0, routed: 0, total: 0 });
  const board = readBoard(projection);
  const refusals = refusalsFor(board, request);
  const rules = new RuleBook(board.ctx, request, run.layers);
  const finish = (
    result: Omit<AutorouteResult, "statistics" | "refusals" | "warnings">,
  ): AutorouteResult => {
    if (run.isCancelled) run.statistics.stoppedBy = "cancelled";
    else if (run.isLate) run.statistics.stoppedBy = "time-limit";
    run.statistics.elapsedMs = run.elapsed();
    const { warnings } = rules;
    return { ...result, refusals, warnings, statistics: run.statistics };
  };
  const nothing = {
    status: "none" as const,
    traces: [],
    vias: [],
    removedTraceIds: [],
    removedViaIds: [],
    rippedNetIds: [],
    necks: [],
    connections: [],
  };
  if (refusals.length > 0) return finish(nothing);

  const rippable = new Set(
    request.ripUp === "all"
      ? [...board.ctx.traces, ...board.ctx.vias].flatMap((i) => i.netId ?? [])
      : (request.ripUp?.netIds ?? []),
  );
  for (const netId of request.excludeNetIds ?? []) rippable.delete(netId);

  // Named both to be routed and to be ripped up: routed again from nothing.
  const { connections } = request;
  const renewed = new Set(
    connections.kind === "all" ||
      (connections.kind === "nets" && connections.openOnly)
      ? []
      : connections.kind === "nets"
        ? connections.netIds.filter((id) => rippable.has(id))
        : connections.pairs.flatMap(({ from }) => {
            const netId = board.netOf(from)!;
            return rippable.has(netId) ? [netId] : [];
          }),
  );
  const removed = run.copperIdsOf(board, renewed);
  const start =
    removed.size > 0 ? readBoard(withoutCopper(projection, removed)) : board;
  const selection = select(start, request);
  // A pair request on a renewed net must not cost the net its other joins.
  const lost = start.airwires.filter(
    (w) =>
      renewed.has(w.netId) &&
      connections.kind === "pads" &&
      sameGroup(board, w) &&
      openJoins(start, [w]).length > 0,
  );
  const wanted = [...selection.wanted, ...lost];
  if (request.waypointsMm?.length && wanted.length !== 1) {
    refusals.push({
      code: "waypoints-need-one-connection",
      message: `Waypoints need exactly one open connection, the request has ${wanted.length}`,
    });
    return finish(nothing);
  }
  for (const netId of new Set(wanted.map((w) => w.netId))) {
    profileOf(start, rules, netId);
  }
  if (rules.refusals.length > 0) {
    refusals.push(...rules.refusals);
    return finish(nothing);
  }

  if (request.waypointsMm?.length) {
    const index = blockedWaypoint(run, start, wanted, rippable);
    if (index !== null) {
      refusals.push({
        code: "waypoint-blocked",
        message: `No allowed layer lets this net's track through waypoint ${index}`,
        waypointIndex: index,
      });
      return finish(nothing);
    }
  }

  const hasInnerPlanes = board.ctx.copperZones.some(
    (z) => z.netId !== null && isInternalCopperLayer(z.layer),
  );
  if (hasInnerPlanes && request.layers === undefined) {
    // To take copper up that may go is a way too, and it comes first.
    run.innerPlanes = rippable.size > 0 ? "closed" : "last-resort";
  }
  let best = run.attempt(removed, wanted);
  best = improveByRipUp(run, board, best, rippable);
  if (run.innerPlanes === "closed") {
    best = improveByCrossingPlanes(run, board, best);
  }
  if (removed.size > 0) {
    best = keepRenewedOnlyIfWhole(run, board, best, renewed, wanted);
  }

  return finish(assemble(run, board, best, selection.connected));
}
