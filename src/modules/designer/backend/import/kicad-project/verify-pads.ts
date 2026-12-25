/**
 * Post-import check: every pad of the imported board against the same pad in
 * the `.kicad_pcb` (position, copper side, net). It reads what the import
 * wrote, through the same readers DRC and Gerber export use, so a wrong pad is
 * reported instead of being manufactured.
 *
 * Nets are compared as groups of pads, not by name: KiCad and OpenPCB name
 * unlabelled nets differently.
 */

import { findNode, findNodes, type SExpr } from "@openpcb/kicad-parsers";
import type {
  KicadProjectImportWarning,
  PcbCopperLayerId,
  PcbLayerCount,
  PcbPlacedPart,
  PcbPointMm,
} from "../../../../../sdks/designer";
import { copperLayersForCount } from "../../../../../sdks/designer";
import {
  padWorldPositionMm,
  placementPads,
  transformPadCenterMm,
} from "../../../../../shared/pcb-geometry/pad-geometry";
import { resolvePadCopperLayers } from "../../../../../shared/rendering/pad-copper-layers";
import type {
  ParsedKicadPcb,
  ParsedKicadPcbFootprint,
  ParsedKicadPcbPad,
} from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import type { KicadBoardFrame } from "./kicad-frame";
import { kicadImportWarning } from "./report";

/** 1 µm. */
const POSITION_TOLERANCE_MM = 0.001;

type Problem = "missing pad" | "extra pad" | "position" | "layer" | "net";

interface KicadPad {
  reference: string;
  number: string;
  centerMm: PcbPointMm;
  /** Null when the hole already puts copper on every layer. */
  layers: ReadonlySet<PcbCopperLayerId> | null;
  net: string | null;
}

interface PadPair {
  reference: string;
  kicadNet: string;
  importedNet: string;
}

export interface ImportedPadsInput {
  pcb: ParsedKicadPcb;
  /** Raw `(footprint …)` nodes: the parsed pads carry no drill offset. */
  footprintNodes: readonly SExpr[][];
  frame: KicadBoardFrame;
  layerCount: PcbLayerCount;
  placements: readonly PcbPlacedPart[];
  partIdByRefdes: ReadonlyMap<string, string>;
  /** `${placementId}|${padNumber}` → net id. */
  padNetIds: ReadonlyMap<string, string>;
}

/** One warning naming every part with a wrong pad, or null when all match. */
export function checkImportedPads(
  input: ImportedPadsInput,
): KicadProjectImportWarning | null {
  const problems = new Map<Problem, Set<string>>();
  const placementIds = new Set<string>();
  const report = (problem: Problem, reference: string): void => {
    const refs = problems.get(problem) ?? new Set();
    problems.set(problem, refs.add(reference));
  };

  const validLayers = new Set(copperLayersForCount(input.layerCount));
  const placementByPartId = new Map(input.placements.map((p) => [p.partId, p]));
  const unchecked = new Set(input.placements);
  const pairs: PadPair[] = [];

  for (const footprint of input.pcb.footprints) {
    const partId = input.partIdByRefdes.get(footprint.reference);
    const placement = partId ? placementByPartId.get(partId) : undefined;
    // A footprint without a part, or that couldn't be imported, has its own
    // warning.
    if (!placement || !unchecked.delete(placement)) continue;
    if (placementPads(placement).length === 0) continue;
    placementIds.add(placement.id);
    const remaining = [...placementPads(placement)];
    for (const pad of kicadPads(input, footprint, validLayers)) {
      let best = -1;
      let bestCost = Infinity;
      let bestDistance = Infinity;
      let bestLayersMatch = false;
      remaining.forEach((candidate, i) => {
        if (candidate.number.trim() !== pad.number) return;
        const at = padWorldPositionMm(placement, candidate);
        const distance = Math.hypot(
          at.x - pad.centerMm.x,
          at.y - pad.centerMm.y,
        );
        const layersMatch =
          pad.layers === null ||
          sameLayers(
            pad.layers,
            resolvePadCopperLayers(candidate, placement, validLayers),
          );
        // Pads of one number can sit on top of each other on both sides.
        const cost = distance + (layersMatch ? 0 : POSITION_TOLERANCE_MM);
        if (cost >= bestCost) return;
        best = i;
        bestCost = cost;
        bestDistance = distance;
        bestLayersMatch = layersMatch;
      });
      if (best < 0) {
        report("missing pad", pad.reference);
        continue;
      }
      if (bestDistance > POSITION_TOLERANCE_MM) report("position", pad.reference);
      if (!bestLayersMatch) report("layer", pad.reference);
      const [match] = remaining.splice(best, 1);
      const netId = input.padNetIds.get(`${placement.id}|${match!.number}`);
      // Without a net, pads of one number are still one pin; the rest stand alone.
      const alone = pad.number
        ? `pin:${placement.id}|${pad.number}`
        : `pad:${pairs.length}`;
      pairs.push({
        reference: pad.reference,
        kicadNet: pad.net === null ? alone : `net:${pad.net}`,
        importedNet: netId === undefined ? alone : `net:${netId}`,
      });
    }
    if (remaining.length > 0) report("extra pad", footprint.reference);
  }
  for (const placement of unchecked) {
    // A part without a footprint on the board is there as a symbol only.
    if (placementPads(placement).length === 0) continue;
    placementIds.add(placement.id);
    report("extra pad", placement.reference);
  }
  for (const reference of padsInWrongNet(pairs)) report("net", reference);

  if (problems.size === 0) return null;
  const references = [...new Set([...problems.values()].flatMap((r) => [...r]))];
  const wrong = new Set(references);
  return kicadImportWarning("pcb_pads_mismatch", {
    details: {
      items: references.sort((a, b) =>
        a.localeCompare(b, "en", { numeric: true }),
      ),
      tokens: [...problems.keys()],
    },
    subjectKeys: input.placements
      .filter((p) => placementIds.has(p.id) && wrong.has(p.reference))
      .map((p) => p.id),
  });
}

