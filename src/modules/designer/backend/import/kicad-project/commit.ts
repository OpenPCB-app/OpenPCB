import { assertQualifiedProjectImport } from "../../capability-quarantine";
/**
 * KiCad project import — commit phase.
 *
 * Full pipeline:
 *   1. Parse + inspect (counts, warnings, components-reuse-vs-missing). No DB writes.
 *   2. Library-ingest project-embedded symbols + footprints; cache componentId
 *      per distinct (symbol, footprint content) and per refdes. Each library
 *      `commitKicadImport` call manages its own transaction; ingest rows are
 *      content-hashed so a partial failure leaves no orphans of concern.
 *   3. Pre-resolve LibraryComponentPlacementDetail for each ingested component
 *      (async hop done outside the inserter transaction).
 *   4. Single Drizzle transaction:
 *        a. Insert design head.
 *        b. Insert the schematic entities of all sheets (parts + pins, labels,
 *           power primitives, wires).
 *        c. Initialize durable identity and compare the nets with KiCad's.
 *        d. Insert PCB entities, bind their nets and the net classes through the
 *           pads each KiCad net has, and insert the board settings.
 *        e. Compare the imported pads with the `.kicad_pcb` pads.
 *        f. Insert synthetic `import_kicad_project` command-log row.
 *
 * KiCad is Y-down, OpenPCB Y-up. One `KicadBoardFrame` is chosen per import and
 * handed to every step that reads a KiCad coordinate or angle (KF1).
 *
 * The sheets are laid out side by side on OpenPCB's one sheet, once for every
 * time the project uses them (`sheet-instances.ts`).
 */

import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { ValidationError } from "../../../../../core/contracts/errors";
import type {
  KicadProjectCommitResult,
  KicadProjectDeferredEntityKind,
  KicadProjectImportWarning,
  PcbBoardSettings,
  PcbDesignRules,
  PcbLayerCount,
  PcbNetClass,
} from "../../../../../sdks/designer";
import type {
  LibraryComponentPlacementDetail,
  LibrarySDK,
} from "../../../../../sdks/library";
import { parsePcbLayerCount } from "../../../../../sdks/designer";
import { MODULE_SDK_TOKENS } from "../../../../../sdks";
import type { CoreBackendModuleContext } from "../../../../../core/contracts/modules/backend-module";
import { resolveCaptureRuntime } from "../../capture";
import { designEventsFor } from "../../design-events";
import { commandLog, designHeads, pcbEntities } from "../../schema";
import { createDefaultPcbBoardSettings } from "../../pcb/pcb-defaults";
import { loadPcbPlacements, serializePcbBoardSettings } from "../../pcb/pcb-store";
import { correlateNetPads } from "../../pcb/net-pad-correlation";
import { loadSchematicProjection } from "../../projection-read";
import {
  parseKicadPcb,
  type ParsedKicadPcb,
} from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import {
  buildInspectReport,
  resolveProjectFiles,
  type ResolvedProjectFiles,
} from "./inspect";
import { buildBoardShape, type ImportedBoardShape } from "./board-outline";
import {
  ingestProjectComponents,
  readBoardFootprintNodes,
  selectImportFrame,
} from "./ingest-library";
import { ingestProjectModels } from "./ingest-models";
import {
  checkImportedNets,
  insertSchematicEntities,
  placeUnits,
} from "./insert-schematic";
import { insertPcbEntities } from "./insert-pcb";
import {
  boardImportFrameStamp,
  type KicadBBoxMm,
  type KicadBoardFrame,
} from "./kicad-frame";
import { kicadImportWarning } from "./report";
import { checkImportedPads } from "./verify-pads";
import {
  buildSheetInstances,
  collectComponents,
  linkFootprints,
} from "./sheet-instances";
import { initializeNetIdentity } from "../../net-identity/sync";
import {
  netsByKicadPads,
  netsByKicadPins,
  resolveImportedNetHints,
  resolvePerNetClassAssignments,
} from "./net-references";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;

type LibraryLookup = (libId: string) => Promise<string | null>;

export interface CommitOptions {
  designName?: string;
  archiveFileName: string;
  archiveBytes: Uint8Array;
  libraryComponentLookup: LibraryLookup;
}

