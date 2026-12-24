/**
 * Footprints that no part of the design stands for: mounting holes, fiducials,
 * logos, test points. Parts come from the schematic here, so what such a
 * footprint puts on the board is taken apart into free pads (a hole is one
 * without copper) and board drawings (H14 §3.10.4). A pad that a free pad can't
 * be keeps the whole footprint out: half a footprint would look complete.
 */

import { findNode, findNodes, type SExpr } from "@openpcb/kicad-parsers";
import type {
  PcbDrillSlot,
  PcbFreePad,
  PcbPlacedPart,
} from "../../../../../sdks/designer";
import { copperLayersForCount, parsePcbLayerCount } from "../../../../../sdks/designer";
import { parseImportBundle } from "../../../../library/backend/import/inspect-kicad";
import type { CanonicalFootprintModel } from "../../../../library/backend/import/kicad-footprint-canonical";
import { readNumberToken } from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-common";
import type {
  ParsedKicadPcbFootprint,
  ParsedKicadPcbGraphic,
} from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import { copperInsideDrill } from "../../../../../shared/pcb-geometry/pad-annular";
import { padCopperShape } from "../../../../../shared/pcb-geometry/pad-geometry";
import { resolvePadCopperLayers } from "../../../../../shared/rendering/pad-copper-layers";
import {
  footprintPadDrill,
  padDrillFields,
  type FootprintPadDrill,
} from "../../../../../shared/rendering/pcb/pcb-drills";
import { synthesizeFootprintContent } from "./ingest-library";
import {
  footprintPointOnBoard,
  rectCorners,
  type KicadBoardFrame,
  type KicadPointMm,
} from "./kicad-frame";

export interface BoardOnlyFootprint {
  pads: PcbFreePad[];
  /** Free pad id → its net's name in KiCad. */
  padNets: Map<string, string>;
  /** Drawings and texts, moved to where they are on the board. */
  graphics: ParsedKicadPcbGraphic[];
  /** Details that are lost, one sentence each. */
  losses: string[];
  /** Why the footprint has to stay out, one reason each. */
  blockers: string[];
}

/** Free pads carry these distances themselves, so they are not lost. */
const KEPT_BY_FREE_PADS = new Set([
  "footprint_pad_mask_margin_unsupported",
  "footprint_pad_paste_margin_unsupported",
  "footprint_hole_mask_opening_unsupported",
]);

