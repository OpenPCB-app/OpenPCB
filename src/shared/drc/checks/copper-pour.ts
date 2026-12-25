import { copperTouch, pourItemKey } from "../../pcb-connectivity";
import type { EffectiveCopperZone } from "../../pcb-areas";
import type { CopperFillIsland } from "../../rendering/copper-fill/copper-fill-geometry";
import type { PcbCopperLayerId, PcbPointMm } from "../../../sdks/designer";
import { SHORT_EPS_MM } from "../../pcb-geometry/tolerance";
import { aabbGap, type DrcContext, type DrcPad } from "../drc-context";
import { padPadGap } from "../pair-gap";
import type { DrcViolationDraft } from "../types";
import { zoneDisplayName } from "../zone-label";

const ORIGIN: PcbPointMm = { x: 0, y: 0 };

/** Where a zone's own violations are marked: its first vertex, else the board. */
function zoneLocation(ctx: DrcContext, zone: EffectiveCopperZone): PcbPointMm {
  if (zone.region.kind === "polygon") {
    return zone.region.pointsMm[0] ?? ctx.outlineRing[0] ?? ORIGIN;
  }
  return ctx.outlineRing[0] ?? ORIGIN;
}

/**
 * Copper-pour DRC (copper-pour contract §10): the pours are filled ONCE per run
 * by `ctx.pourResults()`, so the islands judged here are exactly the islands
 * connectivity, the Gerber and the snapshot ship. The verdicts:
 *
 *  - `ZONE_FILL_FAILED` — the kernel bailed (§8). The zone ships no copper for
 *    a reason that is not its geometry, so this is an error and never waivable.
 *  - `ZONE_EMPTY_FILL` — `ok` with zero islands: a legitimate "this zone pours
 *    nothing" (off-board, swallowed by clearance, eroded by min width).
 *  - `ISOLATED_COPPER_ISLAND` — a kept island whose S1 COMPONENT contains no
 *    pad (audit B3-10). The kernel's `attached` flag is the island-REMOVAL
 *    criterion — it says the island touches same-net bare copper, which a
 *    floating trace stub satisfies. Electrical deadness is a question about the
 *    component, and only `ctx.connectivity()` can answer it.
 *
 *  - `STARVED_THERMAL` — a pad its thermal relief joins to the net's copper by
 *    fewer than `MIN_THERMAL_SPOKES` bridges (§6).
 *
 * Net-less zones (§3.2) pour manufactured copper that joins no net graph: they
 * can be empty or failed, never isolated.
 */
export function checkCopperPour(ctx: DrcContext): DrcViolationDraft[] {
  const out: DrcViolationDraft[] = [];
  // Net-bound zones in derivation order — the same list `ensureConnectivity`
  // builds its pour nodes from, so `pourIndex` below is the connectivity one.
  let pourIndex = -1;
  for (const { zone, result } of ctx.pourResults()) {
    if (zone.netId !== null) pourIndex += 1;
    if (result.status === "failed") {
      out.push({
        code: "ZONE_FILL_FAILED",
        message: `Zone "${zoneDisplayName(ctx, zone)}" on ${zone.layer} could not be filled (${result.reason}) — it ships no copper`,
        anchors: [{ kind: "zone", zoneId: zone.id }],
        locationMm: zoneLocation(ctx, zone),
        layer: zone.layer,
      });
      continue;
    }
    if (result.islands.length === 0) {
      out.push({
        code: "ZONE_EMPTY_FILL",
        message: `Zone "${zoneDisplayName(ctx, zone)}" on ${zone.layer} pours no copper`,
        anchors: [{ kind: "zone", zoneId: zone.id }],
        locationMm: zoneLocation(ctx, zone),
        layer: zone.layer,
      });
      continue;
    }
    const netId = zone.netId;
    if (netId === null) continue;
    const dead = deadIslands(ctx, zone, netId, pourIndex, result.islands);
    if (dead.length === 0) continue;
    out.push(deadCopperDraft(ctx, zone, netId, dead));
  }
  out.push(...starvedThermals(ctx));
  return out;
}

/** The pads of the net that are one piece of copper with `pad` on the layer. */
function fusedPads(
  ctx: DrcContext,
  pad: DrcPad,
  layer: PcbCopperLayerId,
): DrcPad[] {
  const others = ctx.pads.filter(
    (other) => other.netId === pad.netId && other.layers.includes(layer),
  );
  const group = [pad];
  // The list grows while it is walked.
  for (const known of group)
    for (const other of others)
      if (
        !group.includes(other) &&
        aabbGap(known.bounds, other.bounds) <= SHORT_EPS_MM &&
        padPadGap(known, other).gap <= SHORT_EPS_MM
      )
        group.push(other);
  return group;
}

/**
 * KiCad's `DEFAULT_MINRESOLVEDSPOKES` (KiCad 9,
 * include/board_design_settings.h).
 */
const MIN_THERMAL_SPOKES = 2;

/**
 * Pads with too few bridges into the copper of their net, per layer. Zones of
 * one net are one conductor, so their bridges add up, and a zone that joins the
 * pad without a relief settles it. So are pads of the net that overlap: a
 * thermal via hangs on its exposed pad, not on its own relief. An island that
 * holds the pad alone and touches no other pour connects it to nothing and does
 * not count.
 */
