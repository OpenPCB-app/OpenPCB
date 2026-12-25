import type {
  DrcPairKind,
  DrcRuleCode,
  PcbCopperLayerId,
  PcbPointMm,
} from "../../../sdks/designer";
import type { LegalityContext } from "../../drc/drc-context";
import {
  copperWeightOn,
  FAB_PRESETS,
  fabPresetOn,
} from "../../drc/fab-presets";
import {
  isInternalCopperLayer,
  requiredTraceWidthMm,
} from "../../drc/ipc2221-spacing";
import { SHORT_EPS_MM } from "../../pcb-geometry/tolerance";
import { splitSegmentAtRings } from "../../pcb-geometry/region-rings";
import { NM } from "./shape";
import { resolveSeverity } from "../../drc/severity";
import type {
  AutorouteRefusal,
  AutorouteRequest,
  AutorouteWarning,
} from "./types";

/** Copper a rounding error apart is still a short; one nm over the limit. */
const SHORT_FLOOR_MM = SHORT_EPS_MM + 1e-6;

/** Nets that share a profile have the same sizes and the same clearances. */
export interface RouteProfile {
  index: number;
  /** Any net of the profile; the resolver answers alike for all of them. */
  netId: string;
  netClassId: string;
  /** Upper bound for spatial indexing. Use widthOn for actual copper. */
  widthMm: number;
  widthsMm: ReadonlyMap<PcbCopperLayerId, number>;
  minimumsMm: ReadonlyMap<PcbCopperLayerId, number>;
  /** What no track may be thinner than, a neck at a pad included. */
  leastWidthMm: number;
  /** What the net's current asks for on each layer, if a current is given. */
  currentWidthsMm: ReadonlyMap<PcbCopperLayerId, number>;
  viaDiameterMm: number;
  viaDrillMm: number;
  edgeMm: number;
}

export function widthOn(profile: RouteProfile, layer: PcbCopperLayerId): number {
  return profile.widthsMm.get(layer) ?? profile.widthMm;
}

const isOuter = (layer: PcbCopperLayerId): boolean =>
  !isInternalCopperLayer(layer);

/**
 * Every number of the run, taken from the resolver the DRC itself uses. A
 * clearance here is never smaller than what the gate will ask for.
 */
export class RuleBook {
  readonly profiles: RouteProfile[] = [];
  readonly refusals: AutorouteRefusal[] = [];
  readonly warnings: AutorouteWarning[] = [];
  private readonly byKey = new Map<string, RouteProfile>();
  private readonly byNet = new Map<string, RouteProfile>();
  private readonly fabClearanceMm: number;

  constructor(
    readonly ctx: LegalityContext,
    private readonly request: AutorouteRequest,
    private readonly layers: readonly PcbCopperLayerId[],
  ) {
    // A via reaches every layer, whichever ones the tracks may use.
    this.fabClearanceMm = Math.max(
      ...[...ctx.validCopperLayers].map(
        (layer) => fabPresetOn(layer, ctx.board)?.minClearanceMm ?? 0,
      ),
    );
  }

  /** `padsMm` = where the net is on the board, for rules scoped to an area. */
  profileFor(netId: string, padsMm: readonly PcbPointMm[]): RouteProfile {
    const known = this.byNet.get(netId);
    if (known) return known;
    const sizes = this.sizesFor(netId, padsMm);
    const netRules = this.ctx.board.drcRules?.filter((rule) =>
      rule.scopes.some((s) => s.kind === "net" && s.netIds.includes(netId)),
    );
    const key = JSON.stringify([sizes, [...sizes.widthsMm], [...sizes.minimumsMm], netRules?.map((r) => r.id) ?? []]);
    let profile = this.byKey.get(key);
    if (!profile) {
      profile = { index: this.profiles.length, netId, ...sizes };
      this.profiles.push(profile);
      this.byKey.set(key, profile);
    }
    this.byNet.set(netId, profile);
    return profile;
  }