/** The footprint's pads that become OpenPCB pads: any copper, or a hole. */
function kicadPads(
  input: ImportedPadsInput,
  footprint: ParsedKicadPcbFootprint,
  validLayers: ReadonlySet<PcbCopperLayerId>,
): KicadPad[] {
  const { frame } = input;
  const at = frame.pointMm(footprint.at);
  const rotationDeg = frame.textRotationDeg(footprint.rotationDeg);
  const node = input.footprintNodes[footprint.sourceIndex] ?? [];
  // The parser skips pads without a position; so must the pairing by index.
  const padNodes = findNodes(node, "pad").filter((p) => findNode(p, "at"));
  return footprint.pads.flatMap((pad, i) => {
    const drill = findNode(padNodes[i] ?? [], "drill");
    const drilled = drill?.some((v) => typeof v === "number" && v > 0) ?? false;
    if (!drilled && !pad.layers.some((l) => l.endsWith(".Cu"))) return [];
    // Positions are footprint-relative; the pad's own angle is absolute.
    const local = transformPadCenterMm(
      frame.pointMm(pad.at),
      rotationDeg,
      false,
    );
    const offset = transformPadCenterMm(
      frame.pointMm(drillOffset(drill)),
      frame.textRotationDeg(pad.rotationDeg),
      false,
    );
    return [
      {
        reference: footprint.reference,
        number: pad.number.trim(),
        centerMm: {
          x: at.x + local.x + offset.x,
          y: at.y + local.y + offset.y,
        },
        layers: copperLayers(pad, drilled, validLayers),
        net: pad.netName?.trim() ? pad.netName : null,
      },
    ];
  });
}

function drillOffset(drill: SExpr[] | null): { xMm: number; yMm: number } {
  const offset = drill ? findNode(drill, "offset") : null;
  return { xMm: Number(offset?.[1] ?? 0), yMm: Number(offset?.[2] ?? 0) };
}

function copperLayers(
  pad: ParsedKicadPcbPad,
  drilled: boolean,
  validLayers: ReadonlySet<PcbCopperLayerId>,
): ReadonlySet<PcbCopperLayerId> | null {
  const listed = new Set<PcbCopperLayerId>();
  for (const layer of validLayers) {
    const outer = layer === "F.Cu" || layer === "B.Cu";
    if (
      pad.layers.includes(layer) ||
      pad.layers.includes("*.Cu") ||
      (outer && pad.layers.includes("F&B.Cu"))
    )
      listed.add(layer);
  }
  const holeCoversAll =
    pad.padType === "np_thru_hole" || (listed.has("F.Cu") && listed.has("B.Cu"));
  return drilled && holeCoversAll ? null : listed;
}

function sameLayers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((layer) => b.has(layer));
}

/**
 * References of the pads that break the grouping. Each KiCad net and each
 * imported net is paired with the partner it shares most pads with; a pad
 * outside such a mutual pair is in the wrong net.
 */
function padsInWrongNet(pairs: readonly PadPair[]): Set<string> {
  const partner = (
    from: (p: PadPair) => string,
    to: (p: PadPair) => string,
  ): Map<string, string> => {
    const counts = new Map<string, Map<string, number>>();
    for (const pair of pairs) {
      const row = counts.get(from(pair)) ?? new Map<string, number>();
      counts.set(from(pair), row.set(to(pair), (row.get(to(pair)) ?? 0) + 1));
    }
    return new Map(
      [...counts].map(([key, row]) => [
        key,
        [...row].reduce((a, b) => (b[1] > a[1] ? b : a))[0],
      ]),
    );
  };
  const importedOf = partner((p) => p.kicadNet, (p) => p.importedNet);
  const kicadOf = partner((p) => p.importedNet, (p) => p.kicadNet);
  return new Set(
    pairs
      .filter(
        (p) =>
          importedOf.get(p.kicadNet) !== p.importedNet ||
          kicadOf.get(p.importedNet) !== p.kicadNet,
      )
      .map((p) => p.reference),
  );
}
