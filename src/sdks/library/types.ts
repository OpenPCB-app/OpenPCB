import type {
  FootprintRenderModel,
  FootprintRenderSource,
  FootprintRenderSourcePad,
  SymbolRenderModel,
} from "../../shared/rendering/types";

export interface LibraryComponent {
  id: string;
  name: string;
  description: string;
  symbolId: string;
  footprintId: string;
  tags: string[];
  isBuiltin: boolean;
  /** Assembly sourcing, inherited onto a placement's BOM data. Null when unknown. */
  manufacturer?: string | null;
  manufacturerPartNumber?: string | null;
  lcscPartNumber?: string | null;
  supplier?: string | null;
  /** Pack metadata (opclib-pack >= 0.3.0). Null for older packs. */
  subcategory?: string | null;
  datasheetUrl?: string | null;
  keywords?: string[];
  /**
   * Where this component came from: for a "Duplicate to edit" copy, the source
   * part (`origin.componentId !== id`); for a pack component, itself. Null for
   * parts created locally (KiCad import, drawn, generated).
   */
  origin?: LibraryComponentOrigin | null;
  /**
   * Mount style of the component's default footprint, normalised for display.
   * Populated by the component-list DTO only (the detail payload carries the
   * authoritative `footprint.mountType`). `null` when the component has no
   * resolvable footprint or its blob carries no recognised mount value.
   */
  mountType?: LibraryMountType | null;
  /**
   * Pad count of the component's default footprint. Same provenance rules as
   * `mountType`: list DTO only, `null` when unresolvable.
   */
  padCount?: number | null;
}

export interface LibraryComponentOrigin {
  /** Source library id, e.g. `openpcb.core`. */
  libraryId: string;
  componentId: string;
  componentVersion: string | null;
}

/** Display forms of a footprint mount style (list DTO). */
export type LibraryMountType = "SMD" | "THT" | "Mixed";

export interface LibraryPinMapEntry {
  pinNumber: string;
  padNumber: string;
  pinName: string | null;
}

export interface LibrarySymbol {
  id: string;
  name: string;
  data: Record<string, unknown>;
}

export interface LibraryFootprint {
  id: string;
  name: string;
  data: Record<string, unknown>;
}

export interface LibraryPreviewWarning {
  code: string;
  message: string;
}

export interface LibrarySourceProvenance {
  sourceKind: string | null;
  sourceFormat: string | null;
  fileName: string | null;
  importedAt: string | null;
  sourceHash: string | null;
}

export interface LibrarySymbolDetail {
  id: string;
  name: string;
  referencePrefix: string | null;
  pinCount: number;
  warnings: LibraryPreviewWarning[];
  preview: Record<string, unknown> | null;
  provenance: LibrarySourceProvenance | null;
}

export interface LibraryFootprintDetail {
  id: string;
  name: string;
  mountType: string | null;
  padCount: number;
  packageCode: {
    imperial: string | null;
    metric: string | null;
  };
  warnings: LibraryPreviewWarning[];
  preview: Record<string, unknown> | null;
  provenance: LibrarySourceProvenance | null;
  frameClass?: LibraryFootprintFrameClass;
  frameReason?: string;
}

// ── Footprint frame provenance (KF1, docs/pcb-hardening/KF1-kicad-frame-contract.md)

export type FootprintFrameOrigin = "kicad-converted" | "authored";

export interface FootprintFrameProvenance {
  frame: "openpcb-y-up";
  origin: FootprintFrameOrigin;
  /** kicad-converted: ≥1; authored: 0. */
  transformVersion: number;
  /** "openpcb/kicad-footprint-canonical" | "@openpcb/kicad-import" | "openpcb-editor" | "ipc-7351b" | "parametric:<id>" */
  tool: string;
}

export type LibraryFootprintFrameClass =
  /** Canonical; stamp qualified AND verified (signature or geometry). */
  | "kicad-converted"
  /** Drawn / IPC / parametric — natively canonical, no KiCad raw. */
  | "authored"
  /** No geometry. */
  | "placeholder"
  /** KiCad-derived, stored in the KiCad Y-down frame (mirrored). */
  | "legacy-kicad-ydown"
  /** Cannot be proven either way. */
  | "ambiguous";

