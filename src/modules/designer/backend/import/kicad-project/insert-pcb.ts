/**
 * Insert PCB entities (placements, traces, vias) for a KiCad project import.
 *
 * The schematic-insert step has already created designer_schematic_parts rows.
 * Here we:
 *   1. Seed PCB placements from those schematic parts (via the existing
 *      syncPcbPlacementsFromSchematic helper), then override each placement's
 *      positionMm / rotationDeg / layer with the values from the .kicad_pcb.
 *      Every KiCad coordinate and angle goes through the import's one
 *      `KicadBoardFrame` (KF1); none is read directly here. The footprint's
 *      assembly attributes go to its schematic part, where the BOM and the
 *      position file read them, and its reference text stays on the placement.
 *   2. Insert PcbTrace entities — one polyline per KiCad segment with two
 *      points. Retain the parser's source net name beside a null id; commit
 *      resolves it inside the same transaction after all copper is inserted,
 *      through the pads of that net. A net it can't identify stays unassigned.
 *   3. Insert PcbVia entities with the same source-name provenance.
 */

import type { SExpr } from "@openpcb/kicad-parsers";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type {
  KicadProjectImportWarning,
  PcbCopperLayerId,
  PcbKeepout,
  PcbPlacedPart,
  PcbPointMm,
  PcbTrace,
  PcbVia,
  PcbZone,
} from "../../../../../sdks/designer";
import { isCopperLayerId } from "../../../../../sdks/designer";
import { DEFAULT_POUR_TO_COPPER_MM } from "../../../../../shared/drc/rule-resolver";
import {
  isZoneHoleInvalidity,
  zoneRegionValidity,
  zoneRingValidity,
} from "../../../../../shared/pcb-areas/zone-parse";
import {
  insertPcbFreePad,
  insertPcbKeepout,
  insertPcbOverlayShape,
  insertPcbOverlayText,
  insertPcbTrace,
  insertPcbVia,
  insertPcbZone,
  loadPcbPlacements,
  syncPcbPlacementsFromSchematic,
  upsertPcbPlacement,
} from "../../pcb/pcb-store";
import type {
  ParsedKicadPcb,
  ParsedKicadPcbFootprint,
  ParsedKicadPcbGraphic,
  ParsedKicadPcbZone,
} from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import { schematicParts } from "../../schema";
import { eq } from "drizzle-orm";
import {
  KICAD_CANONICAL_FRAME_V1,
  type KicadBoardFrame,
  type KicadSide,
} from "./kicad-frame";
import { boardDrawings } from "./board-drawings";
import { takeFootprintApart } from "./board-only-footprints";
import { importedReferenceText } from "./reference-text";
import { kicadImportWarning } from "./report";

const COPPER_LAYERS: readonly PcbCopperLayerId[] = [
  "F.Cu",
  "In1.Cu",
  "In2.Cu",
  "B.Cu",
];

type DbClient = BetterSQLite3Database<Record<string, unknown>>;

export interface PcbInsertResult {
  placementsSeeded: number;
  placementsRepositioned: number;
  tracesInserted: number;
  viasInserted: number;
  zonesInserted: number;
  keepoutsInserted: number;
  segmentsDropped: number;
  /** Free pad id → its net's name in KiCad, for `resolveImportedNetHints`. */
  freePadNets: Map<string, string>;
  warnings: KicadProjectImportWarning[];
}

export interface PcbInsertOptions {
  designId: string;
  pcb: ParsedKicadPcb;
  /** Every `(footprint …)` node in file order (`readBoardFootprintNodes`). */
  footprintNodes: readonly SExpr[][];
  /** refdes → partId map produced by insert-schematic. */
  partIdByRefdes: Map<string, string>;
  /** Board centre, already in OpenPCB coordinates. */
  boardCenterMm: { x: number; y: number };
  /** The import's one KiCad → OpenPCB frame. */
  frame?: KicadBoardFrame;
}

