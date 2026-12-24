import type {
  PcbCopperLayerId,
  PcbFreeHole,
  PcbFreePad,
  PcbKeepout,
  PcbOverlayText,
  PcbPlacedPart,
  PcbPointMm,
  PcbTrace,
  PcbVia,
  PcbZone,
  RatsnestSegment,
} from "../../../../sdks";
import { placementMirrorX } from "../../../../sdks/designer/pcb-helpers";
import { flipLayerSide } from "../../../../shared/frontend/canvas/scene/layer-side";
import { padSignedDistanceMm } from "../../../../shared/pcb-geometry/pad-annular";
import {
  freePadCopperShape,
  padCopperShape,
  transformPadCenterMm,
} from "../../../../shared/pcb-geometry/pad-geometry";

const PAD_HIT_PAD_MM = 0.4;

const COPPER_LAYERS = new Set<PcbCopperLayerId>([
  "F.Cu",
  "In1.Cu",
  "In2.Cu",
  "B.Cu",
]);

function asCopperLayer(layer: string | undefined): PcbCopperLayerId | null {
  return layer !== undefined && COPPER_LAYERS.has(layer as PcbCopperLayerId)
    ? (layer as PcbCopperLayerId)
    : null;
}

/**
 * Physical copper layer of a footprint pad in board coordinates, or `null` when
 * the pad spans every copper layer (through-hole). SMD pads carry a
 * footprint-local layer (defaulting to the front side); a placement on `B.Cu`
 * flips it F↔B, mirroring the renderer's `layerRemap` (PcbScene.tsx) so routing
 * starts on the layer the user actually sees.
 */
export function padCopperLayer(
  placement: PcbPlacedPart,
  pad: { drillDiameterMm?: number; layer?: string },
): PcbCopperLayerId | null {
  if ((pad.drillDiameterMm ?? 0) > 0) return null;
  const local = asCopperLayer(pad.layer) ?? "F.Cu";
  return placement.layer === "B.Cu"
    ? ((flipLayerSide(local) as PcbCopperLayerId) ?? local)
    : local;
}

export interface PadHit {
  placementId: string;
  padNumber: string;
  worldMm: PcbPointMm;
  /** Physical copper layer, or `null` for through-hole (spans all layers). */
  layer: PcbCopperLayerId | null;
  /** From the cursor to the pad's copper; 0 on the pad. */
  distanceMm: number;
}

/** Every pad under or right next to the cursor. */
function* padHits(
  placements: readonly PcbPlacedPart[],
  cursorMm: PcbPointMm,
): Generator<PadHit> {
  for (const placement of placements) {
    for (const pad of placement.footprint.preview?.pads ?? []) {
      const shape = padCopperShape(placement, pad);
      const distanceMm = Math.max(0, -padSignedDistanceMm(shape, cursorMm));
      if (distanceMm > PAD_HIT_PAD_MM) continue;
      yield {
        placementId: placement.id,
        padNumber: pad.number,
        worldMm: shape.centerMm,
        layer: padCopperLayer(placement, pad),
        distanceMm,
      };
    }
  }
}

/**
 * The pad under the cursor, else the nearest one next to it: on a fine pitch
 * the margins of several pads overlap. Pads on both sides of the board can lie
 * on top of each other; the one on `activeLayer` wins.
 */
export function hitPad(
  placements: readonly PcbPlacedPart[],
  cursorMm: PcbPointMm,
  activeLayer: PcbCopperLayerId,
): PadHit | null {
  const reachable = (hit: PadHit) =>
    hit.layer === null || hit.layer === activeLayer;
  let best: PadHit | null = null;
  for (const hit of padHits(placements, cursorMm)) {
    if (
      !best ||
      hit.distanceMm < best.distanceMm ||
      (hit.distanceMm === best.distanceMm && !reachable(best) && reachable(hit))
    ) {
      best = hit;
    }
  }
  return best;
}

/** Whether the cursor is inside the bounding box of a placed part. */
function insidePlacement(
  placement: PcbPlacedPart,
  cursorMm: PcbPointMm,
): boolean {
  const bounds = placement.footprint.preview?.bounds;
  if (!bounds) return false;
  const unrotated = transformPadCenterMm(
    {
      x: cursorMm.x - placement.positionMm.x,
      y: cursorMm.y - placement.positionMm.y,
    },
    -placement.rotationDeg,
    false,
  );
  const x = placementMirrorX(placement) ? -unrotated.x : unrotated.x;
  return (
    x >= bounds.minX &&
    x <= bounds.maxX &&
    unrotated.y >= bounds.minY &&
    unrotated.y <= bounds.maxY
  );
}