/**
 * What the copper of a placed footprint is worth. `mirrored`: it still has the
 * KiCad Y-down geometry, so the part would not fit. `unproven`: from KiCad, but
 * nothing left can show which way round it is. `changed`: the right way round, but
 * the library's copy has since got back holes or pad angles this one lacks.
 */
export type PlacedFootprintFrame = "ok" | "mirrored" | "unproven" | "changed";

/** How the class was established. Re-derived from evidence on every classification — never copied. */
export type LibraryFootprintFrameTrust =
  /** Pack row whose signature is valid now (library_releases). */
  | "signed-pack"
  /** preview == KF1 relation(raw) for the stamped transform version. */
  | "geometry-verified"
  /** Authored rows without KiCad raw (no K source exists to mirror). */
  | "markers";

export interface LibraryFootprintFrameEvidence {
  footprintId: string;
  frameClass: LibraryFootprintFrameClass;
  trust: LibraryFootprintFrameTrust | null;
  frame: FootprintFrameProvenance | null;
  /** Current row preview (C or K depending on class). */
  currentPreview: FootprintRenderModel | null;
  /** Pre-rewrite preview from library_footprint_frame_backups (latest run), else null. */
  legacyPreview: FootprintRenderModel | null;
  reason: string;
}

/** One row of `library_component_footprints` enriched with display metadata. */
export interface LibraryComponentFootprintVariant {
  footprintId: string;
  variantLabel: string;
  isDefault: boolean;
  sortOrder: number;
  /** Cached subset of LibraryFootprintDetail useful for picker UIs. */
  name: string;
  mountType: string | null;
  padCount: number;
  packageCode: {
    imperial: string | null;
    metric: string | null;
  };
  /** Explicit symbol-pin → footprint-pad map. Null means fallback to matching numbers. */
  pinMap: LibraryPinMapEntry[] | null;
  /** Read-time generator qualification of this footprint's stored pads (H15 §3.4). */
  qualification?: LibraryFootprintQualification;
}

export type LibraryFootprintQualificationStatus =
  | "qualified"
  | "unqualified-generator"
  | "not-generated";

/**
 * Generator qualification, derived at read time from the pad geometry actually
 * stored or placed — never from a stored verdict or a generator claim.
 */
export interface LibraryFootprintQualification {
  status: LibraryFootprintQualificationStatus;
  /** Non-null iff `status === "unqualified-generator"`. */
  reason: string | null;
  generatorKind: "ipc7351b" | "template" | "legacy-generated" | null;
  /** "SOT-23 · nominal" | "pin-header" | null */
  generatorLabel: string | null;
}

/** Stamped into placement snapshots at build time (additive; absent on snapshots built before O3). */
export interface FootprintGenerationStamp {
  kind: "ipc7351b" | "template" | "legacy-generated";
  label: string | null;
}

export interface LibraryComponentDetail {
  component: LibraryComponent;
  symbol: LibrarySymbolDetail;
  /** The currently-resolved footprint detail (default unless overridden). */
  footprint: LibraryFootprintDetail;
  /**
   * Every footprint this component can accept. Always non-empty (length >= 1)
   * for resolvable components; the entry whose `footprintId` matches
   * `component.footprintId` is the default.
   */
  footprintVariants: LibraryComponentFootprintVariant[];
}

export interface LibrarySymbolPinSnapshot {
  originPinKey: string;
  number: string | null;
  name: string;
  localPositionMm: {
    x: number;
    y: number;
  };
  electricalType: string;
  unit: number;
}

/** One unit of a multi-unit symbol, turned and moved from its library position. */
export interface LibraryUnitPlacement {
  unit: number;
  positionMm: { x: number; y: number };
  /** Mirrored about the vertical axis first, then turned counter-clockwise. */
  mirrored: boolean;
  rotationDeg: 0 | 90 | 180 | 270;
}

/**
 * Where the units of a multi-unit symbol go. `"side-by-side"` (the default)
 * makes one part whose units do not touch. A list puts every unit where it is
 * already drawn; units that are not in it are left out, and the pins that all
 * units share go with the first one.
 */
export type LibraryUnitPositions =
  | "side-by-side"
  | readonly LibraryUnitPlacement[];

export interface LibraryPlacementOptions {
  unitPositions?: LibraryUnitPositions;
  /** Another footprint of the component than its default. */
  footprintId?: string;
}