export function takeFootprintApart(
  fp: ParsedKicadPcbFootprint,
  node: SExpr[],
  placed: Pick<PcbPlacedPart, "positionMm" | "rotationDeg" | "layer" | "mirrored">,
  frame: KicadBoardFrame,
  copperLayerCount: number,
): BoardOnlyFootprint {
  const out: BoardOnlyFootprint = {
    pads: [],
    padNets: new Map(),
    graphics: boardGraphics(fp),
    losses: [],
    blockers: [],
  };
  const side = placed.layer === "B.Cu" ? "back" : "front";
  const libraryNode = frame.footprintToLibraryForm(node, side, { copperLayerCount });
  const bundle = parseImportBundle({
    footprints: libraryNode
      ? [{ fileName: "board.kicad_mod", content: synthesizeFootprintContent(libraryNode) }]
      : [],
  });
  const footprint = bundle.normalizedFootprints[0];
  if (!libraryNode || !footprint) {
    out.blockers.push("its pads can't be read");
    return out;
  }
  out.blockers.push(...(bundle.footprintBlockers[footprint.id] ?? []));
  out.losses.push(
    ...footprint.warnings
      .filter((warning) => !KEPT_BY_FREE_PADS.has(warning.code))
      .map((warning) => warning.message),
  );

  const preview = footprint.preview as CanonicalFootprintModel;
  if (preview.pasteApertures?.length)
    out.losses.push("Stencil openings without copper are not imported");
  const placement = { ...placed, footprint: { preview } } as unknown as PcbPlacedPart;
  const copperLayers = new Set(
    copperLayersForCount(parsePcbLayerCount(copperLayerCount)),
  );
  const padNodes = findNodes(libraryNode, "pad").filter((pad) => findNode(pad, "at"));
  const margin = (padNode: SExpr[], tag: string): number | null =>
    readNumberToken(padNode, tag) ?? readNumberToken(libraryNode, tag);

  for (const pad of preview.pads) {
    // The converter keeps the pad's place in the file at the end of its id.
    const index = Number(pad.id.slice(pad.id.lastIndexOf(":") + 1));
    const name = pad.number || `#${index + 1}`;
    const { shape, widthMm, heightMm, roundrectRatio, centerMm, rotationDeg } =
      padCopperShape(placement, pad);
    const drill = footprintPadDrill(pad, placement);
    const { plated, drillOffsetMm } = padDrillFields(pad);
    const layer = [...resolvePadCopperLayers(pad, placement, copperLayers)][0] ?? "F.Cu";
    const opens = (opening: "Mask" | "Paste"): boolean =>
      pad.layers === undefined ||
      pad.layers.some((l) => l === `*.${opening}` || l.endsWith(`.${opening}`));

    if (shape === "trapezoid" || shape === "custom") {
      out.blockers.push(`pad ${name} is a ${shape} pad`);
      continue;
    }
    const bare = !!drill && !plated;
    if (bare && !copperInsideDrill(padCopperShape(placement, pad), holeOf(drill))) {
      out.blockers.push(`pad ${name} has copper around a hole without plating`);
      continue;
    }
    if (drill && !bare && drillOffsetMm) {
      out.blockers.push(`the hole of pad ${name} is not in its centre`);
      continue;
    }
    if (!bare && !opens("Mask")) {
      out.blockers.push(`pad ${name} is covered by solder mask`);
      continue;
    }
    const padNode = padNodes[index] ?? [];
    // KiCad opens the mask up to the edge of a pad without copper, whatever its margin is.
    const openingMm =
      bare && opens("Mask") && !pad.layers?.some((l) => l.endsWith(".Cu"))
        ? readNumberToken(padNode, "size")
        : null;
    const id = crypto.randomUUID();
    out.pads.push({
      id,
      centerMm: bare ? drill.centerMm : centerMm,
      rotationDeg,
      padType: bare ? "hole" : drill ? "std" : opens("Paste") ? "smd" : "conn",
      shape,
      widthMm,
      heightMm,
      ...(roundrectRatio !== undefined ? { roundrectRatio } : {}),
      drillMm: drill?.drillMm ?? null,
      drillSlot: drill ? slotOf(drill) : null,
      layer,
      netId: null,
      solderMaskExpansionMm:
        openingMm !== null
          ? (openingMm - pad.widthMm) / 2
          : margin(padNode, "solder_mask_margin"),
      solderPasteExpansionMm: margin(padNode, "solder_paste_margin"),
      lockedAt: null,
    });
    const net = fp.pads[index]?.netName;
    if (net) out.padNets.set(id, net);
  }
  return out;
}

function holeOf(drill: FootprintPadDrill): Parameters<typeof copperInsideDrill>[1] {
  return {
    centerMm: drill.centerMm,
    radiusMm: drill.drillMm / 2,
    ...(drill.slot ? { slot: { a: drill.slot.a, b: drill.slot.b } } : {}),
  };
}

function slotOf({ slot }: FootprintPadDrill): PcbDrillSlot | null {
  if (!slot) return null;
  const dx = slot.b.x - slot.a.x;
  const dy = slot.b.y - slot.a.y;
  return {
    lengthMm: Math.hypot(dx, dy) + slot.widthMm,
    widthMm: slot.widthMm,
    angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI,
  };
}

/** The footprint's drawings as KiCad has them on the board; a text keeps its angle. */
function boardGraphics(fp: ParsedKicadPcbFootprint): ParsedKicadPcbGraphic[] {
  const place = (p: KicadPointMm) => footprintPointOnBoard(fp, p);
  return fp.graphics
    .filter((graphic) => graphic.layer !== "Edge.Cuts")
    .map((graphic) => {
      const { text } = graphic;
      if (text) {
        const angle = ((text.rotationDeg % 360) + 360) % 360;
        return {
          ...graphic,
          points: graphic.points.map(place),
          text: {
            ...text,
            value: text.value
              .replaceAll("${REFERENCE}", fp.reference)
              .replaceAll("${VALUE}", fp.value ?? ""),
            // Upright, as a part's texts are.
            rotationDeg: angle > 90 && angle <= 270 ? angle - 180 : angle,
          },
        };
      }
      const [a, b] = graphic.points;
      if (graphic.kind === "rect" && fp.rotationDeg % 90 !== 0)
        return {
          ...graphic,
          kind: "poly" as const,
          points: rectCorners(a!, b!).map(place),
        };
      return { ...graphic, points: graphic.points.map(place) };
    });
}
