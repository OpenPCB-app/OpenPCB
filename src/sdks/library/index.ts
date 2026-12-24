import type {
  LibraryAddComponentFootprintInput,
  LibraryCreateComponentInput,
  LibraryCreatedComponent,
  LibraryEditComponentInput,
  LibraryEditedComponent,
  LibraryFootprintRef,
  LibraryFootprintPlacementSnapshot,
  LibraryFootprintQualification,
  LibraryComponent,
  LibraryComponentDetail,
  LibraryComponentPlacementDetail,
  LibraryFootprint,
  LibraryFootprintMatch,
  LibraryFootprintSearch,
  LibraryListTagsOptions,
  LibrarySearchParams,
  LibrarySymbol,
  LibraryTagStat,
  LibraryPlacementOptions,
  LibraryUnitPlacement,
  LibraryUnitPositions,
  LibraryUpdateComponentInput,
  PlacedFootprintFrame,
} from "./types";

export type {
  FootprintGenerationStamp,
  LibraryCheckedFootprint,
  LibraryAddComponentFootprintInput,
  LibraryAuthoredFootprintSource,
  LibraryFootprintRef,
  LibraryComponent,
  LibraryComponentDetail,
  LibraryComponentOrigin,
  LibraryComponentPage,
  LibraryComponentPinInput,
  LibraryComponentPlacementDetail,
  LibraryCreateComponentInput,
  LibraryCreatedComponent,
  LibraryEditComponentInput,
  LibraryEditedComponent,
  LibraryFacets,
  LibraryFacetBucket,
  LibraryFacetOption,
  LibraryFacetParams,
  LibraryFootprint,
  LibraryFootprintMatch,
  LibraryFootprintSearch,
  LibraryFootprintDetail,
  LibraryFootprintInput,
  LibraryFootprintModelDescriptor,
  LibraryFootprintModelStatus,
  LibraryFootprintPlacementSnapshot,
  LibraryFootprintQualification,
  LibraryFootprintQualificationStatus,
  LibraryComponentFootprintVariant,
  LibraryListTagsOptions,
  LibraryMountType,
  LibraryPinMapEntry,
  LibraryPreviewWarning,
  LibrarySearchParams,
  LibrarySourceProvenance,
  LibrarySymbol,
  LibrarySymbolDetail,
  LibrarySymbolPinSnapshot,
  LibrarySymbolPlacementSnapshot,
  LibrarySymbolSide,
  LibraryTagStat,
  LibraryPlacementOptions,
  LibraryUnitPlacement,
  LibraryUnitPositions,
  LibraryUpdateComponentInput,
  PlacedFootprintFrame,
} from "./types";

export interface LibrarySDK {
  resolveComponent(componentId: string): Promise<LibraryComponent | null>;
  getSymbol(symbolId: string): Promise<LibrarySymbol | null>;
  getFootprint(footprintId: string): Promise<LibraryFootprint | null>;
  getComponentDetail(
    componentId: string,
  ): Promise<LibraryComponentDetail | null>;
  searchComponents(params: LibrarySearchParams): Promise<LibraryComponent[]>;
  /** Null when there is no such component, or it does not have the footprint asked for. */
  resolveComponentForPlacement(
    componentId: string,
    options?: LibraryPlacementOptions,
  ): Promise<LibraryComponentPlacementDetail | null>;
  listTags(options?: LibraryListTagsOptions): Promise<LibraryTagStat[]>;
  updateComponent(
    componentId: string,
    patch: LibraryUpdateComponentInput,
  ): Promise<LibraryComponent | null>;
  /**
   * Create a component of the user's own from the facts in a datasheet; the
   * symbol is a rectangle with the pins around it. Throws an `AppError` that
   * says what is wrong with the pins or the footprint.
   */
  createComponent(
    input: LibraryCreateComponentInput,
    options?: { dryRun?: boolean },
  ): Promise<LibraryCreatedComponent>;
  /**
   * Change several things of a user component at once. Throws an `AppError`
   * that says what is wrong; null when the component is missing.
   */
  editComponent(
    componentId: string,
    input: LibraryEditComponentInput,
    options?: { dryRun?: boolean },
  ): Promise<LibraryEditedComponent | null>;
  /** Footprints of the library, the nearest name first. */
  searchFootprints(
    params: LibraryFootprintSearch,
  ): Promise<{ footprints: LibraryFootprintMatch[]; total: number }>;
  /**
   * Create a generated/drawn footprint for an existing user component and link
   * it (default: as the component default). Null when the component is missing.
   */
  addComponentFootprint(
    componentId: string,
    input: LibraryAddComponentFootprintInput,
  ): Promise<{ footprintId: string } | null>;
  /** Batch default-footprint refs; unknown component ids are absent. */
  getDefaultFootprintRefs(
    componentIds: readonly string[],
  ): Promise<Record<string, LibraryFootprintRef>>;
  /** The same for footprints by their own id; unknown ids are absent. */
  getFootprintRefs(
    footprintIds: readonly string[],
  ): Promise<Record<string, LibraryFootprintRef>>;
  /** Generator qualification of stored footprint rows; unknown ids are absent. */
  getFootprintQualifications(
    footprintIds: readonly string[],
  ): Promise<Record<string, LibraryFootprintQualification>>;
  /**
   * Generator qualification of placed footprints, classified from each
   * snapshot's own pads (the geometry the Gerber writes), keyed by `key`.
   */
  classifyPlacedFootprints(
    items: readonly {
      key: string;
      snapshot: LibraryFootprintPlacementSnapshot;
    }[],
  ): Promise<Record<string, LibraryFootprintQualification>>;
  /**
   * Coordinate frame of placed footprints, judged from the placed geometry and
   * the KiCad source the library still holds. Null: nothing suggests a KiCad
   * origin, or the pads read the same in both frames.
   */
  classifyPlacedFootprintFrames(
    items: readonly {
      key: string;
      snapshot: LibraryFootprintPlacementSnapshot;
    }[],
  ): Promise<Record<string, PlacedFootprintFrame>>;
}
