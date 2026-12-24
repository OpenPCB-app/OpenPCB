import type {
  PcbCopperLayerId,
  PcbFreePad,
  PcbKeepout,
  PcbLayerCount,
  PcbPlacedPart,
  PcbTrace,
  PcbVia,
  PcbZone,
} from "../../../../sdks/designer";
import {
  copperLayersForCount,
  isValidViaSpan,
} from "../../../../sdks/designer";
import { placementPads } from "../../../../shared/pcb-geometry/pad-geometry";

export interface LayerCountContents {
  traces: readonly PcbTrace[];
  vias: readonly PcbVia[];
  placements: readonly PcbPlacedPart[];
  freePads: readonly PcbFreePad[];
  zones: readonly PcbZone[];
  keepouts: readonly PcbKeepout[];
}

/**
 * Why the board cannot take `next` copper layers, or null. A layer goes away
 * only when it is empty: copper left on a layer the stackup no longer has is
 * drawn nowhere, exported nowhere and checked against nothing.
 */
export function layerCountChangeProblem(
  contents: LayerCountContents,
  current: PcbLayerCount,
  next: PcbLayerCount,
): string | null {
  const kept = copperLayersForCount(next);
  const dropped = copperLayersForCount(current).filter(
    (layer) => !kept.includes(layer),
  );
  const occupied = dropped.flatMap((layer) => {
    const items = contentsOfLayer(contents, layer);
    return items.length > 0 ? [`${layer} carries ${items.join(", ")}`] : [];
  });
  if (occupied.length > 0) {
    return `a board with ${next} copper layers has no ${dropped.join(", ")}, and ${occupied.join("; ")}. Move or remove them first`;
  }
  // Growing changes spans too: a microvia from F.Cu to B.Cu is one step on two
  // layers and three steps on four.
  const broken = contents.vias.filter(
    (via) =>
      isValidViaSpan(via.fromLayer, via.toLayer, via.viaType, current).ok &&
      !isValidViaSpan(via.fromLayer, via.toLayer, via.viaType, next).ok,
  );
  return broken.length > 0
    ? `${count(broken.length, "via")} (${broken[0]!.viaType} ${broken[0]!.fromLayer} to ${broken[0]!.toLayer}) cannot exist on ${next} copper layers. Change or remove them first`
    : null;
}

function contentsOfLayer(
  contents: LayerCountContents,
  layer: PcbCopperLayerId,
): string[] {
  const tracks = contents.traces.filter((trace) => trace.layer === layer).length;
  const vias = contents.vias.filter(
    (via) => via.fromLayer === layer || via.toLayer === layer,
  ).length;
  const zones = contents.zones.filter((zone) => zone.layer === layer).length;
  const keepouts = contents.keepouts.filter((keepout) =>
    keepout.layers.includes(layer),
  ).length;
  const freePads = contents.freePads.filter(
    (pad) =>
      (pad.padType === "smd" || pad.padType === "conn") && pad.layer === layer,
  ).length;
  const parts = contents.placements
    .filter((placement) =>
      placementPads(placement).some(
        (pad) =>
          pad.layer === layer &&
          !(pad.drillDiameterMm && pad.drillDiameterMm > 0),
      ),
    )
    .map((placement) => placement.reference);
  return [
    ...(tracks > 0 ? [count(tracks, "track")] : []),
    ...(vias > 0 ? [`${count(vias, "via")} ending there`] : []),
    ...(zones > 0 ? [count(zones, "zone")] : []),
    ...(keepouts > 0 ? [count(keepouts, "keepout")] : []),
    ...(freePads > 0 ? [count(freePads, "free pad")] : []),
    ...(parts.length > 0 ? [`pads of ${parts.join(", ")}`] : []),
  ];
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
