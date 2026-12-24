import type {
  BomProjection,
  CreateDesignerDesignInput,
  DesignerCommand,
  DesignerCommandEnvelope,
  GerberExportOptions,
  DesignerDesignRecord,
  DesignerCopyDesignResult,
  DesignerDesignSummary,
  DesignerDispatchResult,
  DesignerOperationIdentity,
  DesignerOperationReceipt,
  DesignerOperationReceiptLookup,
  DesignerDesignCreationReceipt,
  DesignerDesignCreationResult,
  DesignerDesignCreationReceiptLookup,
  DesignerHistoryActionResult,
  DesignerHistorySnapshot,
  DesignerPcbProjection,
  DesignerSchematicProjection,
  DesignerSearchLibraryParams,
  DesignerStoredDrcState,
  DrcReport,
  ErcReport,
  KicadProjectCommitRequest,
  KicadProjectCommitResult,
  KicadProjectInspectReport,
  UpdateDesignerDesignInput,
} from "./types";
import type {
  LibraryComponent,
  LibraryComponentPlacementDetail,
} from "../library";

export type {
  DesignerDesignCreationReceipt,
  DesignerDesignCreationResult,
  DesignerDesignCreationReceiptLookup,
  DesignerOperationIdentity,
  DesignerOperationReceipt,
  DesignerOperationReceiptLookup,
  DesignerCommandLookup,
  DesignerRecoveryHead,
  DesignerRecoveryCompat,
  CreateDesignerDesignInput,
  DesignerAutoArrangeSchematicCommand,
  DesignerCommand,
  DesignerCommandEnvelope,
  DesignerCommandOkResult,
  DesignerCommentAnchor,
  DesignerCommentAnchorEntityKind,
  DesignerCommentAttachment,
  DesignerCommentCommand,
  DesignerCommentCommandEnvelope,
  DesignerCommentCommandResult,
  DesignerCommentMessage,
  DesignerCommentMessageKind,
  DesignerCommentReaction,
  DesignerCommentSurface,
  DesignerCommentSyncState,
  DesignerCommentThread,
  DesignerCommentThreadPage,
  DesignerCommentThreadStatus,
  DesignerCommentTodoStatus,
  DesignerCreateWireCommand,
  DesignerCreateWireJunctionCommand,
  DesignerUpdateWireGeometryCommand,
  DesignerDeleteEntityCommand,
  DesignerDuplicatePartCommand,
  DesignerDerivedNet,
  DesignerNetDiagnostic,
  DesignerDesignRecord,
  DesignerCopyDesignResult,
  DesignerDesignSummary,
  DesignerDrcStatus,
  DesignerDispatchContext,
  DesignerDispatchResult,
  DesignerEntityKind,
  DesignerEntityRecord,
  DesignerHistoryActionOkResult,
  DesignerHistoryActionResult,
  DesignerHistorySnapshot,
  DesignerJunction,
  DesignerLabel,
  DesignerLibraryLookup,
  DesignerMirrorPartCommand,
  DesignerMovePartCommand,
  DesignerPin,
  DesignerPinElectricalIntent,
  DesignerSetPinElectricalIntentCommand,
  PcbBoardOutline,
  PcbBoardOutlineRect,
  PcbBoardOutlineRoundRect,
  PcbBoardOutlineCircle,
  PcbBoardOutlinePolygon,
  PcbBoardContour,
  PcbOutlineSegment,
  PcbBoardCutout,
  PcbBoardCutoutShape,
  PcbBoardSettings,
  PcbCopperLayerId,
  PcbDesignRules,
  PcbDisplayMode,
  PcbFabricatorId,
  PcbLayerCount,
  PcbLayerId,
  PcbLayerPreset,
  PcbViewSide,
  PcbViewState,
  AutoLayoutConfig,
  AutoLayoutPlaceConfig,
  AutoLayoutRouteConfig,
  PcbLengthMatchGroup,
  PcbNetClass,
  PcbPlacedPart,
  PcbReferenceText,
  PcbPointMm,
  PcbTrace,
  PcbTraceSegmentMode,
  PcbVia,
  PcbViaProtection,
  PcbViaType,
  PcbViaProvenance,
  PcbZone,
  PcbZoneRegion,
  PcbZonePadConnection,
  PcbZoneIslandRemoval,
  PcbKeepout,
  PcbKeepoutRestrictions,
  PcbDrillSlot,
  PcbFreeHole,
  PcbFreePad,
  PcbFreePadShape,
  PcbFreePadType,
  PcbOverlayLayer,
  PcbOverlayShape,
  PcbOverlayShapeKind,
  PcbOverlayText,
  RatsnestSegment,
  RatsnestEndpoint,
  DesignerPcbProjection,
  DesignerUnmatchedNetPin,
  DesignerUnresolvedFootprint,
  DesignerPcbAddTraceCommand,
  DesignerPcbAddTraceViaCommand,
  DesignerPcbAddViaCommand,
  DesignerPcbCommitRouteCommand,
  PcbCommitLegality,
  DesignerPcbApplyAutolayoutCandidateCommand,
  DesignerPcbCandidatePlacementOperation,
  DesignerPcbCandidateRouteOperation,
  DesignerPcbDeleteTraceCommand,
  DesignerPcbDeleteViaCommand,
  DesignerPcbFlipPlacementCommand,
  DesignerPcbFlipPlacementsCommand,
  DesignerPcbSetReferenceTextsCommand,
  DesignerPcbMovePlacementCommand,
  DesignerPcbMovePlacementsCommand,
  DesignerPcbRotatePlacementCommand,
  DesignerPcbSetActiveLayerCommand,
  DesignerPcbSetBoardSettingsCommand,
  DesignerPcbRebindNetReferencesCommand,
  DesignerPcbSetBoardOutlineCommand,
  DesignerPcbSetViewStateCommand,
  DesignerPcbSetDesignRulesCommand,
  DesignerPcbSetVisibleLayersCommand,
  DesignerPcbUpdateTraceGeometryCommand,
  DesignerPcbMoveCopperCommand,
  DesignerPcbDeletePlacementCommand,
  DesignerPcbAddFreeHoleCommand,
  DesignerPcbUpdateFreeHoleCommand,
  DesignerPcbDeleteFreeHoleCommand,
  DesignerPcbAddFreePadCommand,
  DesignerPcbUpdateFreePadCommand,
  DesignerPcbDeleteFreePadCommand,
  DesignerPcbAddManualViaCommand,
  DesignerPcbAddOverlayTextCommand,
  DesignerPcbUpdateOverlayTextCommand,
  DesignerPcbDeleteOverlayTextCommand,
  DesignerPcbAddOverlayShapeCommand,
  DesignerPcbUpdateOverlayShapeCommand,
  DesignerPcbDeleteOverlayShapeCommand,
  PcbZoneNetRef,
  DesignerPcbAddZoneCommand,
  DesignerPcbUpdateZoneCommand,
  DesignerPcbDeleteZoneCommand,
  DesignerPcbAddKeepoutCommand,
  DesignerPcbUpdateKeepoutCommand,
  DesignerPcbDeleteKeepoutCommand,
  DesignerPcbUpdateTraceCommand,
  DesignerPcbUpdateViaCommand,
  DesignerBatchCommandsCommand,
  DesignerBatchableCommand,
  ErcAnchor,
  ErcReport,
  ErcSeverity,
  ErcViolation,
  DrcAnchor,
  DrcPairKind,
  DrcReport,
  DrcRuleClass,
  DrcRuleCode,
  DrcRuleConstraint,
  DrcRuleScope,
  DrcRunCancelReason,
  DrcRunEvidence,
  DrcStaleReason,
  DrcRunProgress,
  DrcRunSnapshot,
  DrcRunStatus,
  DrcSeverity,
  DrcViolation,
  PcbDrcRule,
  PcbDiffPair,
  PcbRuleReadDiagnostic,
  DesignerPlacePartCommand,
  DesignerPlaceGndPortCommand,
  DesignerPortLead,
  DesignerPlacePwrPortCommand,
  DesignerPlaceNetPortalCommand,
  DesignerMovePrimitiveCommand,
  DesignerRotatePrimitiveCommand,
  DesignerUpdatePrimitiveTextCommand,
  DesignerPlacedPart,
  DesignerPrimitive,
  DesignerPrimitiveKind,
  DesignerGndPort,
  DesignerPwrPort,
  DesignerNetPortal,
  DesignerRotatePartCommand,
  DesignerSchematicPreview,
  DesignerSchematicProjection,
  DesignerSearchLibraryParams,
  DesignerUpdatePartPropertiesCommand,
  DesignerUpdatePartsPropertiesCommand,
  DesignerRefreshPartFootprintCommand,
  DesignerReplacePartCommand,
  DesignerUpsertLabelCommand,
  DesignerWire,
  KicadImportBlockerClass,
  KicadImportComponentOutcome,
  KicadImportCountRow,
  KicadImportLossPredicate,
  KicadImportNetSummary,
  KicadImportPlanSummary,
  KicadImportReport,
  KicadImportSubjectKind,
  KicadImportWarningGroup,
  KicadProjectCommitRequest,
  KicadProjectCommitResult,
  KicadProjectDeferredEntityKind,
  KicadProjectImportComponentRow,
  KicadProjectImportCounts,
  KicadProjectImportNetClass,
  KicadProjectImportWarning,
  KicadProjectInspectReport,
  UpdateDesignerDesignInput,
  GerberArtifactKind,
  GerberArtifact,
  GerberExportOptions,
  GerberExportRequest,
  GerberExportResult,
  ManufacturingDrcEvidence,
  DesignerStoredDrcState,
  BomRow,
  BomLine,
  BomLineRef,
  BomOverride,
  BomOverridePatch,
  BomProjection,
  BomSummary,
  CentroidRow,
} from "./types";
export {
  DEFAULT_BOARD_THICKNESS_MM,
  DESIGNER_BATCH_MAX_COMMANDS,
  DRC_RULE_CLASSES,
  SCHEMATIC_LABEL_ATTACH_TOLERANCE_NM,
} from "./types";
export type { DesignerInvalidatedEvent } from "./events";
export {
  placementMirrorX,
  exportBundleName,
  bomExportFileName,
} from "./pcb-helpers";
export type { BomExportKind } from "./pcb-helpers";