export function insertPcbEntities(
  tx: DbClient,
  options: PcbInsertOptions,
  timestamp: string,
): PcbInsertResult {
  const frame = options.frame ?? KICAD_CANONICAL_FRAME_V1;
  const result: PcbInsertResult = {
    placementsSeeded: 0,
    placementsRepositioned: 0,
    tracesInserted: 0,
    viasInserted: 0,
    zonesInserted: 0,
    keepoutsInserted: 0,
    segmentsDropped: 0,
    freePadNets: new Map(),
    warnings: [],
  };

  // ─── Placements (seed + reposition from KiCad coordinates) ───
  // syncPcbPlacementsFromSchematic needs each schematic part's footprint
  // snapshot — we re-read those rows and pair them with the inserted parts.
  const schematicPartRows = tx
    .select()
    .from(schematicParts)
    .where(eq(schematicParts.designId, options.designId))
    .all();
  const seedInput = schematicPartRows.map((row) => ({
    id: row.id,
    componentId: row.componentId,
    reference: row.reference,
    footprint: JSON.parse(
      row.footprintSnapshotJson,
    ) as PcbPlacedPart["footprint"],
  }));
  const { placements: seeded } = syncPcbPlacementsFromSchematic({
    db: tx,
    designId: options.designId,
    schematicParts: seedInput,
    boardCenter: options.boardCenterMm,
    defaultLayer: "F.Cu",
    timestamp,
  });
  result.placementsSeeded = seeded.length;

  const placementByPartId = new Map(seeded.map((p) => [p.partId, p]));
  const placedPartIds = new Set<string>();

  // Reposition each seeded placement using the .kicad_pcb footprint's at/layer.
  const boardOnly = { taken: [] as string[], dropped: [] as string[], graphics: [] as ParsedKicadPcbGraphic[] };
  for (const fp of options.pcb.footprints) {
    const side = footprintSide(fp);
    const placed = {
      positionMm: frame.pointMm(fp.at),
      rotationDeg: frame.placementRotationDeg(fp.rotationDeg, side),
      layer: side === "back" ? ("B.Cu" as const) : ("F.Cu" as const),
      mirrored: frame.placementMirrored(side),
    };
    const partId = options.partIdByRefdes.get(fp.reference);
    const placement = partId ? placementByPartId.get(partId) : undefined;
    // The library footprint was taken from the first instance of a reference,
    // so a second one is no part either.
    if (!partId || !placement || placedPartIds.has(partId)) {
      const node = options.footprintNodes[fp.sourceIndex] ?? [];
      const loose = takeFootprintApart(fp, node, placed, frame, options.pcb.copperLayerCount);
      if (loose.blockers.length > 0) {
        boardOnly.dropped.push(`${fp.reference} (${loose.blockers.join("; ")})`);
        continue;
      }
      boardOnly.taken.push(fp.reference);
      boardOnly.graphics.push(...loose.graphics);
      for (const pad of loose.pads) insertPcbFreePad(tx, options.designId, pad, timestamp);
      for (const [id, net] of loose.padNets) result.freePadNets.set(id, net);
      for (const loss of loose.losses) {
        result.warnings.push({
          code: "footprint_detail_not_imported",
          severity: "warning",
          message: `${fp.reference}: ${loss}`,
        });
      }
      continue;
    }
    placedPartIds.add(partId);
    const repositioned: PcbPlacedPart = { ...placement, ...placed };
    const referenceText = importedReferenceText(fp, repositioned, frame);
    if (referenceText) repositioned.referenceText = referenceText;
    upsertPcbPlacement(tx, options.designId, repositioned, timestamp);
    const { dnp, excludeFromBom, excludeFromPosFiles } = fp.attr;
    if (dnp || excludeFromBom || excludeFromPosFiles) {
      const row = schematicPartRows.find((part) => part.id === partId)!;
      const properties = {
        ...(JSON.parse(row.propertiesJson) as Record<string, unknown>),
        ...(dnp && { dnp }),
        ...(excludeFromBom && { excludeFromBom }),
        ...(excludeFromPosFiles && { excludeFromPosition: true }),
      };
      tx.update(schematicParts)
        .set({ propertiesJson: JSON.stringify(properties) })
        .where(eq(schematicParts.id, partId))
        .run();
    }
    result.placementsRepositioned += 1;
  }

  if (boardOnly.taken.length > 0) {
    result.warnings.push(
      kicadImportWarning("board_only_footprint_decomposed", { details: { items: boardOnly.taken } }),
    );
  }
  if (boardOnly.dropped.length > 0) {
    result.warnings.push(
      kicadImportWarning("board_only_footprint_dropped", { details: { items: boardOnly.dropped } }),
    );
  }

  // ─── Traces ───
  const tracesByLayer = new Map<string, number>();
  let arcDerivedCount = 0;
  for (const segment of options.pcb.segments) {
    const layer = pickCopperLayer(segment.layer);
    const start = frame.point(segment.start);
    const end = frame.point(segment.end);
    const trace: PcbTrace = {
      id: crypto.randomUUID(),
      // Commit resolves exact named hints after insertion, preserving this
      // source spelling as provenance beside the durable id when successful.
      netId: null,
      netName: segment.netName ?? null,
      netClassId: "default",
      layer,
      widthMm: segment.widthMm,
      pointsNm: [start, end],
      segmentMode:
        start.x === end.x || start.y === end.y
          ? "manhattan-90"
          : "manhattan-45",
    };
    if (start.x === end.x && start.y === end.y) {
      result.segmentsDropped += 1;
      continue;
    }
    insertPcbTrace(tx, options.designId, trace, timestamp);
    result.tracesInserted += 1;
    tracesByLayer.set(layer, (tracesByLayer.get(layer) ?? 0) + 1);
    if (segment.originatedFromArc) arcDerivedCount += 1;
  }
  if (arcDerivedCount > 0) {
    result.warnings.push({
      code: "arc_tessellated",
      severity: "info",
      message: `Tessellated ${arcDerivedCount} arc-track chord segment(s) into straight Manhattan-45 polylines.`,
    });
  }

  // ─── Vias ───
  const { tenting, viasOnMask } = options.pcb.setup;
  const openVias = tenting ? !tenting.front && !tenting.back : viasOnMask;
  for (const v of options.pcb.vias) {
    const fromLayer = pickCopperLayer(v.layers[0]);
    const toLayer = pickCopperLayer(v.layers[1]);
    const via: PcbVia = {
      id: crypto.randomUUID(),
      netId: null,
      netName: v.netName ?? null,
      netClassId: "default",
      centerMm: frame.pointMm(v.at),
      diameterMm: v.sizeMm,
      drillMm: v.drillMm,
      fromLayer,
      toLayer,
      // KiCad writes a BURIED via with the `blind` token too (contract 10
      // §5.3): the span tells them apart — `blind` touches exactly one outer
      // copper layer, `buried` touches none.
      viaType: resolveImportedViaType(v.type, fromLayer, toLayer),
      protection: openVias ? "none" : "tented",
      provenance: "route",
    };
    insertPcbVia(tx, options.designId, via, timestamp);
    result.viasInserted += 1;
  }

  const ringless = options.pcb.vias.filter((v) => v.removesUnusedLayers);
  if (ringless.length > 0) {
    result.warnings.push(
      kicadImportWarning("via_unused_layers_kept", { details: { items: [`${ringless.length} vias`] } }),
    );
  }

  const tracesWithoutName =
    result.tracesInserted -
    options.pcb.segments.filter((s) => s.netName).length;
  if (tracesWithoutName > 0) {
    result.warnings.push({
      code: "pcb_traces_missing_net_name",
      severity: "info",
      message: `${tracesWithoutName} trace(s) had no resolved net name; their net ids remain unassigned for review.`,
    });
  }

  // ─── Zones + keepouts (S3a contract §8) ───
  insertKeepouts(tx, options, frame, timestamp, result);
  insertZones(tx, options, frame, timestamp, result);
  if (result.zonesInserted > 0 || result.keepoutsInserted > 0) {
    result.warnings.push({
      code: "pcb_zones_imported",
      severity: "info",
      message: `Imported ${result.zonesInserted} copper zone(s) and ${result.keepoutsInserted} keepout(s).`,
    });
  }

  // ─── Board text and drawings ───
  const drawings = boardDrawings(
    [...options.pcb.graphics, ...boardOnly.graphics],
    frame,
  );
  for (const shape of drawings.shapes) insertPcbOverlayShape(tx, options.designId, shape, timestamp);
  for (const text of drawings.texts) insertPcbOverlayText(tx, options.designId, text, timestamp);
  result.warnings.push(...drawings.warnings);

  // Silence unused — kept for future ratsnest / projection wiring.
  void loadPcbPlacements;

  return result;
}