export interface LibrarySymbolPlacementSnapshot {
  symbolId: string;
  name: string;
  referencePrefix: string | null;
  sourceHash: string | null;
  pins: LibrarySymbolPinSnapshot[];
  preview: SymbolRenderModel;
}

export type LibraryFootprintModelStatus =
  | "missing"
  | "pending_client_conversion"
  | "ready"
  | "failed"
  | "unsupported_format";

export interface LibraryFootprintModelDescriptor {
  status: LibraryFootprintModelStatus | string;
  glbUrl: string | null;
  glbSha256: string | null;
  sourceStepSha256: string | null;
  sourceFilename: string | null;
  modelRef: unknown | null;
  converterVersion: string | null;
}

export interface LibraryFootprintPlacementSnapshot {
  footprintId: string;
  name: string;
  mountType: string | null;
  sourceHash: string | null;
  preview: FootprintRenderModel | null;
  /** Component-specific symbol-pin → footprint-pad map. Missing/null means fallback to matching numbers. */
  pinMap?: LibraryPinMapEntry[] | null;
  model3d?: LibraryFootprintModelDescriptor;
  frame?: FootprintFrameProvenance;
  frameClass?: LibraryFootprintFrameClass;
  frameTrust?: LibraryFootprintFrameTrust;
  /**
   * How the library row was generated, stamped when the snapshot is built from
   * a generated row (absent otherwise, and on snapshots built before the
   * stamp). It only selects claim rules; qualification itself is geometric.
   */
  generation?: FootprintGenerationStamp;
  /** The row's `provenance.derivationHash` (post-processed footprints) at build time. */
  derivationHash?: string | null;
  /** The footprint's own wish to stay out of the pick-and-place file / the BOM. */
  excludeFromPosition?: boolean;
  excludeFromBom?: boolean;
  /** Chosen for this part instead of the component's default, so a new default does not replace it. */
  overridesDefault?: true;
}

export interface LibraryComponentPlacementDetail {
  component: LibraryComponent;
  symbol: LibrarySymbolPlacementSnapshot;
  footprint: LibraryFootprintPlacementSnapshot;
  /**
   * All footprints this component can accept. Used by per-instance footprint
   * pickers in the schematic / PCB property panels.
   */
  footprintVariants: LibraryComponentFootprintVariant[];
  resolvedAt: string;
}

export interface LibrarySearchParams {
  query?: string;
  /** Page size, clamped to [1, 200]; default 25. */
  limit?: number;
  /** Rows to skip in the stable list order; default 0. */
  offset?: number;
  tags?: string[];
}

/**
 * One page of `GET /components`. `total` counts every match of the query +
 * tag filters and equals `LibraryFacets.total` for the same parameters.
 * Order is stable (exact name, name prefix, name contains, other; then name,
 * then id), so `offset` paging never skips or repeats a row.
 */
export interface LibraryComponentPage {
  components: LibraryComponent[];
  total: number;
  offset: number;
  limit: number;
}

export interface LibraryTagStat {
  tag: string;
  count: number;
}

export type LibraryFacetBucket =
  | "source"
  | "family"
  | "package"
  | "mount"
  | "other";

export interface LibraryFacetOption {
  /** Tag value to send back as a filter (lower-case, kebab). */
  key: string;
  /** Display label. Same as `key` for tag-based facets; humanised for source. */
  label: string;
  count: number;
}

export interface LibraryFacets {
  source: LibraryFacetOption[];
  family: LibraryFacetOption[];
  package: LibraryFacetOption[];
  mount: LibraryFacetOption[];
  other: LibraryFacetOption[];
  /** Components matching the full active filter set (query + every facet). */
  total: number;
}

export interface LibraryFacetParams {
  query?: string;
  /** Flat list of currently-active tag filters; bucketed server-side. */
  tags?: string[];
}

export interface LibraryListTagsOptions {
  excludeSystem?: boolean;
}

export interface LibraryUpdateComponentInput {
  name?: string;
  description?: string;
  tags?: string[];
  /** Sourcing data; an empty text or null clears the field. */
  manufacturer?: string | null;
  manufacturerPartNumber?: string | null;
  lcscPartNumber?: string | null;
  supplier?: string | null;
  datasheetUrl?: string | null;
  /**
   * Make an existing footprint the component's default. Must exist; every
   * symbol pin number needs a pad of equal number (the shared placeholder
   * `fp-no-footprint-yet` is exempt). Applied atomically with other fields.
   */
  defaultFootprintId?: string;
}