/**
 * Optional dataset-capture attribution for a dispatched command (WP-D4).
 * The command envelope has no actor field and session ids are fixed per
 * surface, so origin is only knowable at the call site.
 */
export interface DesignerDispatchCaptureMeta {
  actor: "user" | "assistant" | "autolayout_apply" | "import";
  jobId?: string;
  appliedCandidateId?: string;
  /** Links the commands of one apply/proposal loop (the batch surrogate). */
  groupId?: string;
}

/** The outcome of a command that was tried and rolled back; nothing was stored. */
export interface DesignerCommandPreview {
  result: DesignerDispatchResult;
  /** The board as the command would leave it; null when it was refused. */
  pcb: DesignerPcbProjection | null;
  schematic: DesignerSchematicProjection | null;
}

/** One step of an editor's undo or redo stack. The command id says who made it. */
export interface DesignerHistoryStep {
  commandId: string;
  command: DesignerCommand;
  revision: number;
}

/** The editor sessions whose undo stacks the UI shows; an edit belongs to one of them. */
export const DESIGNER_EDITOR_SESSIONS = {
  schematic: "designer-ui-session",
  pcb: "designer-pcb-session",
} as const;

export interface PcbCourtyardBox { minX: number; minY: number; maxX: number; maxY: number }

export interface DesignerSDK {
  /**
   * Copies a design with its schematic, board, rules and BOM entries under new ids, to try a variant.
   * Undo history, comments, the cloud link and the last check result stay with the original.
   */
  copyDesign(designId: string, input: { name: string }): Promise<DesignerCopyDesignResult>;
  createDesign(
    input?: CreateDesignerDesignInput,
  ): Promise<DesignerDesignSummary>;
  /** Creates a deterministic design and its receipt atomically; creation is not undoable. */
  createDesignOperation(input: CreateDesignerDesignInput, identity: DesignerOperationIdentity): Promise<DesignerDesignCreationResult>;
  getDesignCreationReceipt(identity: DesignerOperationIdentity): Promise<DesignerDesignCreationReceiptLookup>;
  listDesignCreationReceipts(actorScope: string, operationId: string): Promise<DesignerDesignCreationReceipt[]>;
  listDesigns(): Promise<DesignerDesignSummary[]>;
  /**
   * The design the designer UI currently has focused, or `null` when nothing
   * is open. Pushed by the frontend tab store and held in memory — callers
   * driving the design from outside the UI (MCP) use it as their default
   * target. `null` is a normal answer, not an error.
   */
  getActiveDesignId(): string | null;
  getDesign(designId: string): Promise<DesignerDesignRecord | null>;
  /** Name and revision alone, without building the schematic projection. */
  getDesignHead(designId: string): Promise<Pick<DesignerDesignSummary, "name" | "revision"> | null>;
  updateDesign(
    designId: string,
    input: UpdateDesignerDesignInput,
  ): Promise<DesignerDesignSummary | null>;
  getSchematicProjection(
    designId: string,
  ): Promise<DesignerSchematicProjection | null>;
  getPcbProjection(designId: string): Promise<DesignerPcbProjection | null>;
  searchLibraryComponents(
    params: DesignerSearchLibraryParams,
  ): Promise<LibraryComponent[]>;
  resolveLibraryComponentForPlacement(
    componentId: string,
  ): Promise<LibraryComponentPlacementDetail | null>;
  dispatchCommand(
    designId: string,
    envelope: DesignerCommandEnvelope,
    capture?: DesignerDispatchCaptureMeta,
  ): Promise<DesignerDispatchResult>;
  /** Mutation, canonical outcome and undo history commit together. */
  dispatchOperation(
    designId: string,
    envelope: DesignerCommandEnvelope,
    identity: DesignerOperationIdentity,
    capture?: DesignerDispatchCaptureMeta,
  ): Promise<DesignerDispatchResult>;
  /**
   * Run a command against the current design inside a transaction that is always
   * rolled back: the same handlers, gates and derived board as the real thing.
   */
  previewCommand(
    designId: string,
    command: DesignerCommand,
    sessionId: string,
  ): Promise<DesignerCommandPreview>;
  getOperationReceipt(
    commandId: string,
    identity: DesignerOperationIdentity,
  ): Promise<DesignerOperationReceiptLookup>;
  listOperationReceipts(
    actorScope: string,
    operationId: string,
  ): Promise<DesignerOperationReceipt[]>;
  getHistory(
    designId: string,
    sessionId: string,
  ): Promise<DesignerHistorySnapshot>;
  /** The undo and redo steps of a session, the next one first, without taking any. */
  peekHistory(
    designId: string,
    sessionId: string,
  ): Promise<{ undo: DesignerHistoryStep[]; redo: DesignerHistoryStep[] }>;
  /**
   * `expectedRevision` is optional for in-process callers only. The HTTP
   * history routes require it (OPENPCB-103): a renderer undo without the
   * revision it saw could consume an entry another writer just moved.
   */
  undo(
    designId: string,
    sessionId: string,
    expectedRevision?: number,
  ): Promise<DesignerHistoryActionResult>;
  /** See {@link DesignerSDK.undo} for the `expectedRevision` contract. */
  redo(
    designId: string,
    sessionId: string,
    expectedRevision?: number,
  ): Promise<DesignerHistoryActionResult>;
  /** Run the ERC engine over the current schematic projection. Returns `null` when the design has no schematic projection (e.g. brand new design). */
  runErc(designId: string): Promise<ErcReport | null>;
  /** The same engine over a schematic that is not stored, e.g. a command preview. */
  checkSchematicProjection(projection: DesignerSchematicProjection): ErcReport;
  /**
   * Fetch the schematic projection ONCE and run ERC over that same object,
   * returning both at a single revision. Prefer this over calling
   * `getSchematicProjection` + `runErc` separately (which double-fetches and
   * can interleave a mutation between the two reads). Returns `null` when the
   * design has no schematic projection.
   */
  getProjectionAndErc(designId: string): Promise<{
    projection: DesignerSchematicProjection;
    erc: ErcReport;
  } | null>;
  /** Run the DRC engine over the current PCB projection. Returns `null` when the design has no PCB projection. */
  runDrc(designId: string): Promise<DrcReport | null>;
  /** The same engine over a board that is not stored, e.g. a command preview. */
  checkPcbProjection(projection: DesignerPcbProjection, signal?: AbortSignal): Promise<DrcReport>;
  /**
   * The box around each part's courtyard by placement id, in millimetres about the
   * part's origin, unturned and unmirrored. The courtyard itself is library data
   * that a projection does not carry. Parts nothing is known about are left out.
   */
  getCourtyardBoxes(projection: DesignerPcbProjection): Promise<Record<string, PcbCourtyardBox>>;
  /**
   * Parse a KiCad project ZIP and return an inspect report (no DB writes).
   * The wizard renders this to the user before commit.
   */
  inspectKicadProject(
    archiveFileName: string,
    archiveBytes: Uint8Array,
  ): Promise<KicadProjectInspectReport>;
  /**
   * Commit a KiCad project import. v1 creates the design + board settings +
   * outline + net classes; full schematic/PCB entity ingestion is deferred
   * (see `KicadProjectCommitResult.applied.deferred`).
   */
  commitKicadProject(
    request: KicadProjectCommitRequest,
  ): Promise<KicadProjectCommitResult>;
  /**
   * S6: read the design's cloud link (null when not linked). Exposes the
   * cloud identity + last synced revision so cross-module callers (assistant
   * cloud-chat) can run the sync gate without touching designer internals.
   */
  getCloudLink(designId: string): Promise<DesignerCloudLinkInfo | null>;
  /**
   * S6 sync gate: push the current projection to the cloud when the cloud
   * copy is behind (desktop-authoritative `POST /v1/designs/:id/snapshot`).
   * No-op when revisions already match. Throws when the design is unlinked
   * or the cloud rejects the reseed (revision regression).
   */
  pushCloudSnapshot(
    designId: string,
    ctx: { bearer: string; apiUrl: string },
  ): Promise<{ pushed: boolean; revision: number; cloudDesignId: string }>;
  /**
   * S8: build a cloud BoardSnapshot from the design's PCB projection (pure,
   * no network — the assistant cloud-chat executor pushes the result to
   * cloud-copilot at run start). Null when the design has no PCB projection.
   */
  buildBoardSnapshot(designId: string): Promise<DesignerBoardSnapshotBuild | null>;
  /** BOM projection (grouped lines + summary). Null when the design is unknown. */
  getBomProjection(designId: string): Promise<BomProjection | null>;
  /**
   * Manufacturing export manifest: bundle name, preflight warnings, the state
   * of the last DRC, and one entry per artifact with its byte size — deliberately WITHOUT file text, so
   * cross-module callers can report on an export without pulling megabytes of
   * Gerber through the tool layer. Null when the design has no PCB projection.
   */
  getManufacturingExportSummary(
    designId: string,
    options?: GerberExportOptions,
  ): Promise<DesignerExportSummary | null>;
  /**
   * The same export with its contents, for a caller that stores it. Refuses what
   * the summary refuses. The same revision and options give the same bytes.
   */
  getManufacturingExportFiles(
    designId: string,
    options?: GerberExportOptions,
  ): Promise<DesignerExportFiles | null>;
}

