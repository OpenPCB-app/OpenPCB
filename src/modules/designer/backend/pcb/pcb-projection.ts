import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type {
  DesignerPcbProjection,
  DesignerNetIdentitySummary,
  DesignerSchematicProjection,
  DesignerUnmatchedNetPin,
  PcbBoardSettings,
  PcbFreeHole,
  PcbFreePad,
  PcbKeepout,
  PcbPlacedPart,
  PcbTrace,
  PcbVia,
  PcbZone,
} from "../../../../sdks/designer";
import type { LegalityInput } from "../../../../shared/drc/drc-context";
import {
  collectCopperZones,
  collectKeepouts,
  zonePourNets,
} from "../../../../shared/pcb-areas";
import { withPartValue } from "../../../../shared/rendering/pcb/footprint-labels";
import { withReferenceText } from "../../../../shared/rendering/pcb/reference-text";
import {
  boardPourSpecs,
  fillBoardPours,
  prepareBoardPours,
  type BoardCopperInput,
  type BoardFillInput,
  type PreparedBoardPour,
} from "./board-connectivity";
import { fillOnDrcWorker } from "../../../../shared/drc/worker/drc-worker-client";
import { missingFillKey } from "../../../../shared/rendering/copper-fill/copper-fill-geometry";
import { loadSchematicProjection } from "../projection-read";
import { collectUnresolvedFootprints } from "../../../../shared/pcb-geometry/unresolved-footprints";
import { correlateNetPads } from "./net-pad-correlation";
import { bindLegacyNetNames } from "../net-identity/legacy-mode";
import type { NetIdentityMode } from "../net-identity/types";
import { buildNetIdentitySummary } from "../net-identity/summary";
import {
  ensurePcbBoardSettings,
  loadPcbFreeHoles,
  loadPcbFreePads,
  loadPcbOverlayShapes,
  loadPcbOverlayTexts,
  loadPcbTraces,
  loadPcbVias,
  loadPcbKeepouts,
  loadPcbZones,
  migrateLegacyBoardFill,
  readStoredPcbRuleDiagnostics,
  onePlacementPerPart,
  syncPcbPlacementsFromSchematic,
} from "./pcb-store";
import { computeRatsnest } from "./ratsnest";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;

function assertIdentityMode(mode: NetIdentityMode): void {
  if (mode !== "legacy" && mode !== "durable") {
    throw new Error("PCB identity mode must be legacy or durable");
  }
}

/**
 * netId → net name for the design's schematic. The zone/keepout migration and
 * every net-name binding read the same map, so a board zone's persisted net
 * name is the one the schematic actually has.
 */
export function netNamesFromSchematic(
  schematic: DesignerSchematicProjection | null,
): Map<string, string> {
  const netNames = new Map<string, string>();
  if (!schematic) return netNames;
  for (const net of schematic.nets) {
    netNames.set(net.id, net.name);
  }
  return netNames;
}

/** The persisted rows of one PCB revision, plus the schematic they bind to. */
export interface PcbLegalityRows {
  schematic: DesignerSchematicProjection | null;
  board: PcbBoardSettings;
  placements: PcbPlacedPart[];
  traces: PcbTrace[];
  vias: PcbVia[];
  freeHoles: PcbFreeHole[];
  freePads: PcbFreePad[];
  zones: PcbZone[];
  keepouts: PcbKeepout[];
}

/**
 * A `LegalityInput` plus the two derivation by-products only the projection
 * needs: the binding warnings, and the zones the ambiguity rule left unbound
 * (so the projection does not report them a second time as "unresolved").
 * `LegalityInput` is what every consumer other than `loadPcbProjection` reads.
 */
export interface PcbLegalityAssembly extends LegalityInput {
  /** Always derived here, where the projection's field is optional. */
  padNets: Record<string, string>;
  /** Wired schematic pins that found no pad; the structural DRC check reports them. */
  unmatchedNetPins: DesignerUnmatchedNetPin[];
  warnings: string[];
  ambiguousZoneIds: Set<string>;
}

/**
 * The ONE derivation of "what the DRC/legality core sees on this board": net
 * names from the schematic, legacy-only importer hint binding, and the
 * schematic↔PCB pad correlation flattened into `padNets`. PURE — it reads rows
 * and writes nothing, which is what lets the copper commit gate (live-parity
 * contract 07 §6) build a context from the rows the dispatcher already holds
 * instead of from `loadPcbProjection`, whose placement sync would leak writes
 * into the command's undo patch.
 */
