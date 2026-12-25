/** A PNG of a library component for an agent that checks it: symbol left, footprint right. */
import type {
  DesignerPcbProjection,
  DesignerPlacedPart,
  DesignerSchematicProjection,
  PcbBoardSettings,
} from "../../../sdks/designer";
import { DEFAULT_COURTYARD_FALLBACK_MM } from "../../drc/checks/courtyard";
import { boundsFromPadsAndGraphics } from "../footprint-bounds";
import { encodePng } from "../raster";
import type { FootprintRenderModel, SymbolRenderModel } from "../types";
import { drawBoardImage } from "./board-image";
import type { DrawnImage, RenderedImage } from "./image-frame";
import { drawSchematicImage } from "./schematic-image";

const PANEL_PX = 720;
const SEAM_PX = 8;
const SEAM_COLOR = 0x80;
/** Board shown around the part. */
const MARGIN_MM = 0.5;

export interface ComponentPicture {
  name: string;
  referencePrefix?: string;
  /** Absent for a footprint by itself. */
  symbol?: SymbolRenderModel;
  footprint?: FootprintRenderModel;
}

export function renderComponentImage(component: ComponentPicture): Pick<RenderedImage, "png" | "caption"> {
  const { symbol, footprint } = component;
  const panels = [
    ...(symbol ? [{ ...symbolPanel(component, symbol), says: "the symbol" }] : []),
    ...(footprint ? [{ ...footprintPanel(component, footprint), says: "the footprint seen from the top, in mm, with its solder mask openings and courtyard" }] : []),
  ];
  const crowded = panels.some((panel) => panel.omitted.length > 0) ? " Some names and numbers did not fit and are left out." : "";
  const caption = `The picture shows ${panels.map((panel) => panel.says).join(" and, right of it, ")}.${crowded}`;
  return { png: sideBySide(panels), caption };
}

const reference = ({ referencePrefix }: ComponentPicture) => `${referencePrefix ?? "REF"}?`;

function symbolPanel(component: ComponentPicture, preview: SymbolRenderModel): DrawnImage {
  // Only what the picture reads; the pins are left out, or each would be marked as not connected.
  const part = { id: "part", componentId: "", reference: reference(component), value: component.name, rotationDeg: 0, mirrored: false, positionNm: { x: 0, y: 0 },
    symbol: { preview }, pins: [], propertiesJson: {} } as unknown as DesignerPlacedPart;
  const sheet: DesignerSchematicProjection = { designId: "", revision: 0, parts: [part], wires: [], labels: [], primitives: [], junctions: [], nets: [] };
  return drawSchematicImage(sheet, { longestEdgePx: PANEL_PX });
}

function footprintPanel(component: ComponentPicture, preview: FootprintRenderModel): DrawnImage {
  const { minX, minY, maxX, maxY } = boundsFromPadsAndGraphics(preview);
  const board = {
    outline: { kind: "rect", centerMm: { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }, widthMm: maxX - minX + 2 * MARGIN_MM, heightMm: maxY - minY + 2 * MARGIN_MM },
    layerCount: 2, designRules: { dfm: { courtyardFallbackMm: DEFAULT_COURTYARD_FALLBACK_MM } },
  } as unknown as PcbBoardSettings;
  const projection: DesignerPcbProjection = {
    designId: "", revision: 0, board, traces: [], vias: [], freeHoles: [], freePads: [], overlayTexts: [], overlayShapes: [], zones: [], keepouts: [], ratsnest: [], netNames: {}, unresolvedFootprints: [], warnings: [],
    placements: [{ id: "part", partId: "part", componentId: "", reference: reference(component), positionMm: { x: 0, y: 0 }, rotationDeg: 0, mirrored: false, layer: "F.Cu",
      footprint: { footprintId: "", name: preview.name, mountType: null, sourceHash: null, preview } }],
  };
  // The silkscreen has the reference already.
  return drawBoardImage(projection, { layers: ["F.Cu", "F.SilkS", "F.Mask", "F.CrtYd", "Drill"], references: false, longestEdgePx: PANEL_PX });
}

function sideBySide(panels: readonly DrawnImage[]): Uint8Array {
  const width = panels.reduce((sum, panel) => sum + panel.widthPx + SEAM_PX, -SEAM_PX);
  const height = Math.max(...panels.map((panel) => panel.heightPx));
  const pixels = new Uint8Array(width * height * 3).fill(SEAM_COLOR);
  let left = 0;
  for (const panel of panels) {
    const row = panel.widthPx * 3;
    for (let y = 0; y < panel.heightPx; y += 1) pixels.set(panel.pixels.subarray(y * row, (y + 1) * row), (y * width + left) * 3);
    left += panel.widthPx + SEAM_PX;
  }
  return encodePng(width, height, pixels);
}
