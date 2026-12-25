import type { PcbBoardSettings, PcbViewState } from "../../../../sdks/designer";
import { DEFAULT_MASK_EXPANSION_MM } from "../../../../shared/rendering/pcb/artwork/mask-artwork";

export const DEFAULT_PCB_WIDTH_MM = 50;
export const DEFAULT_PCB_HEIGHT_MM = 30;

/**
 * Industry-standard trace width presets (mm). 0.15 = JLCPCB/PCBWay safe min;
 * 0.25 = KiCad/Altium default; 0.5 = small power; 1.0 = main power rail.
 */
export const DEFAULT_TRACE_PRESETS_MM: ReadonlyArray<number> = [
  0.15, 0.2, 0.25, 0.5, 1.0,
];

/**
 * View state seed for fresh designs. Mirrors KiCad's defaults:
 * top view, normal display mode, ratsnest on. Copper fill is not display
 * state — a fresh design simply has no board zone rows.
 * `layerPreset = "custom"` until the user picks a preset chip.
 */
export function createDefaultPcbViewState(): PcbViewState {
  return {
    displayMode: "normal",
    viewSide: "top",
    perLayerOpacity: {},
    layerPreset: "custom",
    ratsnestVisible: true,
    drcIgnoredRuleClasses: [],
    drcWaivedViolationIds: [],
  };
}

export function createDefaultPcbBoardSettings(
  timestamp: string,
): PcbBoardSettings {
  return {
    outline: {
      kind: "rect",
      widthMm: DEFAULT_PCB_WIDTH_MM,
      heightMm: DEFAULT_PCB_HEIGHT_MM,
      centerMm: { x: 0, y: 0 },
    },
    activeLayer: "F.Cu",
    visibleLayers: [
      "F.Cu",
      "B.Cu",
      "F.SilkS",
      "Edge.Cuts",
      "Drill",
      "Metadata",
    ],
    designRules: {
      clearance: {
        traceToTraceMm: 0.25,
        traceToPadMm: 0.25,
        padToPadMm: 0.25,
        traceToViaMm: 0.25,
        viaToViaMm: 0.3,
        copperToBoardEdgeMm: 0.5,
        // KiCad 9's DEFAULT_HOLECLEARANCE (include/board_design_settings.h:
        // "copper-to-hole clearance (from IPC level A)"). NEW boards only: a
        // board without the field keeps its edge distance here.
        copperToHoleMm: 0.25,
      },
      minimums: {
        traceWidthMm: 0.2,
        drillSizeMm: 0.4,
        annularRingMm: 0.2,
        viaDiameterMm: 0.8,
        viaDrillMm: 0.4,
        holeToHoleMm: 0.25,
        // The absolute clearance floor (rule-semantics contract §12 item 5).
        // NEW boards only: existing boards, the golden fixtures and the DRC
        // test fixtures keep the field absent (= 0), and the read path never
        // invents it.
        clearanceMm: 0.1,
      },
    },
    netClasses: [
      {
        id: "default",
        name: "Default",
        traceWidthMm: 0.25,
        clearanceMm: 0.25,
        viaDiameterMm: 0.8,
        viaDrillMm: 0.4,
        color: "#d4d4d8",
        defaultViaProtection: "tented",
      },
      {
        id: "power",
        name: "Power",
        traceWidthMm: 0.5,
        clearanceMm: 0.25,
        viaDiameterMm: 0.8,
        viaDrillMm: 0.4,
        color: "#f87171",
        defaultViaProtection: "tented",
      },
      {
        id: "gnd",
        name: "GND",
        traceWidthMm: 0.4,
        clearanceMm: 0.25,
        viaDiameterMm: 0.8,
        viaDrillMm: 0.4,
        color: "#64748b",
        defaultViaProtection: "tented",
      },
    ],
    tracePresets: [...DEFAULT_TRACE_PRESETS_MM],
    fabricator: "jlcpcb_2l",
    layerCount: 2,
    boardThicknessMm: 1.6,
    displayMode: "normal",
    solderMaskExpansionMm: DEFAULT_MASK_EXPANSION_MM,
    solderPasteExpansionMm: -0.05,
    viewState: createDefaultPcbViewState(),
    updatedAt: timestamp,
  };
}