/** Footprint authoring payload — same shape `POST /imports/drawn` takes for generated/drawn. */
export interface LibraryAuthoredFootprintSource {
  source: FootprintRenderSource;
  metadata: {
    name: string;
    mountType: string;
    packageCode: { imperial: string | null; metric: string | null };
    tags?: readonly string[];
  };
}

export interface LibraryAddComponentFootprintInput {
  mode: "generated" | "drawn";
  source: LibraryAuthoredFootprintSource;
  /** Required for "generated": the backend re-derives geometry from it. */
  generator?: unknown;
  /** Default true. */
  setDefault?: boolean;
  /** Defaults to the footprint name. */
  variantLabel?: string;
}

export type LibrarySymbolSide = "left" | "right" | "top" | "bottom";

export interface LibraryComponentPinInput {
  number: string;
  name: string;
  electricalType: string;
  /** Side of the symbol; chosen by the electrical type when absent. */
  side?: LibrarySymbolSide;
  /** Pins of one group stand together, with a gap to the next one. */
  group?: string;
}

export type LibraryFootprintInput =
  /** Id or exact name of a footprint in the library, which is then shared. */
  | { kind: "existing"; footprint: string }
  | { kind: "ipc7351b"; family: string; size: string; density: "most" | "nominal" | "least" }
  | {
      kind: "pads";
      name: string;
      /** Seen from the top, y up. A drill makes a plated through hole. */
      pads: Array<{
        number: string;
        shape: "rect" | "roundrect" | "oval" | "circle";
        centerMm: { x: number; y: number };
        widthMm: number;
        heightMm: number;
        rotationDeg?: number;
        drillDiameterMm?: number;
        /** A plated slot instead of a round hole; turns with the pad. */
        drillSlotMm?: { widthMm: number; heightMm: number };
      }>;
      /** Non-plated holes, e.g. for locating pegs. Different sizes in x and y make a slot. */
      holes?: Array<{ centerMm: { x: number; y: number }; widthMm: number; heightMm: number; rotationDeg?: number }>;
      /** Body of the part, centred on the origin; gives the outlines and the courtyard. */
      bodyMm?: { width: number; height: number };
      /** Lines to print instead of the outline of the part; an empty list prints none. */
      silkscreen?: Array<Array<{ x: number; y: number }>>;
    };

export interface LibraryCreateComponentInput {
  /** Id for the new component, so that a caller can recognise its own retry. */
  id: string;
  name: string;
  description: string;
  /** Letters its reference designators start with, e.g. "U". */
  referencePrefix: string;
  manufacturer?: string;
  manufacturerPartNumber?: string;
  datasheetUrl?: string;
  tags?: string[];
  pins: LibraryComponentPinInput[];
  footprint: LibraryFootprintInput;
}

export interface LibraryCreatedComponent {
  componentId: string;
  symbol: SymbolRenderModel;
  footprint: LibraryCheckedFootprint;
}

export interface LibraryEditComponentInput
  extends Omit<LibraryUpdateComponentInput, "defaultFootprintId"> {
  /** Joins the footprints of the component; the default stays unless `defaultFootprint` names it. */
  addFootprint?: LibraryFootprintInput;
  /** Name or id of a footprint of the component, the added one included. */
  defaultFootprint?: string;
}

export interface LibraryEditedComponent {
  component: LibraryComponent;
  addedFootprint: LibraryCheckedFootprint | null;
}

export interface LibraryFootprintSearch {
  /** Words and numbers of the name; without it, every footprint matches. */
  query?: string;
  padCount?: number;
  limit: number;
}

export interface LibraryFootprintMatch {
  id: string;
  name: string;
  preview: FootprintRenderModel | null;
  /** Why no other component may use it; null when it may. */
  unusable: string | null;
}

export interface LibraryCheckedFootprint {
  name: string;
  preview: FootprintRenderModel;
}

/** Lightweight footprint reference used for staleness checks. */
export interface LibraryFootprintRef {
  footprintId: string;
  sourceHash: string | null;
  frameClass?: LibraryFootprintFrameClass;
  /** `provenance.derivationHash` of the footprint row, when post-processed. */
  derivationHash: string | null;
}
