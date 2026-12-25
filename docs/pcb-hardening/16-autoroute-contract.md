# 16 — Autoroute contract

`src/shared/pcb-routing/autoroute/` routes several nets on several copper layers of one board, on this
machine, without a network. It has two callers: the agent tools (`pcb_route`) and the board editor
(`POST /designs/:designId/pcb/route-proposal`). This file says what a caller may rely on and what it
may not.

## 1. Entry points

- `planRoutes(projection, request, hooks?)` — pure and synchronous. It reads the projection, never
  changes it, and touches no database, clock (`hooks.now` replaces it) or random source.
- `runAutorouteOnWorker({ projection, request }, { signal?, onProgress? })` — the same on a worker
  thread (§6).

Neither applies anything. The result is a proposal: new traces and vias, ids to remove, one record per
connection. The caller commits all of it in one step against the same board revision; a part of it, or
the whole on another revision, has no guarantee.

## 2. Guaranteed

1. **Legal.** The new copper together with the removals went through `checkPendingCopper`
   (07) against the original board, and every violation it reports counts, not only the ones a commit
   refuses. Copper that is named in one is dropped and its connection is reported `unrouted`. There are
   two exceptions: what the request itself asked for, an override that is thinner than the net's class
   (item 5), and `TRACE_CURRENT_WIDTH` at a neck, which `necks` reports (item 10).
2. **Connected.** `routed` means that the connectivity kernel (01), run on the board with the result
   applied and its zones filled again, finds both pins in one component. A path that was searched but
   does not join is not `routed`.
3. **Every open connection has a record**: `routed`, `already-connected`, or `unrouted` with a
   machine-readable reason (§4).
4. **Zones stay whole.** On the zones as they fill again around the new copper, no two pins that were
   joined before are parted, no two zone pieces that a stitching via tied are parted, and no zone has a
   neck below the board's copper width that it did not have before (the `COPPER_CONNECTION_WIDTH` check
   of 11, run by the router itself). Copper that would do this is routed round the place, and dropped
   as `plane-cut` when that fails.
5. **No number of its own.** Clearances, widths, drills, rings, edge and hole distances come from the
   resolver the DRC uses, for the pair of objects. An override below a _minimum_ (board, fabricator,
   DRC rule) is a refusal (`width-below-rule`, …) with no routing at all; it is never raised in
   silence. An override between that minimum and what the net class or its current asks for is used, and
   `warnings` names the class, the nets and both values. A board that raises `NETCLASS_TRACE_WIDTH`
   (or its siblings) to an error has made the class value a minimum.
6. **Nothing is removed that was not allowed.** Without `ripUp`, nothing. With it, only the tracks and
   vias that stand in the way, what is left hanging by that, and, when this does not help, the rest of
   those nets; `rippedNetIds` names them. Vias placed by hand and vias that only tie zones together stay
   unless they are in the way themselves. A net that lost a connection gets its old copper back, also
   after a cancel or a time limit.
7. **Same input, same output**, as long as neither the time limit nor a cancel cut the run short.
8. **A run that was cut short returns what it had**, legal and proven as above. The proof runs after
   the limit, so `timeLimitMs` (120 s unless given) bounds the search and not the call.
9. Points are whole nanometres. Tracks run in steps of 45°, except the stub from a pad centre that lies
   off the grid. Vias are through vias.
10. **A track is as wide as its net asks for, except in a neck at a pad.** Each neck is a trace of its own
    and has a record in `necks`: net, pad, layer, width, length, the width behind it, and
    `currentWidthMm` if the net's current asks for more than the neck has. §3 says when one is made.
11. **Inner planes stay whole while there is another way.** Unless the request names `layers`, a track
    runs through the zone of another net on an inner layer only if its connection, or one that would be
    missing otherwise, cannot be made without that. Copper that `ripUp` allows to remove goes first.
    `crossedPlanes` of a connection says through which zone, on which layer, and how far, also when
    `layers` allowed it.

## 3. Not guaranteed

- **Completion.** The search is heuristic. `unrouted` with `congested` does not prove that the board
  cannot be routed.
- **The shortest or the fewest-via solution.**
- **Anything but copper.** Findings about silkscreen, mask artwork, net length and stubs, that only the
  full DRC computes, are not part of the proof. A via keeps out of the mask opening of every pad, with a
  net or without. A track pays twice its length where it would show in one, so it does that only where
  the way round is longer or closed; then the DRC says `FAB_MASK_TO_COPPER` (a warning).
- **Every way that exists.** A track has to fit the grid: a gap less than about a grid step wider than
  the track and its clearances can be missed. `exit.widestMm` not below `exit.widthMm` says so.
- **Signal integrity.** No pairs, no length matching, no impedance, no return-path analysis beyond
  `planeCostFactor`. One pair at a time is laid by `src/shared/pcb-routing/pair-route.ts`, on the grid,
  obstacles and fields of this router; lengths are matched by `length-tuning.ts` there.
