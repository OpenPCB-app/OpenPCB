import type {
  DrcRuleCode,
  PcbCopperLayerId,
  PcbPointMm,
  PcbTrace,
  PcbVia,
  RatsnestEndpoint,
} from "../../../sdks/designer";

/** Which connections a run has to make. */
export type AutorouteConnectionSelection =
  | { kind: "all" }
  | {
      kind: "nets";
      netIds: string[];
      /** Like `kind: "all"`, for these nets: `ripUp` renews none of them. */
      openOnly?: boolean;
    }
  | {
      kind: "pads";
      pairs: Array<{ from: RatsnestEndpoint; to: RatsnestEndpoint }>;
    };

export interface AutorouteAvoidArea {
  shape:
    | { kind: "rect"; minMm: PcbPointMm; maxMm: PcbPointMm }
    | { kind: "polygon"; pointsMm: PcbPointMm[] };
  /** Absent = every copper layer. A via crosses every layer, so any one counts. */
  layers?: PcbCopperLayerId[];
}

export interface AutorouteRequest {
  connections: AutorouteConnectionSelection;
  excludeNetIds?: string[];
  /**
   * Absent = every copper layer of the board, except that an inner layer which
   * another net's zone fills is crossed only where nothing else is left. Every
   * layer named here is free to use.
   */
  layers?: PcbCopperLayerId[];
  /**
   * Overrides apply to every net of the run. A value below a minimum of the
   * board, the fabricator or a rule is refused; one below what the net class
   * (or its current) asks for is used and reported in `warnings`.
   */
  widthMm?: number;
  viaDiameterMm?: number;
  viaDrillMm?: number;
  /** Points to pass in order, on any layer. Needs exactly one connection. */
  waypointsMm?: PcbPointMm[];
  avoidAreas?: AutorouteAvoidArea[];
  /**
   * Existing copper that may be removed. Only the tracks and vias that stand in
   * the way of a connection go, and what they joined is routed again. A net
   * listed here AND named in `connections` is routed again from nothing, unless
   * that says `openOnly`;
   * `kind: "all"` names none: it means every open connection. Vias that only
   * tie zones together stay unless they are in the way.
   */
  ripUp?: "all" | { netIds: string[] };
  /** Search stops here (default 120 s); the proof of the result runs after it. */
  timeLimitMs?: number;
  /** Extra cost per length on a layer that another net's zone covers. */
  planeCostFactor?: number;
  /** What one via costs, as a length of track. */
  viaCostMm?: number;
  allowViaInPad?: boolean;
}

export type AutorouteRefusalCode =
  | "width-below-rule"
  | "via-diameter-below-rule"
  | "via-drill-below-rule"
  | "via-annular-ring-below-rule"
  | "unknown-net"
  | "unknown-pad"
  | "pads-on-different-nets"
  | "unknown-layer"
  | "waypoints-need-one-connection"
  | "waypoint-outside-board"
  /** No allowed layer lets a track of this net through that point. */
  | "waypoint-blocked"
  | "invalid-area"
  | "invalid-value"
  | "board-outline-invalid";

/** Why a request was not started at all. */
export interface AutorouteRefusal {
  code: AutorouteRefusalCode;
  message: string;
  netId?: string;
  requiredMm?: number;
  requestedMm?: number;
  /** Index into `waypointsMm`. */
  waypointIndex?: number;
}

export type AutorouteWarningCode =
  | "width-below-class"
  | "width-below-current"
  | "via-diameter-below-class"
  | "via-drill-below-class";

/** An override that the DRC accepts with a warning of its own. */
export interface AutorouteWarning {
  code: AutorouteWarningCode;
  message: string;
  netClassId: string;
  netIds: string[];
  requestedMm: number;
  nominalMm: number;
}

export type AutorouteUnroutedReason =
  /** The pad itself cannot be left (or reached) with this width and clearance. */
  | "pad-enclosed"
  /** Fixed copper, holes, keepouts or the board edge close every path. */
  | "no-path"
  /** A path exists, but only across the other new routes. */
  | "congested"
  /** The pad has no copper on an allowed layer, and no via can reach it. */
  | "layer-not-allowed"
  /** The DRC gate refused the copper; see `violationCodes`. */
  | "refused-by-drc"
  /**
   * The copper would have cut pins off their zone, or narrowed the zone below
   * the board's minimum; `blockers` names the zone and the place.
   */
  | "plane-cut"
  /** The copper was legal, but the connectivity check did not confirm it. */
  | "not-connected"
  | "time-limit"
  | "cancelled";