const TRACE_HIT_MM = 0.2;
/** Edge-proximity tolerance for zone / keepout ring hit-testing. */
export const AREA_HIT_MM = 0.2;

export interface TraceHit {
  trace: PcbTrace;
  segmentIndex: number;
  closestMm: PcbPointMm;
  distanceMm: number;
}

function projectPointToSegment(
  point: PcbPointMm,
  start: PcbPointMm,
  end: PcbPointMm,
): { closest: PcbPointMm; distance: number } {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ddx = point.x - start.x;
    const ddy = point.y - start.y;
    return { closest: start, distance: Math.sqrt(ddx * ddx + ddy * ddy) };
  }
  const rawT = ((point.x - start.x) * dx + (point.y - start.y) * dy) / lenSq;
  const t = Math.max(0, Math.min(1, rawT));
  const closest = { x: start.x + dx * t, y: start.y + dy * t };
  const ddx = point.x - closest.x;
  const ddy = point.y - closest.y;
  return { closest, distance: Math.sqrt(ddx * ddx + ddy * ddy) };
}

/**
 * Hit-test traces on the active copper layer. Returns the closest trace whose
 * distance to the cursor is within (trace.widthMm/2 + TRACE_HIT_MM).
 */
export function hitTrace(
  traces: readonly PcbTrace[],
  cursorMm: PcbPointMm,
  activeLayer: PcbCopperLayerId,
): TraceHit | null {
  let best: TraceHit | null = null;
  for (const trace of traces) {
    if (trace.layer !== activeLayer) continue;
    const tolerance = trace.widthMm / 2 + TRACE_HIT_MM;
    for (let i = 1; i < trace.pointsNm.length; i += 1) {
      const a = {
        x: trace.pointsNm[i - 1]!.x / 1_000_000,
        y: trace.pointsNm[i - 1]!.y / 1_000_000,
      };
      const b = {
        x: trace.pointsNm[i]!.x / 1_000_000,
        y: trace.pointsNm[i]!.y / 1_000_000,
      };
      const proj = projectPointToSegment(cursorMm, a, b);
      if (
        proj.distance <= tolerance &&
        (!best || proj.distance < best.distanceMm)
      ) {
        best = {
          trace,
          segmentIndex: i - 1,
          closestMm: proj.closest,
          distanceMm: proj.distance,
        };
      }
    }
  }
  return best;
}

/** The nearest trace on the first of `layers` that has one under the cursor. */
export function hitTraceOnLayers(
  traces: readonly PcbTrace[],
  cursorMm: PcbPointMm,
  layers: readonly PcbCopperLayerId[],
): TraceHit | null {
  for (const layer of layers) {
    const hit = hitTrace(traces, cursorMm, layer);
    if (hit) return hit;
  }
  return null;
}

/** The nearest airwire within `toleranceMm` of the cursor. */
export function hitAirwire(
  ratsnest: readonly RatsnestSegment[],
  cursorMm: PcbPointMm,
  toleranceMm: number,
): RatsnestSegment | null {
  let best: RatsnestSegment | null = null;
  let bestMm = toleranceMm;
  for (const airwire of ratsnest) {
    const { distance } = projectPointToSegment(
      cursorMm,
      airwire.fromMm,
      airwire.toMm,
    );
    if (distance > bestMm) continue;
    best = airwire;
    bestMm = distance;
  }
  return best;
}

/** Hit-test free standalone holes. Uses drill radius + small padding. */
export function hitFreeHole(
  freeHoles: readonly PcbFreeHole[],
  cursorMm: PcbPointMm,
): PcbFreeHole | null {
  for (const hole of freeHoles) {
    const r = hole.drillMm / 2 + 0.3;
    const dx = cursorMm.x - hole.centerMm.x;
    const dy = cursorMm.y - hole.centerMm.y;
    if (dx * dx + dy * dy <= r * r) return hole;
  }
  return null;
}

/** Hit-test free standalone pads. Uses the pad copper + small padding. */
export function hitFreePad(
  freePads: readonly PcbFreePad[],
  cursorMm: PcbPointMm,
): PcbFreePad | null {
  for (const pad of freePads) {
    if (padSignedDistanceMm(freePadCopperShape(pad), cursorMm) >= -0.1)
      return pad;
  }
  return null;
}

/** Hit-test overlay text objects. Uses a fixed bounding box approximation. */
export function hitOverlayText(
  texts: readonly PcbOverlayText[],
  cursorMm: PcbPointMm,
): PcbOverlayText | null {
  for (const text of texts) {
    const halfW = (text.fontSizeMm * text.text.length * 0.6) / 2 + 0.5;
    const halfH = text.fontSizeMm / 2 + 0.3;
    if (
      Math.abs(cursorMm.x - text.positionMm.x) <= halfW &&
      Math.abs(cursorMm.y - text.positionMm.y) <= halfH
    ) {
      return text;
    }
  }
  return null;
}