- **A neck at every pad that needs one.** A neck is made only at a pad that the full width cannot leave,
  and only inside the extent that 05 §3.1 gives it, so the DRC has nothing to report. It ends, to a
  micrometre, where the full width fits, and it is as wide as its way allows in steps of 0.01 mm, never
  below the board's, the fabricator's or a scoped rule's minimum. Its way ends at the mask openings of
  the pads beside it, unless not even the narrowest track fits between those: then the clearance alone
  counts. Of several ways the one with the least resistance (length over width) counts, less what stands
  in the way of other nets. It has at most one bend and runs in steps of 45°, so a part turned by another
  angle can stay closed, and so can two rows of fine pads that face each other with no room for the full
  width between them. Then the reason is
  `pad-enclosed`, and `exit.widestMm` says which `widthMm` would get out. A board that raises
  `NETCLASS_TRACE_WIDTH` or `TRACE_CURRENT_WIDTH` to an error has made that width a minimum, for necks
  too. A `widthMm` in the request can be necked like the width of a class.
- **An outer pour in one piece.** A zone on an outer layer is ground that tracks may use at a price (§5
  item 5). Only §2 item 4 protects it.
- **Rules that change along the way.** Clearance rules with an area are followed. A _width or via_ rule
  with an area is read at the pads of the net only; copper that meets such an area elsewhere is
  `refused-by-drc`.
- **Blind and buried vias, arcs, teardrops.**

## 4. Reasons

| Reason                    | Meaning                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| `pad-enclosed`            | the pin cannot be left, not on a neck either, or only into a pocket under 4 mm²              |
| `no-path`                 | fixed copper, holes, keepouts, avoid areas or the edge close every way                       |
| `congested`               | a way exists, but only across other new routes; `blockers` names their nets                  |
| `layer-not-allowed`       | the pin has no copper on an allowed layer                                                    |
| `refused-by-drc`          | found, but the gate refused it; see `violationCodes`                                         |
| `plane-cut`               | every way found parts a zone or narrows it too much; `blockers` names the zone and the place |
| `not-connected`           | legal copper that the connectivity check did not confirm                                     |
| `time-limit`, `cancelled` | the run ended before it was tried, or tried again                                            |

`blockers` holds up to eight objects next to the point where the search got stuck, nearest to the goal
first; it is evidence, not a list of everything that has to move. `reachedMm` is that point. With
waypoints both belong to the leg that failed, and `waypointIndex` names the waypoint it leads to (or,
for the last leg, comes from). With `pad-enclosed`, `exit` gives the width asked for, the clearance at
the narrowest place of the way out, and the widest track that would pass there. A pad off the board is
blocked by `board-edge`.

A request that cannot be meant is refused before any search, with `refusals` and status `none`: unknown
ids, overrides below a minimum, a waypoint off the board (`waypoint-outside-board`) or where no allowed
layer lets the track through (`waypoint-blocked`), both with `waypointIndex`. Waypoints that fall on one
grid node count once; one on the pin a route starts or ends at is met by that.

## 5. How it works

1. **One grid per run**, typed arrays, at most 8 million nodes. The step divides the smallest track
   pitch of the run and is at most an eighth of the finest pad pitch it has to leave; a board too large
   for that gets a coarser step.
2. **One field per routing profile** (width, via and clearances): per node the one net that owns all the
   inflated copper over it, or "blocked". Exact shapes are inflated. Corners reach half a step further, so
   that two legal nodes make a legal edge.
3. **Negotiated congestion**: new routes may overlap at a price that grows each round and leaves a
   memory where they fought. The largest legal state is kept. When it stagnates, each missing route is
   pushed in by moving at most four others, then laid through them all while they settle again. What
   still does not fit is reported. Each search is guided by a map of the board in blocks of 4 x 4 nodes
   that is worked out backwards from the goal first, walls and contested strips included, so it does not
   flood dead ends; a goal that is shut in is found out by a look round it.
4. **Trees**: a branch ends on any copper of the other side. It leaves a track square to it.
5. **Zones**: a net with filled copper is joined to its largest connected fill, pin by pin. New tracks
   make fills recede, so after each round the zones are filled again. Pins they no longer reach are
   routed too; such a pin gets a record of its own even if its net was not asked for (`excludeNetIds`
   forbids it). Where a joint across zones is lost, a neck appears, or a pin cannot be joined again, the
   strip of the zone that has to stay is reserved and the routes go round it, up to five more rounds;
   earlier routes stay in place where that is possible. What still harms a zone after that is dropped.
   Foreign zone copper on an outer layer is no obstacle in itself and costs `1 + planeCostFactor` per
   length. On an inner layer it is closed at first, and vias pass through it. A connection that finds no
   way without it may use it, at eleven times the length. If some are still missing after that, the run
   starts anew with all inner planes open at the price of an outer zone, and is kept if it makes more
   connections. While more than three are missing and planes are still closed, none is pushed in between
   the others (item 3): that takes long, and what so many need is room. In the clean-up a crossing that
   was not needed is taken back, except of a track that another one of its net ends on. With `layers` in
   the request an inner zone costs what an outer one does.