export function assemblePcbLegalityInput(
  rows: PcbLegalityRows,
  identityMode: NetIdentityMode,
): PcbLegalityAssembly {
  assertIdentityMode(identityMode);
  const { schematic, board } = rows;
  const netNames = netNamesFromSchematic(schematic);
  // Stored rows hold more than the board shows: see `loadPcbPlacements`.
  const partIds = new Set(schematic?.parts.map((part) => part.id));
  const placements = schematic
    ? onePlacementPerPart(rows.placements, board.outline).filter((placement) =>
        partIds.has(placement.partId),
      )
    : rows.placements;
  const correlation = schematic
    ? correlateNetPads(schematic, placements)
    : { padNets: {}, unmatchedNetPins: [], warnings: [] };

  const binding = identityMode === "legacy"
    ? bindLegacyNetNames(schematic, rows)
    : { traces: rows.traces, vias: rows.vias, zones: rows.zones, warnings: [], ambiguousZoneIds: new Set<string>() };

  return {
    board,
    placements,
    traces: binding.traces,
    vias: binding.vias,
    freeHoles: rows.freeHoles,
    freePads: rows.freePads,
    zones: binding.zones,
    keepouts: rows.keepouts,
    padNets: correlation.padNets,
    netNames: Object.fromEntries(netNames),
    unmatchedNetPins: correlation.unmatchedNetPins,
    warnings: [...correlation.warnings, ...binding.warnings],
    ambiguousZoneIds: binding.ambiguousZoneIds,
  };
}

interface LoadPcbParams {
  db: DbClient;
  designId: string;
  revision: number;
  timestamp: string;
  identityMode: NetIdentityMode;
}

/** The board as stored. Its ratsnest follows from the zone fills, which take the time. */
export interface UnfilledPcbProjection {
  projection: Omit<DesignerPcbProjection, "ratsnest">;
  copper: BoardCopperInput;
  fill: BoardFillInput;
}

export function loadPcbProjection(params: LoadPcbParams): DesignerPcbProjection {
  const board = readPcbProjection(params);
  return withRatsnest(board, prepareBoardPours(board.copper, board.fill));
}

/**
 * The same projection, with the zones filled on the DRC worker, so that the
 * main thread stays free for the rest of the app.
 */
export async function fillPcbProjection(
  board: UnfilledPcbProjection,
): Promise<DesignerPcbProjection> {
  const pours = prepareBoardPours(board.copper, board.fill);
  await fillOnDrcWorker(pours.flatMap(({ pour }) => missingFillKey(pour) ?? []));
  return withRatsnest(board, pours);
}

function withRatsnest(
  { projection, copper }: UnfilledPcbProjection,
  pours: readonly PreparedBoardPour[],
): DesignerPcbProjection {
  const { board, netNames } = projection;
  // ONE kernel run per net-bound zone (contract §9) — the ratsnest reasons
  // about the very islands the fill produced, never a second fill of its own.
  return {
    ...projection,
    ratsnest: computeRatsnest({
      ...copper,
      netNames: new Map(Object.entries(netNames)),
      netClasses: board.netClasses,
      perNetClassAssignments: board.perNetClassAssignments,
      pours: fillBoardPours(pours),
    }),
  };
}

