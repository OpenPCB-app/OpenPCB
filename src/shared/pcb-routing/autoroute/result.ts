import {
  endpointKey,
  looseEnds,
  readBoard,
  stitchingVias,
  withoutCopper,
  type BoardState,
} from "./board-state";
import { joinKey, type Wanted } from "./pass";
import {
  refusedCopper,
  traceLengthMm,
  without,
  withCopper,
  type PlacedCopper,
} from "./placed-copper";
import type { Failure } from "./diagnose";
import type { Attempt, RouteRun } from "./plan-routes";
import { planeCrossings } from "./plane-crossings";
import type { AutorouteConnectionRecord, AutorouteResult } from "./types";
import {
  brokenNets,
  explainDropped,
  lostTies,
  openJoins,
  sameGroup,
  withoutHarmful,
} from "./zone-damage";

interface Proven {
  placed: PlacedCopper[];
  removed: ReadonlySet<string>;
  after: BoardState;
  dropped: ReadonlyMap<PlacedCopper, Failure>;
}

/**
 * One proof of the whole result against the board as it was, removals and all.
 * A net that is worse connected than before gets its old copper back, and new
 * copper that harms a zone goes, so a run can never leave the board worse
 * connected, whatever stopped the search. Every turn takes something away, so
 * it ends, at the latest with the board as it was.
 */
function prove(run: RouteRun, board: BoardState, attempt: Attempt): Proven {
  const dropped = new Map<PlacedCopper, Failure>();
  let placed = [...attempt.placed];
  let removed = new Set(attempt.removed);
  let after = attempt.after;
  for (;;) {
    run.reportProof(placed.length);
    const refused = refusedCopper(board.ctx, placed, removed, run.accepted);
    if (refused.size > 0) {
      for (const [p, violations] of refused) {
        dropped.set(p, {
          reason: "refused-by-drc",
          violationCodes: [...new Set(violations.map((v) => v.code))],
        });
      }
      placed = without(placed, new Set(refused.keys()));
      continue;
    }
    if (placed.length === 0) removed = new Set();
    after =
      placed.length === attempt.placed.length &&
      removed.size === attempt.removed.size
        ? attempt.after
        : readBoard(withCopper(withoutCopper(run.projection, removed), placed));
    const ripped = run.netsOf(removed);
    const broken = new Set(
      [...brokenNets(board, after)].filter((id) => ripped.has(id)),
    );
    if (broken.size > 0) {
      removed = new Set(
        [...removed].filter((id) => !broken.has(run.netOf(id)!)),
      );
      placed = placed.filter((p) => !broken.has(p.netId));
      continue;
    }
    const damage = run.damageOf(board, after, placed);
    if (damage.length === 0) break;
    placed = withoutHarmful(placed, damage, dropped);
  }
  return withoutLooseEnds(run, board, { placed, removed, after, dropped });
}

/** Takes off what ends in the air now and did not before. */
function withoutLooseEnds(
  run: RouteRun,
  board: BoardState,
  proven: Proven,
): Proven {
  const before = looseEnds(board);
  const keep = stitchingVias(board);
  let best = proven;
  for (;;) {
    const ripped = run.netsOf(best.removed);
    const loose = new Set(
      [...looseEnds(best.after)].filter((id) => {
        if (before.has(id) || keep.has(id)) return false;
        const netId = run.netOf(id);
        return netId === null || ripped.has(netId);
      }),
    );
    if (loose.size === 0) return best;
    const placed = best.placed
      .map((p) => ({
        ...p,
        traces: p.traces.filter((t) => !loose.has(t.id)),
        vias: p.vias.filter((v) => !loose.has(v.id)),
      }))
      .filter((p) => p.traces.length + p.vias.length > 0);
    const removed = new Set([
      ...best.removed,
      ...[...loose].filter((id) => run.netOf(id) !== null),
    ]);
    const after = readBoard(
      withCopper(withoutCopper(run.projection, removed), placed),
    );
    const worse =
      after.airwires.length > best.after.airwires.length ||
      lostTies(best.after, after).length > 0 ||
      run.damageOf(board, after, placed).length > 0;
    if (worse) return best;
    best = { ...best, placed, removed, after };
  }
}