export async function commitKicadProjectImport(
  ctx: CoreBackendModuleContext,
  options: CommitOptions,
): Promise<KicadProjectCommitResult> {
  assertQualifiedProjectImport();
  const files = resolveProjectFiles(options.archiveBytes);
  const report = await buildInspectReport(
    files,
    options.libraryComponentLookup,
  );

  const timestamp = new Date().toISOString();
  const designId = crypto.randomUUID();
  const designName = (options.designName?.trim() || report.projectName).slice(
    0,
    255,
  );

  // Re-parse with full per-sheet detail (the inspect report keeps a thin
  // summary and already holds the warnings about the sheets).
  const { sheets } = buildSheetInstances(files.schematicSheets);
  const { components, warnings: componentWarnings } = collectComponents(sheets);
  const board = parseKicadPcb(files.pcbContent);
  const pcb = {
    ...board,
    footprints: linkFootprints(board.footprints, components),
  };
  const namedZeroNet = pcb.nets.find((net) => net.ordinal === 0 && net.name.trim().length > 0);
  if (namedZeroNet) {
    throw new ValidationError(`KiCad net ordinal 0 cannot have a nonblank name ('${namedZeroNet.name}').`);
  }
  const frame = selectImportFrame();
  const footprintNodes = readBoardFootprintNodes(files.pcbContent);
  const boardShape = buildBoardShape(pcb, frame);
  const settings = buildBoardSettings(
    report,
    pcb,
    timestamp,
    boardShape,
    frame,
  );
  const warnings: KicadProjectImportWarning[] = [
    ...report.warnings,
    ...componentWarnings,
  ];
  if (boardShape.approximated) {
    warnings.push(kicadImportWarning("board_outline_approximated"));
  }
  if (pcb.setup.padToPasteClearanceRatio) {
    warnings.push(
      kicadImportWarning("board_setup_unsupported", {
        details: { tokens: ["pad_to_paste_clearance_ratio"] },
      }),
    );
  }

  // Step 2 — library ingestion. Outside the design transaction because the
  // library module opens its own transactions per commit; ingestion is
  // idempotent (content-hashed) so partial progress on retry is fine.
  const ingestion = ingestProjectComponents(ctx, {
    components,
    pcb,
    footprintNodes,
    frame,
  });
  for (const unresolved of ingestion.unresolved) {
    warnings.push({
      code: "component_unresolved",
      severity: "warning",
      message: `${unresolved.refdes}: ${unresolved.reason}`,
    });
  }

  const keptOffBoard = new Set(
    components
      .filter(({ units }) => !units[0]!.symbol.onBoard)
      .map(({ reference }) => reference),
  );
  const withoutFootprint = ingestion.withoutFootprint.filter(
    ({ refdes }) => !keptOffBoard.has(refdes),
  );
  if (withoutFootprint.length > 0) {
    warnings.push(
      kicadImportWarning("schematic_part_without_footprint", {
        details: {
          items: withoutFootprint.map(({ refdes, reason }) =>
            reason ? `${refdes} (${reason})` : refdes,
          ),
        },
      }),
    );
  }

  for (const { refdeses, footprintLosses } of ingestion.entries) {
    for (const loss of footprintLosses) {
      warnings.push({
        code: "footprint_detail_not_imported",
        severity: "warning",
        message: `${refdeses.join(", ")}: ${loss}`,
      });
    }
  }

  if (ingestion.variantFootprintLibIds.length > 0) {
    warnings.push(
      kicadImportWarning("footprint_instance_variants", {
        details: { items: ingestion.variantFootprintLibIds },
      }),
    );
  }

  // Step 2b — attach 3D models bundled in the project ZIP to their footprints.
  // Best-effort: matches by basename; silently skips when models are not
  // bundled (which is the common case for KiCad projects that reference
  // global model libraries via absolute path).
  const modelIngestion = await ingestProjectModels(ctx, {
    archiveBytes: options.archiveBytes,
    pcbFootprints: pcb.footprints,
    componentByRefdes: ingestion.componentByRefdes,
    ingestionEntries: ingestion.entries,
  });
  if (modelIngestion.modelsQueued > 0) {
    warnings.push({
      code: "models_3d_queued",
      severity: "info",
      message: `Queued ${modelIngestion.modelsQueued} 3D model(s) for STEP→GLB conversion.`,
    });
  }
  if (modelIngestion.modelsSkippedMissing > 0) {
    warnings.push({
      code: "models_3d_skipped",
      severity: "info",
      message: `Skipped ${modelIngestion.modelsSkippedMissing} 3D model reference(s) not bundled in the ZIP.`,
    });
  }

  const library = ctx.sdk.get<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY);
  if (!library) {
    throw new Error(
      "Library SDK unavailable; cannot complete KiCad project import",
    );
  }

  // Step 3 — pre-resolve placement details so the inserters can be fully sync
  // (Drizzle's better-sqlite3 transaction callback is synchronous).
  const detailByRefdes = new Map<string, LibraryComponentPlacementDetail>();
  const detailByUse = new Map<string, LibraryComponentPlacementDetail | null>();
  const withoutDetail: string[] = [];
  for (const component of components) {
    const { reference } = component;
    const componentId = ingestion.componentByRefdes.get(reference);
    if (!componentId) continue;
    const { units } = placeUnits(component, frame);
    const use = `${componentId}|${JSON.stringify(units)}`;
    const detail =
      detailByUse.get(use) ??
      (await library.resolveComponentForPlacement(componentId, {
        unitPositions: units,
      }));
    detailByUse.set(use, detail);
    if (detail) detailByRefdes.set(reference, detail);
    else withoutDetail.push(reference);
  }
  if (withoutDetail.length > 0) {
    warnings.push(
      kicadImportWarning("schematic_part_detail_unavailable", {
        details: { items: withoutDetail },
      }),
    );
  }

  // Step 4 — single transaction with all design-side inserts.
  const txResult = ctx.db.transaction(
    (
      txRaw,
    ): {
      schematic: ReturnType<typeof insertSchematicEntities>;
      pcb: ReturnType<typeof insertPcbEntities>;
    } => {
      const tx = txRaw as DbClient;

      tx.insert(designHeads)
        .values({
          id: designId,
          name: designName,
          revision: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();

      const schematic = insertSchematicEntities(
        tx,
        {
          designId,
          sheets,
          components,
          detailByRefdes,
          frame,
        },
        timestamp,
      );

      // Allocate once from the complete schematic before persisting any
      // references; later projection reads must not migrate this new import.
      const nets = initializeNetIdentity(tx, designId, "kicad-import", timestamp);
      const projection = loadSchematicProjection(tx, designId)!;
      const netMismatch = checkImportedNets(
        projection,
        schematic.kicadNetByPinId,
      );
      if (netMismatch) warnings.push(netMismatch);
      const pcbResult = insertPcbEntities(
        tx,
        {
          designId,
          pcb,
          footprintNodes,
          partIdByRefdes: schematic.partIdByRefdes,
          boardCenterMm: settings.outline.centerMm,
          frame,
        },
        timestamp,
      );
      const placements = loadPcbPlacements(tx, designId);
      const padNets = padNetIds(
        correlateNetPads(projection, placements),
      );
      const byPads = new Map([
        ...netsByKicadPins(nets, schematic),
        ...netsByKicadPads(
          pcb,
          placements,
          schematic.partIdByRefdes,
          padNets,
        ),
      ]);
      resolveImportedNetHints(tx, designId, nets, warnings, timestamp, byPads, pcbResult.freePadNets);
      const assignments = resolvePerNetClassAssignments(
        nets,
        settings,
        report.netClassAssignments ?? {},
        warnings,
        byPads,
      );
      tx.insert(pcbEntities).values({
        id: crypto.randomUUID(), designId, kind: "board_settings",
        payloadJson: serializePcbBoardSettings(undefined, { ...settings, perNetClassAssignments: assignments }),
        createdAt: timestamp, updatedAt: timestamp,
      }).run();

      const padMismatch = checkImportedPads({
        pcb,
        footprintNodes,
        frame,
        layerCount: settings.layerCount,
        placements,
        partIdByRefdes: schematic.partIdByRefdes,
        padNetIds: padNets,
      });
      if (padMismatch) warnings.push(padMismatch);

      // Synthetic command-log row — informational, marks the design as
      // KiCad-imported in undo/history traces.
      tx.insert(commandLog)
        .values({
          commandId: crypto.randomUUID(),
          designId,
          sessionId: "import-kicad-project",
          commandType: "import_kicad_project",
          commandJson: JSON.stringify({
            type: "import_kicad_project",
            archiveFileName: options.archiveFileName,
            projectName: report.projectName,
            schematicSheetCount: report.schematicSheetCount,
            ingestedComponents: ingestion.entries.length,
            // The store treats an import without the canonical stamp as mirrored.
            frame: boardImportFrameStamp(frame),
          }),
          resultJson: JSON.stringify({
            partsInserted: schematic.partsInserted,
            wiresInserted: schematic.wiresInserted,
            labelsInserted: schematic.labelsInserted,
            primitivesInserted: schematic.primitivesInserted,
            tracesInserted: pcbResult.tracesInserted,
            viasInserted: pcbResult.viasInserted,
          }),
          issuedAt: Date.now(),
          appliedRevision: 0,
          createdAt: timestamp,
        })
        .run();

      return { schematic, pcb: pcbResult };
    },
  );
  const { schematic: schematicSummary, pcb: pcbSummary } = txResult;
  designEventsFor(ctx.db.db as object).publish({
    type: "design.created",
    designId,
    revision: 0,
  });

  warnings.push(...schematicSummary.warnings, ...pcbSummary.warnings);

  // Dataset capture (WP-D4): the importer bypasses dispatchCommand (it inserts
  // entities directly + one synthetic commandLog row), so actor:"import" is
  // recorded here — the only place with the data. Fail-isolated in the runtime.
  resolveCaptureRuntime(ctx).onImportCommitted(designId, {
    designName,
    partsInserted: schematicSummary.partsInserted,
    wiresInserted: schematicSummary.wiresInserted,
    pcbTracesInserted: pcbSummary.tracesInserted,
    pcbViasInserted: pcbSummary.viasInserted,
  });

  // Track what could not be fully ingested. With the full pipeline in place,
  // we only mark `library_ingestion` / `schematic_symbols` deferred if the
  // schematic referenced symbols but we ended up inserting zero parts.
  const deferred: KicadProjectDeferredEntityKind[] = [];
  if (
    report.counts.schematicSymbols > 0 &&
    schematicSummary.partsInserted === 0
  ) {
    deferred.push("schematic_symbols", "library_ingestion");
  }

  ctx.logger.info("imported KiCad project", {
    designId,
    designName,
    copperLayerCount: report.copperLayerCount,
    netClassesIngested: settings.netClasses.length,
    componentsIngested: ingestion.entries.length,
    componentsUnresolved: ingestion.unresolved.length,
    partsInserted: schematicSummary.partsInserted,
    wiresInserted: schematicSummary.wiresInserted,
    wiresDropped: schematicSummary.wiresDropped,
    labelsInserted: schematicSummary.labelsInserted,
    primitivesInserted: schematicSummary.primitivesInserted,
    pcbPlacementsRepositioned: pcbSummary.placementsRepositioned,
    pcbTracesInserted: pcbSummary.tracesInserted,
    pcbViasInserted: pcbSummary.viasInserted,
    warningCount: warnings.length,
  });

  return {
    designId,
    designName,
    applied: {
      boardOutline:
        settings.outline.widthMm > 0 && settings.outline.heightMm > 0,
      copperLayerCount: report.copperLayerCount,
      netClassesIngested: settings.netClasses.length,
      deferred,
    },
    warnings,
  };
}

/**
 * Re-export for tests + future refactors. The wizard uses this without
 * touching commit() when it only needs the report.
 */
export async function inspectKicadProjectFromBytes(
  archiveBytes: Uint8Array,
  libraryComponentLookup: LibraryLookup,
): Promise<{
  files: ResolvedProjectFiles;
  report: Awaited<ReturnType<typeof buildInspectReport>>;
}> {
  const files = resolveProjectFiles(archiveBytes);
  const report = await buildInspectReport(files, libraryComponentLookup);
  return { files, report };
}

/** `${placementId}|${padNumber}` → net id, as the PCB projection binds pads. */
function padNetIds(
  correlation: ReturnType<typeof correlateNetPads>,
): Map<string, string> {
  return new Map(
    [...correlation.netPads].flatMap(([netId, pads]) =>
      pads.map((pad) => [`${pad.placementId}|${pad.padNumber}`, netId] as const),
    ),
  );
}

/** Map parsed report → PcbBoardSettings, falling back to OpenPCB defaults. */
function buildBoardSettings(
  report: Awaited<ReturnType<typeof buildInspectReport>>,
  pcb: ParsedKicadPcb,
  timestamp: string,
  shape: ImportedBoardShape,
  frame: KicadBoardFrame,
): PcbBoardSettings {
  const base = createDefaultPcbBoardSettings(timestamp);
  const layerCount = pickLayerCount(report.copperLayerCount, base.layerCount);
  const outline =
    shape.outline ??
    boundingOutline(report.boardOutlineMm, frame) ??
    base.outline;
  const netClasses = mergeNetClasses(base.netClasses, report.netClasses);
  return {
    ...base,
    layerCount,
    outline,
    ...(shape.cutouts.length > 0 ? { cutouts: shape.cutouts } : {}),
    netClasses,
    designRules: applyKicadDesignRules(base.designRules, report, pcb),
    // KiCad reads a margin that the file leaves out as 0 (H14 §3.9).
    solderMaskExpansionMm: pcb.setup.padToMaskClearanceMm ?? 0,
    solderPasteExpansionMm: pcb.setup.padToPasteClearanceMm ?? 0,
    boardThicknessMm: pcb.boardThicknessMm ?? base.boardThicknessMm,
  };
}

/**
 * What KiCad checks when the project file leaves a minimum out
 * (`include/board_design_settings.h` and the `BOARD_DESIGN_SETTINGS`
 * constructor, KiCad 8.0 and 9.0).
 */
const KICAD_DEFAULT_RULES = {
  minClearanceMm: 0,
  minTrackWidthMm: 0,
  minViaDiameterMm: 0.5,
  minThroughHoleMm: 0.3,
  minViaAnnularMm: 0.1,
  minHoleToHoleMm: 0.25,
  minHoleClearanceMm: 0.25,
  minCopperEdgeClearanceMm: 0.5,
};

/**
 * KiCad's project minimums and its `Default` class clearance → OpenPCB's
 * design rules (rule-semantics contract §12.3), so a board is checked here
 * against the rules it was drawn to.
 *
 * KiCad judges a pair by the larger clearance of its two net classes, zones
 * included, and has no clearance beside them but the floor `min_clearance`. A
 * class can only tighten the board's per-kind clearances, so these take the
 * smallest class clearance.
 */
function applyKicadDesignRules(
  base: PcbDesignRules,
  report: Awaited<ReturnType<typeof buildInspectReport>>,
  pcb: ParsedKicadPcb,
): PcbDesignRules {
  const rules = { ...KICAD_DEFAULT_RULES, ...report.designRules };
  const smallest = Math.min(
    ...report.netClasses.map((nc) => nc.clearanceMm ?? Infinity),
  );
  const working = Number.isFinite(smallest)
    ? smallest
    : base.clearance.traceToTraceMm;
  const clearance: PcbDesignRules["clearance"] = {
    ...base.clearance,
    traceToTraceMm: working,
    traceToPadMm: working,
    padToPadMm: working,
    traceToViaMm: working,
    viaToViaMm: working,
    // Each copper area carries its own distance beside this one.
    pourToCopperMm: working,
    copperToBoardEdgeMm: rules.minCopperEdgeClearanceMm,
    // `min_hole_clearance` is KiCad's copper-to-hole rule — OpenPCB's
    // `copperToHoleMm` (batch-DRC contract 06 §4).
    copperToHoleMm: rules.minHoleClearanceMm,
  };
  const minimums: PcbDesignRules["minimums"] = {
    ...base.minimums,
    traceWidthMm: rules.minTrackWidthMm,
    // KiCad has ONE drill minimum; it floors both the plain drill and the via
    // drill (§12.3).
    drillSizeMm: rules.minThroughHoleMm,
    viaDrillMm: rules.minThroughHoleMm,
    annularRingMm: rules.minViaAnnularMm,
    viaDiameterMm: rules.minViaDiameterMm,
    holeToHoleMm: rules.minHoleToHoleMm,
    clearanceMm: rules.minClearanceMm,
  };
  // 0 is no minimum in KiCad. The solder-mask web is a value of the board file.
  const minBridgeMm = pcb.setup.solderMaskMinWidthMm;
  const { minConnectionMm, minSilkClearanceMm } = report.designRules ?? {};
  return {
    ...base,
    clearance,
    minimums,
    ...(minBridgeMm ? { solderMask: { minBridgeMm } } : {}),
    ...(minConnectionMm ? { dfm: { sliverWidthMm: minConnectionMm } } : {}),
    ...(minSilkClearanceMm
      ? { silkscreen: { silkToMaskClearanceMm: minSilkClearanceMm } }
      : {}),
  };
}

function pickLayerCount(
  fromKicad: number,
  fallback: PcbLayerCount,
): PcbLayerCount {
  // parsePcbLayerCount preserves 6/8/… stackups (P2); only fall back to the
  // existing board count when KiCad reported nothing usable.
  return fromKicad >= 2 ? parsePcbLayerCount(fromKicad) : fallback;
}

/** The Edge.Cuts bounding box, for a board whose edges form no closed loop. */
function boundingOutline(
  extent: KicadBBoxMm | null,
  frame: KicadBoardFrame,
): PcbBoardSettings["outline"] | null {
  if (!extent) return null;
  const { minXMm, minYMm: bottomMm, maxXMm, maxYMm: topMm } = frame.bboxMm(extent);
  return {
    kind: "rect",
    widthMm: Math.max(1, maxXMm - minXMm),
    heightMm: Math.max(1, topMm - bottomMm),
    centerMm: { x: (minXMm + maxXMm) / 2, y: (bottomMm + topMm) / 2 },
  };
}

function mergeNetClasses(
  defaults: PcbNetClass[],
  fromKicad: Awaited<ReturnType<typeof buildInspectReport>>["netClasses"],
): PcbNetClass[] {
  const builtInDefault = defaults[0]!;
  // OpenPCB gives nets like VBUS and GND the classes with these ids by name.
  // KiCad has no such rule, so no imported class may take one of them. Ids must
  // also be unique, and two KiCad names can slug alike ("USB+" / "USB-").
  const usedIds = new Set(defaults.map((nc) => nc.id));
  const classes = new Map<string, PcbNetClass>();
  for (const incoming of fromKicad) {
    const key = incoming.name.toLowerCase();
    const isDefault = key === builtInDefault.name.toLowerCase();
    const known = isDefault
      ? builtInDefault
      : defaults.find((nc) => nc.name.toLowerCase() === key);
    const clearanceMm = incoming.clearanceMm ?? known?.clearanceMm ?? 0.25;
    const gapMm = incoming.diffPairGapMm;
    classes.set(key, {
      id: isDefault
        ? builtInDefault.id
        : (classes.get(key)?.id ?? uniqueId(slugify(incoming.name), usedIds)),
      name: incoming.name,
      traceWidthMm: incoming.trackWidthMm ?? known?.traceWidthMm ?? 0.25,
      clearanceMm,
      viaDiameterMm: incoming.viaDiameterMm ?? known?.viaDiameterMm ?? 0.8,
      viaDrillMm: incoming.viaDrillMm ?? known?.viaDrillMm ?? 0.4,
      color: known?.color ?? "#d4d4d8",
      defaultViaProtection: known?.defaultViaProtection ?? "tented",
      // KiCad's checks use the gap only where it is below the clearance. A wider
      // one is a wish for its router; here it would be a target to be held.
      ...(gapMm && gapMm < clearanceMm ? { diffPairGapMm: gapMm } : {}),
    });
  }
  // The first class is the one a net without a class gets.
  const key = builtInDefault.name.toLowerCase();
  const first = classes.get(key) ?? builtInDefault;
  classes.delete(key);
  return [first, ...classes.values()];
}

function uniqueId(base: string, used: Set<string>): string {
  let id = base;
  for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
  used.add(id);
  return id;
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") || "class"
  );
}