/** Result of DesignerSDK.getManufacturingExportSummary. */
export interface DesignerExportSummary {
  bundleName: string;
  warnings: string[];
  /** The export does not run or require a DRC; this says what is known. */
  drc: DesignerStoredDrcState;
  files: Array<{ kind: string; fileName: string; bytes: number }>;
}

/** Result of DesignerSDK.getManufacturingExportFiles. */
export interface DesignerExportFiles {
  summary: DesignerExportSummary;
  /** The board revision that was exported. */
  revision: number;
  files: Array<{ fileName: string; text: string }>;
  /** All of `files` in one archive, as the editor's Download ZIP gives it. */
  zip: Uint8Array;
}

/** Cloud link summary surfaced through the SDK (subset of designer_cloud_link). */
export interface DesignerCloudLinkInfo {
  cloudDesignId: string;
  cloudWorkspaceId: string;
  lastSyncedRevision: number;
}

/** Result of DesignerSDK.buildBoardSnapshot (S8). */
export interface DesignerBoardSnapshotBuild {
  snapshot: import("./autoroute").BoardSnapshot;
  warnings: string[];
}

// Cloud auto-router wire contracts (BoardSnapshot / RouteResultEnvelope / ProgressFrame).
export * from "./stackup";
export type {
  DesignerNetReferenceSite, DesignerNetDependents, DesignerNetIdentityEvent,
  DesignerNetIdentityOutcome,
  DesignerNetReferenceGroup, DesignerNetIdentitySummary, DesignerNetIdentityStatus,
} from "./net-identity";
export type * from "./autoroute";
// Cloud auto-place wire contracts (PlacementResultEnvelope / PlaceOperation / PlaceProgressFrame).
// Reuses BoardSnapshot / SnapshotPlacement / PlaceOptions / PlaceWeights from ./autoroute.
export type * from "./autoplace";
export type { NetRebindReceipt } from "./net-rebind";