/** The proven copper, and a record per join. */
export function assemble(
  run: RouteRun,
  board: BoardState,
  attempt: Attempt,
  connected: readonly Wanted[],
): Omit<AutorouteResult, "statistics" | "refusals" | "warnings"> {
  const { placed, removed, after, dropped } = prove(run, board, attempt);
  const failures = new Map(attempt.failures);
  explainDropped(failures, openJoins(after, attempt.wanted), dropped);

  const records: AutorouteConnectionRecord[] = connected.map((w) => ({
    ...describe(board, w),
    status: "already-connected",
  }));
  const claimed = new Set<PlacedCopper>();
  const copperFor = (w: Wanted): PlacedCopper[] => {
    const pins = [endpointKey(w.from), endpointKey(w.to)];
    const direct = placed.filter(
      (p) =>
        p.netId === w.netId &&
        !claimed.has(p) &&
        pins.every((k) => p.pins.has(k)),
    );
    const own =
      direct.length > 0
        ? direct
        : placed.filter(
            (p) =>
              p.netId === w.netId &&
              !claimed.has(p) &&
              pins.some((k) => p.pins.has(k)),
          );
    for (const p of own) claimed.add(p);
    return own;
  };
  const wantedKeys = new Set(attempt.wanted.map(joinKey));
  const mended = attempt.mended.filter(
    (w) => !wantedKeys.has(joinKey(w)) && sameGroup(after, w),
  );
  for (const w of [...attempt.wanted, ...mended]) {
    if (sameGroup(after, w)) {
      const own = copperFor(w);
      if (own.length === 0 && sameGroup(board, w)) {
        // Asked to be routed anew, but the old copper had to stay.
        records.push({
          ...describe(board, w),
          status: "already-connected",
          ...failures.get(joinKey(w)),
        });
        continue;
      }
      const traces = own.flatMap((p) => p.traces);
      const crossed = planeCrossings(board.ctx, traces);
      records.push({
        ...describe(board, w),
        status: "routed",
        lengthMm: traces.reduce((sum, t) => sum + traceLengthMm(t), 0),
        viaCount: own.reduce((n, p) => n + p.vias.length, 0),
        layers: [...new Set(traces.map((t) => t.layer))],
        traceIds: traces.map((t) => t.id),
        viaIds: own.flatMap((p) => p.vias.map((v) => v.id)),
        ...(crossed.length > 0 ? { crossedPlanes: crossed } : {}),
      });
      continue;
    }
    const failure = failures.get(joinKey(w));
    records.push({
      ...describe(board, w),
      status: "unrouted",
      ...(failure ?? {
        reason: run.isCancelled
          ? ("cancelled" as const)
          : run.isLate
            ? ("time-limit" as const)
            : ("not-connected" as const),
      }),
    });
  }

  const open = records.filter((r) => r.status === "unrouted").length;
  const routed = records.filter((r) => r.status === "routed").length;
  return {
    status: run.isCancelled
      ? "cancelled"
      : open === 0
        ? "complete"
        : routed > 0
          ? "partial"
          : "none",
    traces: placed.flatMap((p) => p.traces),
    vias: placed.flatMap((p) => p.vias),
    removedTraceIds: run.projection.traces
      .filter((t) => removed.has(t.id))
      .map((t) => t.id),
    removedViaIds: run.projection.vias
      .filter((v) => removed.has(v.id))
      .map((v) => v.id),
    rippedNetIds: [...run.netsOf(removed)],
    necks: placed.flatMap((p) =>
      p.necks.filter((n) => p.traces.some((t) => t.id === n.traceId)),
    ),
    connections: records,
  };
}

function describe(
  board: BoardState,
  w: Wanted,
): Omit<AutorouteConnectionRecord, "status"> {
  const a = board.positionOf(w.from);
  const b = board.positionOf(w.to);
  return {
    netId: w.netId,
    from: w.from,
    to: w.to,
    directMm: a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
    lengthMm: 0,
    viaCount: 0,
    layers: [],
    traceIds: [],
    viaIds: [],
  };
}
