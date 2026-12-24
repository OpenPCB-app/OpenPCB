/**
 * Which net names the board shows at the present zoom, and where. Names are for reading a
 * board from close by: one that would be too small on screen, or outside the view, is left
 * out, so the number of names stays small on a board of any size.
 */
import type {
  PcbCopperLayerId,
  PcbFreePad,
  PcbPlacedPart,
  PcbPointMm,
  PcbTrace,
} from "../../../../../sdks";
import { copperLayersForCount, type PcbLayerCount } from "../../../../../sdks";
import {
  freePadCopperLayers,
  resolvePadCopperLayers,
} from "../../../../../shared/rendering/pad-copper-layers";
import {
  padWorldPositionMm,
  placementMirrorX,
} from "../../../../../shared/pcb-geometry/pad-geometry";

export interface NetNameView {
  /** Screen pixels per millimetre. */
  pxPerMm: number;
  /** The part of the board that can be seen, in board millimetres. */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** The board is seen from below: its left is the user's right. */
  mirrored: boolean;
}

export interface NetNameLabel {
  key: string;
  text: string;
  /** Middle of the text on the board. */
  x: number;
  y: number;
  /** Reading direction on screen, in radians; never upside down. */
  angle: number;
  fontMm: number;
  /** The one copper layer it belongs to; null for a plated hole, which is on all. */
  layer: PcbCopperLayerId | null;
}

/** What a pad's name needs to know about the pad. */
export interface NamedPad {
  key: string;
  netId: string;
  layers: readonly PcbCopperLayerId[];
  center: PcbPointMm;
  widthMm: number;
  heightMm: number;
  round: boolean;
  /** Direction of the pad's width on the board, in degrees. */
  rotationDeg: number;
  /** Size of the pad number or the hole in the middle of the pad. */
  middle: { widthMm: number; heightMm: number; rotationDeg: number };
}

/** The smallest text that can be read: capital letters are about 6 px high. */
const MIN_FONT_PX = 9;
/** Pad numbers are drawn at this size; a net name is never larger than the number beside it. */
export const PAD_NUMBER_FONT_MM = 0.28;
const MAX_TRACK_FONT_MM = 0.6;
/** Advance of a capital letter as a share of the font size, on the safe side. */
const CHAR_WIDTH = 0.65;
const PAD_GAP_MM = 0.04;
const TRACK_END_GAP_MM = 0.3;
/** A long track repeats its name about once per this many pixels. */
const TRACK_REPEAT_PX = 400;
/** Every name is one draw call. */
export const MAX_NET_NAMES = 300;

const RAD = Math.PI / 180;

/** Nothing to read: a pin that is connected to nothing has a net name made from its own. */
const isUnconnected = (name: string) => name.startsWith("unconnected-(");

/** A direction on the board as the user reads it: left to right, or bottom to top. */
function readingAngle(boardRad: number, mirrored: boolean): number {
  const shown = mirrored ? Math.PI - boardRad : boardRad;
  const half = shown - Math.PI * Math.round(shown / Math.PI);
  return half <= -Math.PI / 2 + 1e-6 ? half + Math.PI : half;
}

export function namedPads(input: {
  placements: readonly PcbPlacedPart[];
  freePads: readonly PcbFreePad[];
  padNets: Readonly<Record<string, string | null>>;
  layerCount: PcbLayerCount;
}): NamedPad[] {
  const stackup = new Set(copperLayersForCount(input.layerCount));
  const out: NamedPad[] = [];
  for (const placement of input.placements) {
    const mirrored = placementMirrorX(placement);
    for (const [index, pad] of (placement.footprint.preview?.pads ?? []).entries()) {
      const netId = input.padNets[`${placement.id}|${pad.number}`];
      if (!netId) continue;
      const drill = pad.drillDiameterMm ?? 0;
      out.push({
        key: `${placement.id}|${index}`,
        netId,
        layers: [...resolvePadCopperLayers(pad, placement, stackup)],
        center: padWorldPositionMm(placement, pad),
        widthMm: pad.widthMm,
        heightMm: pad.heightMm,
        round: pad.shape === "circle" || pad.shape === "oval",
        rotationDeg: mirrored
          ? placement.rotationDeg - pad.rotationDeg
          : placement.rotationDeg + pad.rotationDeg,
        middle:
          drill > 0
            ? { widthMm: drill, heightMm: drill, rotationDeg: 0 }
            : {
                widthMm: pad.number.length * CHAR_WIDTH * PAD_NUMBER_FONT_MM,
                heightMm: PAD_NUMBER_FONT_MM,
                rotationDeg: placement.rotationDeg,
              },
      });
    }
  }
  for (const pad of input.freePads) {
    if (!pad.netId) continue;
    const drill = pad.drillMm ?? 0;
    out.push({
      key: `free|${pad.id}`,
      netId: pad.netId,
      layers: freePadCopperLayers(pad, stackup).layers,
      center: pad.centerMm,
      widthMm: pad.widthMm,
      heightMm: pad.heightMm,
      round: pad.shape === "circle" || pad.shape === "oval",
      rotationDeg: pad.rotationDeg,
      middle: { widthMm: drill, heightMm: drill, rotationDeg: 0 },
    });
  }
  return out;
}