  private sizesFor(
    netId: string,
    padsMm: readonly PcbPointMm[],
  ): Omit<RouteProfile, "index" | "netId"> {
    const { ctx, request } = this;
    const netClassId = ctx.netClassIdOf(netId);
    const cls = ctx.netClasses.find((c) => c.id === netClassId);
    const preset =
      ctx.fabricator === "custom" ? null : FAB_PRESETS[ctx.fabricator];
    const scalar = (
      kind:
        | "trackWidth"
        | "viaDiameter"
        | "viaDrill"
        | "annularRing"
        | "edgeClearance",
      layers: readonly PcbCopperLayerId[],
    ): number => {
      let mm = 0;
      for (const center of padsMm) {
        const geometry = { kind: "disc" as const, center, radiusMm: 0.001 };
        mm = Math.max(
          mm,
          ctx.resolver.scalar(kind, { netId, layers, geometry }).mm,
        );
      }
      return mm;
    };

    const floors = this.layers.map((layer) => Math.max(
      fabPresetOn(layer, ctx.board)?.minTraceWidthMm ?? 0,
      scalar("trackWidth", [layer]),
    ));
    const currentWidthsMm = new Map<PcbCopperLayerId, number>();
    const electrical = ctx.designRules.electrical;
    const currentA = cls?.currentA ?? 0;
    const riseC = electrical?.tempRiseC ?? 10;
    for (const layer of this.layers) {
      const { oz } = copperWeightOn(layer, ctx.board);
      // A malformed value is the DRC's to report; it judges no track by it.
      if (![currentA, riseC, oz].every((v) => v > 0 && v < 1e6)) continue;
      const inner = isInternalCopperLayer(layer);
      const mm = requiredTraceWidthMm(currentA, riseC, oz, inner);
      currentWidthsMm.set(layer, roundUpUm(mm));
    }
    const all = [...ctx.validCopperLayers];
    const leastDrillMm = Math.max(
      preset?.minDrillMm ?? 0,
      ctx.designRules.minimums.drillSizeMm,
      scalar("viaDrill", all),
      preset ? roundUpUm(ctx.boardThicknessMm / preset.maxAspectRatio) : 0,
    );
    const ringMm = Math.max(
      scalar("annularRing", all),
      preset?.minAnnularRingMm ?? 0,
    );
    const leastDiameterMm = Math.max(
      preset?.minPadMm ?? 0,
      scalar("viaDiameter", all),
    );
    type Nominal = Array<["class" | "current", number, DrcRuleCode]>;
    // A board can raise these findings to errors; then they are minimums.
    const strict = (rule: DrcRuleCode): boolean =>
      resolveSeverity(rule, undefined, ctx.board.drcSeverityOverrides) ===
      "error";
    const floorOf = (leastMm: number, nominal: Nominal): number =>
      Math.max(
        leastMm,
        ...nominal.map(([, mm, rule]) => (strict(rule) ? mm : 0)),
      );
    const size = (
      requestedMm: number | undefined,
      leastMm: number,
      code: "width" | "via-diameter" | "via-drill",
      nominal: Nominal,
    ): number => {
      const floorMm = floorOf(leastMm, nominal);
      if (requestedMm === undefined) {
        return Math.max(floorMm, ...nominal.map(([, mm]) => mm));
      }
      this.refuseBelow(`${code}-below-rule`, netId, requestedMm, floorMm);
      for (const [source, mm] of nominal) {
        if (requestedMm >= mm - 1e-9 || requestedMm < floorMm - 1e-9) continue;
        this.warn(
          `${code}-below-${source}` as AutorouteWarning["code"],
          netClassId,
          netId,
          requestedMm,
          mm,
        );
      }
      return requestedMm;
    };
    const currentWidthMm = Math.max(0, ...currentWidthsMm.values());
    const widths: Nominal = [
      ["class", cls?.traceWidthMm ?? 0, "NETCLASS_TRACE_WIDTH"],
      ["current", currentWidthMm, "TRACE_CURRENT_WIDTH"],
    ];
    // An override is for every allowed layer and must satisfy every hard
    // floor. With no override, choose both full width and neck floor locally.
    const widthMm = size(request.widthMm, Math.max(...floors), "width", widths);
    const widthsMm = new Map<PcbCopperLayerId, number>();
    const minimumsMm = new Map<PcbCopperLayerId, number>();
    this.layers.forEach((layer, i) => {
      const current = currentWidthsMm.get(layer) ?? 0;
      const minimum = floorOf(floors[i]!, [widths[0]!, ["current", current, "TRACE_CURRENT_WIDTH"]]);
      minimumsMm.set(layer, minimum);
      widthsMm.set(layer, request.widthMm ?? Math.max(minimum, cls?.traceWidthMm ?? 0, current));
    });
    const viaDrillMm = size(request.viaDrillMm, leastDrillMm, "via-drill", [
      ["class", cls?.viaDrillMm ?? 0, "NETCLASS_VIA_DRILL"],
    ]);
    const diameterMm = size(
      request.viaDiameterMm,
      leastDiameterMm,
      "via-diameter",
      [["class", cls?.viaDiameterMm ?? 0, "NETCLASS_VIA_DIAMETER"]],
    );
    this.refuseBelow(
      "via-annular-ring-below-rule",
      netId,
      request.viaDiameterMm,
      viaDrillMm + 2 * ringMm,
    );
    return {
      netClassId,
      widthMm,
      widthsMm,
      minimumsMm,
      leastWidthMm: Math.min(...minimumsMm.values()),
      currentWidthsMm,
      viaDrillMm,
      viaDiameterMm:
        request.viaDiameterMm ?? Math.max(diameterMm, viaDrillMm + 2 * ringMm),
      edgeMm: scalar("edgeClearance", all),
    };
  }