export type AutorouteBlockerKind =
  | "trace"
  | "via"
  | "pad"
  | "hole"
  | "keepout"
  | "avoid-area"
  | "board-edge"
  | "zone"
  /** Copper of this same run; `id` is the net that holds the space. */
  | "new-route";

export interface AutorouteBlocker {
  kind: AutorouteBlockerKind;
  /** Board id; `${placementId}|${padNumber}` for a footprint pad. */
  id: string;
  netId: string | null;
  /** Null = every copper layer. */
  layer: PcbCopperLayerId | null;
  positionMm: PcbPointMm;
}

export interface AutorouteConnectionRecord {
  netId: string;
  from: RatsnestEndpoint;
  to: RatsnestEndpoint;
  status: "routed" | "unrouted" | "already-connected";
  directMm: number;
  /** Inner planes of other nets that the new tracks cut into. */
  crossedPlanes?: AutoroutePlaneCrossing[];
  /** Zero unless routed. */
  lengthMm: number;
  viaCount: number;
  layers: PcbCopperLayerId[];
  traceIds: string[];
  viaIds: string[];
  reason?: AutorouteUnroutedReason;
  blockers?: AutorouteBlocker[];
  /** The reached point nearest to the other end of the leg that failed. */
  reachedMm?: PcbPointMm & { layer: PcbCopperLayerId };
  /** Index into `waypointsMm`: the failed leg starts or ends at this one. */
  waypointIndex?: number;
  /** With `pad-enclosed`: what the way out of the pad has room for. */
  exit?: AutorouteExit;
  violationCodes?: DrcRuleCode[];
}

export interface AutoroutePlaneCrossing {
  /** Net and layer of the zone. */
  netId: string;
  layer: PcbCopperLayerId;
  /** Track inside the zone. */
  lengthMm: number;
}

export interface AutorouteExit {
  widthMm: number;
  /** What the rules ask for at the narrowest place. */
  clearanceMm: number;
  /**
   * Widest track that would get out with that clearance; 0 = none at all. Not
   * less than `widthMm` means that only the router's grid is in the way.
   */
  widestMm: number;
}

/**
 * A track narrower than the rest of its route, because the pads beside the one
 * it leaves have no room for the full width.
 */
export interface AutorouteNeck {
  netId: string;
  traceId: string;
  /** Written like a blocker's `id`. */
  padId: string;
  layer: PcbCopperLayerId;
  /** Centre of the pad. */
  positionMm: PcbPointMm;
  widthMm: number;
  lengthMm: number;
  /** Width of the route behind the neck. */
  fullWidthMm: number;
  /** What the net's current asks for, when the neck is narrower than that. */
  currentWidthMm?: number;
}

export interface AutorouteStatistics {
  gridStepMm: number;
  gridNodes: number;
  searches: number;
  /** Grid nodes and blocks of the guiding map the searches took up. */
  expansions: number;
  /** Routes of this run that were taken up again to make room. */
  ripUps: number;
  iterations: number;
  elapsedMs: number;
  stoppedBy: "done" | "stagnation" | "time-limit" | "cancelled";
}

export interface AutorouteResult {
  status: "complete" | "partial" | "none" | "cancelled";
  refusals: AutorouteRefusal[];
  warnings: AutorouteWarning[];
  traces: PcbTrace[];
  vias: PcbVia[];
  removedTraceIds: string[];
  removedViaIds: string[];
  /** Nets that lost existing copper, whether or not it was replaced. */
  rippedNetIds: string[];
  necks: AutorouteNeck[];
  connections: AutorouteConnectionRecord[];
  statistics: AutorouteStatistics;
}

export interface AutorouteProgress {
  phase: "prepare" | "route" | "rip-up" | "clean-up" | "prove";
  iteration: number;
  /** Connections that hold a legal route at this moment. */
  routed: number;
  total: number;
}

export interface AutorouteHooks {
  onProgress?: (progress: AutorouteProgress) => void;
  shouldCancel?: () => boolean;
  /** Milliseconds; only differences are used. */
  now?: () => number;
}