/**
 * KiCad rule areas → `PcbKeepout` rows. A rule area on no copper layer, or one
 * whose contour fails the shared ring test, is dropped with a warning rather
 * than persisted as a row `parsePcbKeepoutRecord` would later reject.
 */
function insertKeepouts(
  tx: DbClient,
  options: PcbInsertOptions,
  frame: KicadBoardFrame,
  timestamp: string,
  result: PcbInsertResult,
): void {
  for (const k of options.pcb.keepouts) {
    const layers = warnNonCopperLayers(k.layers, "Rule area", k.name, result);
    if (layers.length === 0) continue;
    const pointsMm = k.polygonPointsMm.map(frame.pointMm);
    if (!warnRingValid(pointsMm, "Rule area", k.name, result)) continue;
    // Holes included: ignoring one only widens the forbidden area, which is
    // the safe direction for a rule area (contract §8).
    if (k.extraContours > 0) {
      result.warnings.push({
        code: "zone_extra_contour_dropped",
        severity: "warning",
        message: `Rule area ${zoneLabel(k.name)} has ${k.extraContours} additional contour(s); only the first was imported.`,
      });
    }
    const keepout: PcbKeepout = {
      id: crypto.randomUUID(),
      name: k.name,
      enabled: true,
      lockedAt: k.locked ? timestamp : null,
      layers,
      pointsMm,
      restrictions: k.restrictions,
    };
    insertPcbKeepout(tx, options.designId, keepout, timestamp);
    result.keepoutsInserted += 1;
  }
}