  private warn(
    code: AutorouteWarning["code"],
    netClassId: string,
    netId: string,
    requestedMm: number,
    nominalMm: number,
  ): void {
    const known = this.warnings.find(
      (w) => w.code === code && w.netClassId === netClassId,
    );
    if (known) {
      known.netIds.push(netId);
      return;
    }
    const cls = this.ctx.netClasses.find((c) => c.id === netClassId);
    this.warnings.push({
      code,
      netClassId,
      netIds: [netId],
      requestedMm,
      nominalMm,
      message: `${requestedMm} mm requested, net class "${cls?.name ?? netClassId}" asks for ${nominalMm.toFixed(3)} mm`,
    });
  }

  private refuseBelow(
    code: AutorouteRefusal["code"],
    netId: string,
    requestedMm: number | undefined,
    requiredMm: number,
  ): void {
    if (requestedMm === undefined || requestedMm >= requiredMm - 1e-9) return;
    this.refusals.push({
      code,
      netId,
      requestedMm,
      requiredMm,
      message: `${this.ctx.netNames[netId] ?? netId}: ${requestedMm} mm requested, the rules ask for at least ${requiredMm.toFixed(3)} mm`,
    });
  }

  /** Copper clearance in nm; `atMm` adds what area rules ask for there. */
  clearance(
    kind: DrcPairKind,
    layer: PcbCopperLayerId,
    netId: string,
    otherNetId: string | null,
    atMm: PcbPointMm | null,
  ): number {
    const { resolver } = this.ctx;
    const exposed = isOuter(layer);
    let mm = Math.max(
      this.fabClearanceMm,
      SHORT_FLOOR_MM,
      resolver.clearanceOutsideAreas(
        kind,
        layer,
        netId,
        otherNetId,
        exposed,
        exposed,
      ).mm,
    );
    if (atMm && resolver.hasAreaRules) {
      const side = { pointMm: atMm, exposed };
      mm = Math.max(
        mm,
        resolver.clearance(
          kind,
          layer,
          { netId, ...side },
          { netId: otherNetId, ...side },
        ).mm,
      );
    }
    return mm * NM;
  }

  /** Hole-edge to hole-edge distance in nm between a new via and a hole. */
  holeToHole(
    netId: string,
    other: { netId: string | null; isVia: boolean; atMm: PcbPointMm | null },
  ): number {
    const { ctx } = this;
    const layers = [...ctx.validCopperLayers];
    const center = other.atMm ?? { x: 0, y: 0 };
    const geometry = { kind: "disc" as const, center, radiusMm: 0.001 };
    const preset =
      ctx.fabricator === "custom" ? null : FAB_PRESETS[ctx.fabricator];
    return (
      NM *
      Math.max(
        ctx.resolver.scalarPair(
          "holeToHole",
          { netId, layers, geometry },
          { netId: other.netId, layers, geometry },
        ).mm,
        (other.isVia ? preset?.holeToHoleViaMm : preset?.holeToHolePthMm) ?? 0,
      )
    );
  }

  /** Splits a segment where an area rule starts or ends. */
  splitAtAreas(
    a: PcbPointMm,
    b: PcbPointMm,
  ): Array<{ a: PcbPointMm; b: PcbPointMm }> {
    const { resolver } = this.ctx;
    if (!resolver.hasAreaRules) return [{ a, b }];
    return splitSegmentAtRings(a, b, resolver.areaRings);
  }
}

function roundUpUm(mm: number): number {
  return Math.ceil(mm * 1000 - 1e-6) / 1000;
}

/**
 * What the DRC says about copper that is thinner than its class because the
 * request asked for it. Not a failure of the connection.
 */
export function acceptedCodes(request: AutorouteRequest): Set<DrcRuleCode> {
  return new Set<DrcRuleCode>([
    ...(request.widthMm !== undefined
      ? (["NETCLASS_TRACE_WIDTH", "TRACE_CURRENT_WIDTH"] as const)
      : []),
    ...(request.viaDiameterMm !== undefined
      ? (["NETCLASS_VIA_DIAMETER"] as const)
      : []),
    ...(request.viaDrillMm !== undefined
      ? (["NETCLASS_VIA_DRILL"] as const)
      : []),
  ]);
}