/** Reads the rows inside the caller's transaction, and repairs what it must. */
export function readPcbProjection(params: LoadPcbParams): UnfilledPcbProjection {
  assertIdentityMode(params.identityMode);
  const ruleReadDiagnostics = readStoredPcbRuleDiagnostics(
    params.db,
    params.designId,
  );
  const schematic = loadSchematicProjection(params.db, params.designId);
  const netNames = netNamesFromSchematic(schematic);
  // Lazy one-time upgrade of the legacy per-layer fill toggle into persisted
  // board zone rows (contract §12.1) — BEFORE the zones are loaded below, and
  // before `ensurePcbBoardSettings` derives its in-memory legacy read view.
  migrateLegacyBoardFill(
    params.db,
    params.designId,
    netNames,
    params.timestamp,
    { mode: params.identityMode === "durable" ? "bound" : "name-hint" },
  );
  const board = ensurePcbBoardSettings(
    params.db,
    params.designId,
    params.timestamp,
  );

  // Schematic primitives (GND/PWR/NET_PORTAL) are deliberately excluded from
  // PCB placements — they are not parts, have no footprint, and exist only on
  // the schematic. The mapper below iterates `schematic.parts` only, so this
  // is a structural guarantee rather than an explicit filter.
  const { placements: storedPlacements, restaged } = schematic
    ? syncPcbPlacementsFromSchematic({
        db: params.db,
        designId: params.designId,
        schematicParts: schematic.parts.map((part) => ({
          id: part.id,
          componentId: part.componentId,
          reference: part.reference,
          footprint: part.footprint,
        })),
        boardCenter: board.outline.centerMm,
        outline: board.outline,
        defaultLayer: "F.Cu",
        timestamp: params.timestamp,
      })
    : { placements: [], restaged: [] };
  // Only here, on the way out: the stored footprint stays the library's, or the
  // sync above would take the moved name for an outdated footprint.
  const valueByPartId = new Map(
    schematic?.parts.map((part) => [part.id, part.value]),
  );
  const placements = storedPlacements.map(withReferenceText).map((placement) => {
    const { footprint, partId } = placement;
    const value = valueByPartId.get(partId);
    return footprint.preview && value !== undefined
      ? { ...placement, footprint: { ...footprint, preview: withPartValue(footprint.preview, value) } }
      : placement;
  });

  const overlayTexts = loadPcbOverlayTexts(params.db, params.designId);
  const overlayShapes = loadPcbOverlayShapes(params.db, params.designId);
  const zoneRecords = loadPcbZones(params.db, params.designId);
  const rows: PcbLegalityRows = {
    schematic, board, placements,
    traces: loadPcbTraces(params.db, params.designId),
    vias: loadPcbVias(params.db, params.designId),
    freeHoles: loadPcbFreeHoles(params.db, params.designId),
    freePads: loadPcbFreePads(params.db, params.designId),
    zones: zoneRecords.zones,
    keepouts: loadPcbKeepouts(params.db, params.designId),
  };
  const netIdentity: DesignerNetIdentitySummary = schematic
    ? buildNetIdentitySummary(params.db, params.designId, schematic, rows)
    : { status: "unmigrated", mode: "legacy", origin: null, lastError: "Schematic projection unavailable.",
      historiesArchived: null, groups: [], orphanedCopperCount: 0, inertRuleReferenceCount: 0, exportBlocked: true };

  // Net binding + pad correlation live in the pure assembler, so the commit
  // gate's row-built context sees the same board this projection describes.
  const {
    warnings: bindingWarnings,
    ambiguousZoneIds,
    unmatchedNetPins,
    ...legalityInput
  } = assemblePcbLegalityInput(rows, params.identityMode);
  const { traces, vias, freeHoles, freePads, zones, keepouts, padNets } =
    legalityInput;

  // The ONE derivation of "which copper areas exist" (zone/keepout contract
  // §3.1): explicit zones first, then the persisted board zone rows. Every
  // other consumer (connectivity, DRC, snapshot, Gerber, canvas) reads the same
  // list instead of re-assembling its own.
  const keepoutAreas = collectKeepouts({
    keepouts,
    layerCount: board.layerCount,
  });
  const copperAreas = collectCopperZones({
    zones,
    layerCount: board.layerCount,
    knownNetIds: new Set(netNames.keys()),
  });
  const copper = {
    layerCount: board.layerCount,
    placements,
    padNetIds: new Map(Object.entries(padNets)),
    freePads,
    traces,
    vias,
  };
  const fill = {
    board,
    freeHoles,
    pours: boardPourSpecs(
      copperAreas.zones,
      board.designRules,
      keepoutAreas.keepouts,
      zonePourNets(board, Object.fromEntries(netNames)),
    ),
  };

  const projection: UnfilledPcbProjection["projection"] = {
    designId: params.designId,
    revision: params.revision,
    board,
    netIdentity,
    ...(ruleReadDiagnostics.length > 0 ? { ruleReadDiagnostics } : {}),
    placements,
    traces,
    vias,
    freeHoles,
    freePads,
    overlayTexts,
    overlayShapes,
    zones,
    keepouts,
    netNames: Object.fromEntries(netNames),
    padNets,
    unmatchedNetPins,
    unresolvedFootprints: collectUnresolvedFootprints(placements),
    warnings: [
      ...restaged,
      // Pad-correlation warnings, then the zone / keepout derivation ones (a
      // zone off the stackup, an invalid ring, an unresolved net, a netless
      // board fill) — surfaced rather than swallowed by the derivation.
      ...bindingWarnings,
      // Read-time upgrade warnings (a v1 netless zone disabled, a hatched fill
      // read as solid) are design data the user can act on, so they surface
      // here instead of dying inside `loadPcbZones`.
      ...zoneRecords.warnings.map(
        (warning) => `${warning.code}: ${warning.detail}`,
      ),
      ...[...copperAreas.warnings, ...keepoutAreas.warnings]
        // A zone already reported ambiguous would otherwise be reported twice:
        // the binding pass leaves `netId` null, which the derivation then calls
        // unresolved.
        .filter(
          (warning) =>
            !(
              warning.code === "zone_net_unresolved" &&
              warning.id !== null &&
              ambiguousZoneIds.has(warning.id)
            ),
        )
        .map((warning) => `${warning.code}: ${warning.detail}`),
    ],
  };
  return { projection, copper, fill };
}