/** Hit-test through-vias. Bounds-check against via outer diameter. */
export function hitVia(
  vias: readonly PcbVia[],
  cursorMm: PcbPointMm,
): PcbVia | null {
  for (const via of vias) {
    const r = via.diameterMm / 2;
    const dx = cursorMm.x - via.centerMm.x;
    const dy = cursorMm.y - via.centerMm.y;
    if (dx * dx + dy * dy <= r * r) return via;
  }
  return null;
}

/** Distance from `point` to the nearest edge of the closed ring `points`. */
function ringEdgeDistanceMm(
  points: readonly PcbPointMm[],
  point: PcbPointMm,
): number {
  let best = Infinity;
  const n = points.length;
  for (let i = 0; i < n; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    const proj = projectPointToSegment(point, a, b);
    if (proj.distance < best) best = proj.distance;
  }
  return best;
}

export interface AreaHitOptions {
  toleranceMm: number;
  layerAllowed: (layer: PcbCopperLayerId) => boolean;
  activeLayer: PcbCopperLayerId | null;
}

/**
 * A zone hit, addressed by RING: `ringIndex` 0 is the outer ring, `i + 1` the
 * i-th cutout (copper-pour contract §11). Vertex editing works on exactly the
 * ring that was hit.
 */
export interface ZoneRingHit {
  zone: PcbZone;
  ringIndex: number;
}

/** Every ring of a polygon zone in `ringIndex` order: outer first, then holes. */
export function zoneRings(zone: PcbZone): readonly (readonly PcbPointMm[])[] {
  if (zone.region.kind !== "polygon") return [];
  return [zone.region.pointsMm, ...(zone.region.holesMm ?? [])];
}

/**
 * Hit-test polygon zones by proximity to their ring — EDGE PROXIMITY ONLY
 * (never interior point-in-polygon, contract §12.3: an interior hit would
 * swallow every marquee start over a pour). Cutout rings are hit the same way
 * as the outer ring (§11). Board zones are never canvas-selectable and are
 * skipped. Disabled zones stay hittable — the outline is still drawn (§3.5).
 * Among candidates within tolerance, the active layer is preferred, then the
 * nearest edge.
 */
export function hitZone(
  zones: readonly PcbZone[],
  cursorMm: PcbPointMm,
  opts: AreaHitOptions,
): ZoneRingHit | null {
  let best: ZoneRingHit | null = null;
  let bestD = opts.toleranceMm;
  let bestOnActive = false;
  for (const zone of zones) {
    if (zone.region.kind !== "polygon") continue;
    if (!opts.layerAllowed(zone.layer)) continue;
    const onActive =
      opts.activeLayer !== null && zone.layer === opts.activeLayer;
    const rings = zoneRings(zone);
    for (let ringIndex = 0; ringIndex < rings.length; ringIndex += 1) {
      const d = ringEdgeDistanceMm(rings[ringIndex]!, cursorMm);
      if (d > opts.toleranceMm) continue;
      if (
        best === null ||
        (onActive && !bestOnActive) ||
        (onActive === bestOnActive && d < bestD)
      ) {
        best = { zone, ringIndex };
        bestD = d;
        bestOnActive = onActive;
      }
    }
  }
  return best;
}

/**
 * Hit-test keepouts by proximity to their ring — same edge-only rule as
 * `hitZone`. A keepout is allowed when ANY of its layers passes
 * `layerAllowed`; the active-layer preference checks membership in
 * `keepout.layers` rather than equality.
 */
export function hitKeepout(
  keepouts: readonly PcbKeepout[],
  cursorMm: PcbPointMm,
  opts: AreaHitOptions,
): PcbKeepout | null {
  let best: PcbKeepout | null = null;
  let bestD = opts.toleranceMm;
  let bestOnActive = false;
  for (const keepout of keepouts) {
    if (!keepout.layers.some((l) => opts.layerAllowed(l))) continue;
    const d = ringEdgeDistanceMm(keepout.pointsMm, cursorMm);
    if (d > opts.toleranceMm) continue;
    const onActive =
      opts.activeLayer !== null && keepout.layers.includes(opts.activeLayer);
    if (best === null) {
      best = keepout;
      bestD = d;
      bestOnActive = onActive;
      continue;
    }
    if (onActive && !bestOnActive) {
      best = keepout;
      bestD = d;
      bestOnActive = true;
      continue;
    }
    if (onActive === bestOnActive && d < bestD) {
      best = keepout;
      bestD = d;
    }
  }
  return best;
}