/** Copper zones → one `PcbZone` per copper layer (contract §8, §2: one zone = one layer). */
function insertZones(
  tx: DbClient,
  options: PcbInsertOptions,
  frame: KicadBoardFrame,
  timestamp: string,
  result: PcbInsertResult,
): void {
  const priorities = zonePriorities(options.pcb.zones);
  for (const z of options.pcb.zones) {
    const layers = warnNonCopperLayers(z.layers, "Zone", z.name, result);
    if (layers.length === 0) continue;
    const pointsMm = z.polygonPointsMm.map(frame.pointMm);
    const holesMm = z.holes.map((hole) => hole.map(frame.pointMm));
    if (!warnRingValid(pointsMm, "Zone", z.name, result)) continue;
    if (z.fillModeHatch) {
      result.warnings.push({
        code: "zone_hatched_fill_as_solid",
        severity: "warning",
        message: `Zone ${zoneLabel(z.name)} uses a hatched fill; imported as a solid fill.`,
      });
    }
    if (z.extraContours > 0) {
      result.warnings.push({
        code: "zone_extra_contour_dropped",
        severity: "warning",
        message: `Zone ${zoneLabel(z.name)} has ${z.extraContours} additional outline(s); only the first was imported.`,
      });
    }
    const region = buildZoneRegion(pointsMm, holesMm);
    // A cutout that survives flattening as an unusable ring is never DROPPED
    // (that would pour more copper than drawn): the zone comes in disabled,
    // keeping the holes, and the user fixes it (copper-pour contract §11).
    const holesValidity = zoneRegionValidity(region);
    const holesUsable = !isZoneHoleInvalidity(holesValidity);
    if (!holesUsable) {
      result.warnings.push({
        code: "zone_hole_invalid_import",
        severity: "warning",
        message: `Zone ${zoneLabel(z.name)} has a cutout that is not usable (${holesValidity}); imported disabled so it pours no copper.`,
      });
    }
    if (layers.length > 1) {
      result.warnings.push({
        code: "zone_multilayer_split",
        severity: "info",
        message: `Zone ${zoneLabel(z.name)} spans ${layers.length} copper layers; split into one zone per layer (${layers.join(", ")}).`,
      });
    }
    for (const layer of layers) {
      insertPcbZone(
        tx,
        options.designId,
        // A fresh region per row: two layers must not alias one points array.
        buildZone(z, layer, buildZoneRegion(pointsMm, holesMm), priorities.get(z)!, holesUsable, timestamp),
        timestamp,
      );
      result.zonesInserted += 1;
    }
  }
}

/**
 * Where areas of two nets meet at the same priority, KiCad gives the copper to
 * the one with the greater uuid. Here neither would get it, so that one takes
 * the next number, and all above it move up.
 */
function zonePriorities(
  zones: readonly ParsedKicadPcbZone[],
): Map<ParsedKicadPcbZone, number> {
  const ordered = [...zones].sort(
    (a, b) => a.priority - b.priority || ((a.uuid ?? "") < (b.uuid ?? "") ? -1 : 1),
  );
  let raised = 0;
  return new Map(
    ordered.map((zone, index) => {
      const tied = ordered
        .slice(0, index)
        .some(
          (below) =>
            below.priority === zone.priority &&
            below.netName !== zone.netName &&
            below.layers.some((layer) => zone.layers.includes(layer)),
        );
      if (tied) raised += 1;
      return [zone, zone.priority + raised];
    }),
  );
}

/** Outline plus its cutouts; an empty cutout list leaves the key off (§11). */
function buildZoneRegion(
  pointsMm: readonly PcbPointMm[],
  holes: readonly PcbPointMm[][],
): PcbZone["region"] {
  const holesMm = holes
    .filter((hole) => hole.length >= 3)
    .map((hole) => hole.map((p) => ({ x: p.x, y: p.y })));
  return {
    kind: "polygon",
    pointsMm: pointsMm.map((p) => ({ x: p.x, y: p.y })),
    ...(holesMm.length === 0 ? {} : { holesMm }),
  };
}