function starvedThermals(ctx: DrcContext): DrcViolationDraft[] {
  const joined = new Map<
    string,
    { zone: EffectiveCopperZone; padKey: string; count: number }
  >();
  const pours = ctx.copperItems().filter((item) => item.kind === "pour");
  const pourByKey = new Map(pours.map((item) => [item.key, item]));
  const holdsPadAlone = (key: string): boolean => {
    const island = pourByKey.get(key);
    return (
      !island ||
      (island.memberKeys.size < 2 &&
        !pours.some(
          (other) =>
            other.netId === island.netId &&
            other.layer === island.layer &&
            copperTouch(island, other),
        ))
    );
  };
  let pourIndex = -1;
  for (const { zone, result } of ctx.pourResults()) {
    if (zone.netId === null) continue;
    pourIndex += 1;
    for (const [index, island] of result.islands.entries()) {
      const { memberKeys, thermalSpokes = [] } = island;
      if (holdsPadAlone(pourItemKey(zone.layer, zone.netId, pourIndex, index)))
        continue;
      const spokesOf = new Map(thermalSpokes.map((s) => [s.padKey, s.count]));
      for (const padKey of memberKeys) {
        const at = `${zone.layer}|${zone.netId}|${padKey}`;
        const count = spokesOf.get(padKey) ?? Number.POSITIVE_INFINITY;
        const known = joined.get(at);
        if (known) known.count += count;
        else joined.set(at, { zone, padKey, count });
      }
    }
  }
  const padByKey = new Map(ctx.pads.map((pad) => [pad.key, pad]));
  const out: DrcViolationDraft[] = [];
  for (const { zone, padKey, count } of joined.values()) {
    const pad = padByKey.get(padKey);
    // No bridge at all is an open, which the connectivity check reports.
    if (!pad || count === 0 || count >= MIN_THERMAL_SPOKES) continue;
    const bridges = fusedPads(ctx, pad, zone.layer).reduce(
      (sum, { key }) =>
        sum + (joined.get(`${zone.layer}|${zone.netId}|${key}`)?.count ?? 0),
      0,
    );
    if (bridges >= MIN_THERMAL_SPOKES) continue;
    const netName = ctx.netNames[zone.netId!] ?? zone.netId!;
    out.push({
      code: "STARVED_THERMAL",
      message: `Only ${count} thermal spoke joins this pad to the ${netName} copper on ${zone.layer} (min ${MIN_THERMAL_SPOKES}). Move what blocks the other spokes, or add a trace`,
      anchors: [pad.anchor, { kind: "zone", zoneId: zone.id }],
      locationMm: pad.center,
      layer: zone.layer,
    });
  }
  return out;
}

/**
 * The islands of this pour whose component reaches no pad. An island absent
 * from `componentOf` is dead too: the map holds every net-bound item, so a
 * missing key means the island produced no connectivity node at all — copper
 * that is manufactured and connected to nothing.
 */
function deadIslands(
  ctx: DrcContext,
  zone: EffectiveCopperZone,
  netId: string,
  pourIndex: number,
  islands: readonly CopperFillIsland[],
): CopperFillIsland[] {
  const { components, componentOf } = ctx.connectivity();
  const dead: CopperFillIsland[] = [];
  islands.forEach((island, index) => {
    const key = pourItemKey(zone.layer, netId, pourIndex, index);
    const componentId = componentOf.get(key);
    if (componentId === undefined) {
      dead.push(island);
      return;
    }
    const itemKeys = components[componentId]?.itemKeys ?? [];
    const reachesPad = itemKeys.some(
      (k) => k.startsWith("pad:") || k.startsWith("freepad:"),
    );
    if (!reachesPad) dead.push(island);
  });
  return dead;
}

/**
 * One aggregated warning per zone. The violation id hashes code + anchors, so
 * per-island drafts sharing an anchor would collide; the count and the total
 * area go in the message and `measuredMm` is OMITTED (audit B3-9 — that field
 * is contractually a length, and an area is not one).
 */
function deadCopperDraft(
  ctx: DrcContext,
  zone: EffectiveCopperZone,
  netId: string,
  dead: readonly CopperFillIsland[],
): DrcViolationDraft {
  const largest = dead.reduce((a, b) => (b.areaMm2 > a.areaMm2 ? b : a));
  const totalMm2 = dead.reduce((sum, i) => sum + i.areaMm2, 0);
  const netName = ctx.netNames[netId] ?? netId;
  // The anchor decides the violation id and therefore the user's waivers: a
  // board zone is anchored on its net (there is at most one per layer), an
  // explicit zone on the zone itself so ids don't collide across zones.
  const isBoardZone = zone.sourceKind === "board";
  const noun = isBoardZone ? "copper" : "zone";
  return {
    code: "ISOLATED_COPPER_ISLAND",
    message: `${dead.length} isolated ${netName} ${noun} island${dead.length > 1 ? "s" : ""} on ${zone.layer} (${totalMm2.toFixed(1)} mm² total) reach no pad — dead copper`,
    anchors: [
      isBoardZone ? { kind: "net", netId } : { kind: "zone", zoneId: zone.id },
    ],
    locationMm: largest.centerMm,
    layer: zone.layer,
  };
}