/**
 * Aggregate hit-test result: an ordered list of candidates under the cursor,
 * paint order first (closest visible thing first). Used for Alt+click
 * disambiguation popups so the user can cycle through stacked items.
 *
 * Order: pad → trace → via → placement. Mirrors plain-click priority but
 * returns ALL matches so the UI can render a chooser.
 */
export type PcbHitCandidate =
  | { kind: "pad"; hit: PadHit }
  | { kind: "trace"; hit: TraceHit }
  | { kind: "via"; via: PcbVia }
  | { kind: "placement"; placement: PcbPlacedPart }
  | { kind: "zone"; zone: PcbZone }
  | { kind: "keepout"; keepout: PcbKeepout };

export interface HitAllInput {
  placements: readonly PcbPlacedPart[];
  traces: readonly PcbTrace[];
  vias: readonly PcbVia[];
  cursorMm: PcbPointMm;
  /** Copper layers on screen, the active one first. */
  layers: readonly PcbCopperLayerId[];
  /** Optional — omitted callers keep compiling and see no zone/keepout hits. */
  zones?: readonly PcbZone[];
  keepouts?: readonly PcbKeepout[];
  selectionFilter?: {
    traces: boolean;
    vias: boolean;
    pads: boolean;
    placements: boolean;
  };
}

export function hitAll(input: HitAllInput): PcbHitCandidate[] {
  const out: PcbHitCandidate[] = [];
  const sf = input.selectionFilter;
  // Pads — every match (not just the nearest) so the user can cycle near
  // stacked BGA pads.
  if (!sf || sf.pads || sf.placements) {
    for (const hit of padHits(input.placements, input.cursorMm)) {
      out.push({ kind: "pad", hit });
    }
  }
  // Traces on every layer on screen, the active layer's first.
  if (!sf || sf.traces) {
    for (const layer of input.layers) {
      for (const trace of input.traces) {
        const hit = hitTrace([trace], input.cursorMm, layer);
        if (hit) out.push({ kind: "trace", hit });
      }
    }
  }
  // Vias — all matches.
  if (!sf || sf.vias) {
    for (const via of input.vias) {
      const r = via.diameterMm / 2;
      const dx = input.cursorMm.x - via.centerMm.x;
      const dy = input.cursorMm.y - via.centerMm.y;
      if (dx * dx + dy * dy <= r * r) {
        out.push({ kind: "via", via });
      }
    }
  }
  // Placements — bounding-box match.
  if (!sf || sf.placements) {
    for (const placement of input.placements) {
      if (insidePlacement(placement, input.cursorMm)) {
        out.push({ kind: "placement", placement });
      }
    }
  }
  // Zones / keepouts — edge-only, on the layers on screen.
  if (input.zones && input.zones.length > 0) {
    const zoneHit = hitZone(input.zones, input.cursorMm, {
      toleranceMm: AREA_HIT_MM,
      layerAllowed: (l) => input.layers.includes(l),
      activeLayer: input.layers[0] ?? null,
    });
    if (zoneHit) out.push({ kind: "zone", zone: zoneHit.zone });
  }
  if (input.keepouts && input.keepouts.length > 0) {
    const keepout = hitKeepout(input.keepouts, input.cursorMm, {
      toleranceMm: AREA_HIT_MM,
      layerAllowed: (l) => input.layers.includes(l),
      activeLayer: input.layers[0] ?? null,
    });
    if (keepout) out.push({ kind: "keepout", keepout });
  }
  return out;
}

/**
 * Hit-test DRC violation markers. Markers render at a constant on-screen size,
 * so the caller passes a `toleranceMm` derived from the live zoom
 * (`(hitPx/2)/zoom`). Returns the closest marker within tolerance (circular,
 * forgiving) or null. Generic over the marker shape so it works directly with
 * the shared `DrcMarker` list (waived already excluded by the builder).
 */
export function hitDrcMarker<M extends { x: number; y: number }>(
  markers: readonly M[],
  cursorMm: PcbPointMm,
  toleranceMm: number,
): M | null {
  let best: M | null = null;
  let bestSq = toleranceMm * toleranceMm;
  for (const m of markers) {
    const dx = cursorMm.x - m.x;
    const dy = cursorMm.y - m.y;
    const d2 = dx * dx + dy * dy;
    if (d2 <= bestSq) {
      bestSq = d2;
      best = m;
    }
  }
  return best;
}

export function hitPlacement(
  placements: readonly PcbPlacedPart[],
  cursorMm: PcbPointMm,
): PcbPlacedPart | null {
  return (
    placements.find((placement) => insidePlacement(placement, cursorMm)) ?? null
  );
}