/** The largest text that fits on the pad next to its number or hole. */
function padLabel(pad: NamedPad, text: string, view: NetNameView): NetNameLabel | null {
  const roundness = pad.round ? 0.8 : 1;
  let best: { fontMm: number; angle: number; along: number; down: number } | null = null;
  for (const turned of [false, true]) {
    const boardDeg = pad.rotationDeg + (turned ? 90 : 0);
    const length = (turned ? pad.heightMm : pad.widthMm) * roundness;
    const height = (turned ? pad.widthMm : pad.heightMm) * roundness;
    const crossed = Math.abs(Math.sin((boardDeg - pad.middle.rotationDeg) * RAD)) > 0.5;
    const middleAlong = (crossed ? pad.middle.heightMm : pad.middle.widthMm) / 2;
    const middleAcross = (crossed ? pad.middle.widthMm : pad.middle.heightMm) / 2;
    const fit = (roomAlong: number, roomAcross: number) =>
      Math.min(PAD_NUMBER_FONT_MM, roomAlong / (text.length * CHAR_WIDTH), roomAcross);
    const angle = readingAngle(boardDeg * RAD, view.mirrored);
    const belowRoom = height / 2 - middleAcross - 2 * PAD_GAP_MM;
    const below = fit(length - 2 * PAD_GAP_MM, belowRoom);
    if (below > (best?.fontMm ?? 0) + 1e-6)
      best = { fontMm: below, angle, along: 0, down: middleAcross + PAD_GAP_MM + below / 2 };
    const besideRoom = length / 2 - middleAlong - 2 * PAD_GAP_MM;
    const beside = fit(besideRoom, height - 2 * PAD_GAP_MM);
    if (beside > (best?.fontMm ?? 0) + 1e-6)
      best = { fontMm: beside, angle, along: middleAlong + PAD_GAP_MM + besideRoom / 2, down: 0 };
  }
  if (!best || best.fontMm * view.pxPerMm < MIN_FONT_PX) return null;
  const [cos, sin] = [Math.cos(best.angle), Math.sin(best.angle)];
  const right = best.along * cos + best.down * sin;
  const up = best.along * sin - best.down * cos;
  return {
    key: pad.key,
    text,
    x: pad.center.x + (view.mirrored ? -right : right),
    y: pad.center.y + up,
    angle: best.angle,
    fontMm: best.fontMm,
    layer: pad.layers.length === 1 ? pad.layers[0]! : null,
  };
}

export function padNetNames(
  pads: readonly NamedPad[],
  netNames: Readonly<Record<string, string>>,
  layers: readonly PcbCopperLayerId[],
  view: NetNameView,
): NetNameLabel[] {
  // The largest name on any pad would still be too small.
  if (PAD_NUMBER_FONT_MM * view.pxPerMm < MIN_FONT_PX) return [];
  const out: NetNameLabel[] = [];
  for (const pad of pads) {
    const { x, y } = pad.center;
    if (x < view.minX || x > view.maxX || y < view.minY || y > view.maxY) continue;
    const text = netNames[pad.netId];
    if (!text || isUnconnected(text)) continue;
    if (!pad.layers.some((layer) => layers.includes(layer))) continue;
    const label = padLabel(pad, text, view);
    if (label) out.push(label);
  }
  return out;
}

/** The part of a → b that is in view, as shares of its length. */
function visibleSpan(
  a: PcbPointMm,
  b: PcbPointMm,
  view: NetNameView,
): [number, number] | null {
  let [from, to] = [0, 1];
  for (const [start, delta, min, max] of [
    [a.x, b.x - a.x, view.minX, view.maxX],
    [a.y, b.y - a.y, view.minY, view.maxY],
  ] as const) {
    if (delta === 0) {
      if (start < min || start > max) return null;
      continue;
    }
    const [t1, t2] = [(min - start) / delta, (max - start) / delta];
    from = Math.max(from, Math.min(t1, t2));
    to = Math.min(to, Math.max(t1, t2));
  }
  return from <= to ? [from, to] : null;
}

/** Names inside the tracks of one layer, along each straight piece that is long enough. */
export function trackNetNames(
  traces: readonly PcbTrace[],
  netNames: Readonly<Record<string, string>>,
  layer: PcbCopperLayerId,
  view: NetNameView,
): NetNameLabel[] {
  const out: NetNameLabel[] = [];
  for (const trace of traces) {
    if (trace.layer !== layer || !trace.netId) continue;
    const text = netNames[trace.netId];
    const fontMm = Math.min(trace.widthMm * 0.85, MAX_TRACK_FONT_MM);
    if (!text || fontMm * view.pxPerMm < MIN_FONT_PX) continue;
    const needMm = text.length * CHAR_WIDTH * fontMm + 2 * TRACK_END_GAP_MM;
    for (let i = 1; i < trace.pointsNm.length; i += 1) {
      const a = { x: trace.pointsNm[i - 1]!.x / 1e6, y: trace.pointsNm[i - 1]!.y / 1e6 };
      const b = { x: trace.pointsNm[i]!.x / 1e6, y: trace.pointsNm[i]!.y / 1e6 };
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      if (length < needMm) continue;
      const span = visibleSpan(a, b, view);
      if (!span) continue;
      // Fixed places along the piece: names stand still while the view moves.
      const count = Math.max(
        1,
        Math.floor(length / Math.max(needMm, TRACK_REPEAT_PX / view.pxPerMm)),
      );
      const angle = readingAngle(Math.atan2(b.y - a.y, b.x - a.x), view.mirrored);
      const first = Math.max(0, Math.ceil(span[0] * count - 0.5));
      const last = Math.min(count - 1, Math.floor(span[1] * count - 0.5));
      for (let k = first; k <= last; k += 1) {
        const t = (k + 0.5) / count;
        out.push({
          key: `${trace.id}|${i}|${k}`,
          text,
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          angle,
          fontMm,
          layer,
        });
      }
    }
  }
  return out;
}

/** When there are too many, the largest are the ones worth reading. */
export function largestNames(labels: readonly NetNameLabel[], max: number): readonly NetNameLabel[] {
  return labels.length <= max
    ? labels
    : [...labels].sort((a, b) => b.fontMm - a.fontMm).slice(0, max);
}