6. **Rip-up of existing copper** serves only connections that cannot be made without it, and is kept only
   if it makes more connections and breaks none. First the pieces in the way go, then whole nets. A net
   that is _named_ in `connections` and allowed is routed again from nothing, except for its stitching
   vias. `{ kind: "all" }` names no net: it asks for every _open_ connection, so with `ripUp: "all"` a
   board that is routed comes back unchanged. `openOnly` asks for the same of the nets it stands with.
7. **Clean-up and proof** (§2) on the final, off-grid copper.

## 6. The worker

The router uses the DRC worker's entry file, so there is one bundle to build and package, in a second
thread of its own: `worker-owner.ts` holds the lifecycle of 09 §3 once, and each client owns an
instance. The two never wait for each other. Differences from the DRC client:

- a run that is cancelled while it works **resolves** with status `cancelled` and its legal copper; one
  that never started rejects with `AutorouteCancelledError`;
- the grace before the thread is terminated is `AUTOROUTE_CANCEL_GRACE_MS` (30 s), because the kept
  copper still has to be proven, and every progress message starts it anew: the proof reports each of
  its steps. A run that is silent for that long is terminated, rejects and returns nothing;
- a caller that wants nothing from a cancelled run passes `discardGraceMs`: the run then rejects, and
  its thread is free for the next one after that time.

`disposeDrcWorker()` stops both.

## 7. Evidence

`src/core/backend/tests/pcb-autoroute.test.ts` (rules, zones, reasons, waypoints, mask, rip-up,
stopping), `pcb-autoroute-necks.test.ts`, `pcb-autoroute-planes.test.ts`,
`pcb-autoroute-benchmark.test.ts` (generated boards and an imported KiCad board),
`pcb-autoroute-worker.test.ts`. The benchmark leaves out its large boards, which take minutes, unless
`OPENPCB_AUTOROUTE_BENCH=full` is set: run it so after a change to the search, the costs or the order of
work. Every result in them passes the full `runDrc` with no error the board
did not have before, open connections apart; a new neck in a zone is such an error.

Work and processor time of whole runs, two layers, one core at 100 % (a busy machine takes longer by
the clock). `expansions` counts grid nodes and map blocks.

| Board                                                   | Connections made | Expansions | CPU                 |
| ------------------------------------------------------- | ---------------- | ---------- | ------------------- |
| 50 parts, 232 pads, 0.8 mm QFP-32, 80 x 60 mm (4 seeds) | 90 of 90 each    | 10–27 M    | 14 s (one measured) |
| 25 parts, one 0.5 mm QFP-48, 50 x 40 mm (5 seeds)       | 389 of 390       | 17–69 M    | 20 to 59 s          |
| 40 parts, one 0.5 mm QFP-48, 60 x 50 mm (3 seeds)       | 285 of 287       | 19–69 M    | 17 to 53 s          |

A crowded board with 0.5 mm pitch therefore takes about 20 s and more, and one or two connections can
stay `congested`: 2 of those 8 boards were not complete. A connection that is missing because the board
is full costs the most, since the search tries every way to push it in before it gives up.

**Planes, four layers.** Ground fills In1.Cu and a supply In2.Cu; every connection is made in all runs.
"Priced" lets every net into an inner plane at twice the length, "last resort" is what §2 item 11 says.

| Board                           | Track in planes, priced        | Last resort | Track length   | Vias      |
| ------------------------------- | ------------------------------ | ----------- | -------------- | --------- |
| 25 parts, QFP-48, 40 x 32 mm, a | 25 mm                          | 0           | 525 → 550 mm   | 59 → 62   |
| 25 parts, QFP-48, 40 x 32 mm, b | 14 mm                          | 0           | 592 → 607 mm   | 55 → 59   |
| 25 parts, QFP-48, 50 x 40 mm, a | 43 mm, one plane in two pieces | 0           | 952 → 986 mm   | 74 → 84   |
| 25 parts, QFP-48, 50 x 40 mm, b | 14 mm                          | 0           | 800 → 803 mm   | 61 → 58   |
| 50 parts, 80 x 60 mm, a         | 18 mm                          | 0           | 1585 → 1603 mm | 148 → 147 |
| 50 parts, 80 x 60 mm, b         | 11 mm                          | 0           | 1540 → 1563 mm | 126 → 127 |

Where the outer layers have room for only a part of the tracks (20 nets between two rows of pads on a
board of 36 mm by 8, 10 or 12 mm, two orders each), 13 of the 120 connections stay open and 18 with
priced planes, and no board has more open than with those. There is about as much track in the planes
(568 and 585 mm), and the six runs take 139 instead of 62 s of processor time.

**A pour on one side of two layers.** `planeCostFactor` 2 against 1: on six crowded boards the pour's
main piece is 1 to 11 % larger and there is 12 to 35 % less track in it, for 0 to 5 % more length and up
to 30 % more vias. A factor of 3 or 5 adds vias and time, and the pour gains little more.

A run on a crowded board of 150 parts with ground on both sides, cancelled after 40 s, needed another
24 to 48 s to prove its copper on a machine that other work kept busy, and was silent for 7 to 15 s of
that at most.