function buildZone(
  z: ParsedKicadPcbZone,
  layer: PcbCopperLayerId,
  region: PcbZone["region"],
  priority: number,
  enabled: boolean,
  timestamp: string,
): PcbZone {
  const zone: PcbZone = {
    id: crypto.randomUUID(),
    name: z.name,
    // Fail safe: a zone whose drawn shape we cannot reproduce must not pour.
    enabled,
    lockedAt: z.locked ? timestamp : null,
    layer,
    // Commit resolves this hint together with trace/via hints. Keeping the
    // original name also preserves review evidence when no named match exists.
    netId: null,
    netName: z.netName,
    region,
    priority,
  };
  // Overrides are written only when the file carried the token — an absent
  // override inherits the board rule (contract §6).
  if (z.padConnection !== null) zone.padConnection = z.padConnection;
  // KiCad reads an area without this token as 0.5 mm.
  zone.clearanceMm = z.clearanceMm ?? DEFAULT_POUR_TO_COPPER_MM;
  if (z.minThicknessMm !== null) zone.minWidthMm = z.minThicknessMm;
  if (z.thermal !== null) zone.thermal = z.thermal;
  // KiCad leaves the token out for "always", and keeps every piece of an area
  // without a net (contract 03 §8).
  zone.islandRemoval = z.netName ? (z.islandRemoval ?? "always") : "never";
  return zone;
}

/** Keeps the copper layer ids, warning once about everything else it dropped. */
function warnNonCopperLayers(
  layers: readonly string[],
  kind: string,
  name: string | null,
  result: PcbInsertResult,
): PcbCopperLayerId[] {
  const kept = layers.filter((l): l is PcbCopperLayerId => isCopperLayerId(l));
  const dropped = layers.filter((l) => !isCopperLayerId(l));
  if (dropped.length > 0) {
    result.warnings.push({
      code: "zone_layer_unsupported",
      severity: "warning",
      message: `${kind} ${zoneLabel(name)} references non-copper layer(s) ${dropped.join(", ")}; ${
        kept.length > 0 ? "those layers were dropped" : "nothing was imported"
      }.`,
    });
  } else if (kept.length === 0) {
    result.warnings.push({
      code: "zone_layer_unsupported",
      severity: "warning",
      message: `${kind} ${zoneLabel(name)} declares no layer; nothing was imported.`,
    });
  }
  return kept;
}

function warnRingValid(
  pointsMm: PcbPointMm[],
  kind: string,
  name: string | null,
  result: PcbInsertResult,
): boolean {
  const validity = zoneRingValidity(pointsMm);
  if (validity === "ok") return true;
  result.warnings.push({
    code: "zone_ring_invalid",
    severity: "warning",
    message: `${kind} ${zoneLabel(name)} has an invalid outline (${validity}); dropped.`,
  });
  return false;
}

function zoneLabel(name: string | null): string {
  return name ? `'${name}'` : "(unnamed)";
}

function pickCopperLayer(layer: string): PcbCopperLayerId {
  // Accept any valid copper-layer id (2–32 stackup); everything else → F.Cu.
  return isCopperLayerId(layer) ? layer : "F.Cu";
}

export function footprintSide(fp: ParsedKicadPcbFootprint): KicadSide {
  return fp.layer === "B.Cu" ? "back" : "front";
}

/**
 * `(via blind …)` / `(via micro …)` → the designer's four-value via type. The
 * KiCad board file format has only those two tokens, so a buried via arrives
 * as `blind` and is recognised by its span touching no outer layer
 * (manufacturability contract 10 §5.3).
 */
function resolveImportedViaType(
  token: "through" | "blind" | "micro",
  fromLayer: PcbCopperLayerId,
  toLayer: PcbCopperLayerId,
): PcbVia["viaType"] {
  if (token === "micro") return "micro";
  if (token !== "blind") return "through";
  const outerCount =
    (isOuterCopperLayer(fromLayer) ? 1 : 0) +
    (isOuterCopperLayer(toLayer) ? 1 : 0);
  if (outerCount === 1) return "blind";
  if (outerCount === 0) return "buried";
  return "through";
}

function isOuterCopperLayer(layer: PcbCopperLayerId): boolean {
  return layer === "F.Cu" || layer === "B.Cu";
}
