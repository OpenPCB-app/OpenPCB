import type { AiJsonSchemaObject, AiToolResult } from "agentkit/contracts";
import type { AiTool, AiToolExecutionContext } from "agentkit/core";
import { RenderImageError, renderBoardImage, renderSchematicImage, type BoardImageLayer, type BoardImageOptions,
  type ImageAreaMm, type ImageMarker, type RenderedImage } from "../../../../../shared/rendering/image";
import { imageField, type McpImages } from "../../agentkit/native-mcp-images";
import { boardTool, readBoard, success, type BoardToolDeps } from "./board-edit";
import { byRelevance, checkBoard, isInside, splitFindings, violationNets, violationRefs, violationRow } from "./board-checks";
import { areaBox, BoardInputError, type BoardModel } from "./board-model";
import { AREA_SCHEMA } from "./copper-tool";

export interface RenderToolDeps extends BoardToolDeps { images: McpImages }

interface ViewArgs { area?: unknown; nets?: string[]; refs?: string[]; size_px?: number }
interface BoardArgs extends ViewArgs { side?: "top" | "bottom"; layers?: string[]; hide?: string[]; violations?: boolean }

const MAX_MARKERS = 40;
const HIDEABLE = { ratsnest: "ratsnest", zones: "zones", references: "references", pad_numbers: "padNumbers", net_names: "netNames", grid: "grid" } as const;
const OTHER_LAYERS: BoardImageLayer[] = ["F.SilkS", "B.SilkS", "F.Mask", "B.Mask", "F.CrtYd", "B.CrtYd", "Edge.Cuts", "Drill"];

const VIEW_PROPERTIES = {
  area: { ...AREA_SCHEMA, description: "Show only this rectangle, enlarged. Default: everything." },
  nets: { type: "array", items: { type: "string" }, description: "Highlight these nets and dim the rest; * matches any text." },
  refs: { type: "array", items: { type: "string" }, description: "Highlight these components and dim the rest." },
  size_px: { type: "integer", minimum: 320, maximum: 2576, description: "Longest edge. Default 1568. Larger costs more tokens; zoom with area instead." },
} satisfies Record<string, AiJsonSchemaObject>;

export function boardRenderTool(deps: RenderToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_render", effect: "read",
    description: "Look at the PCB layout: a picture with copper, silkscreen, holes, component names, pad numbers, net names and airwires of what is not routed yet, with a mm scale. " +
      "Use it after placing and after routing to judge the arrangement, and with area to look at a dense spot. A picture shows tangles and bad placement, but it is not a measurement: " +
      "take distances from designer_get_pcb_state and legality from designer_run_drc. violations:true numbers the design rule findings of the layout in the picture.",
    properties: {
      side: { type: "string", enum: ["top", "bottom"], description: "bottom is mirrored, as if you turned the board over." },
      layers: { type: "array", items: { type: "string" }, description: `Copper layers and ${OTHER_LAYERS.join(", ")}. Default: all copper, the silkscreen of this side, edge and holes.` },
      hide: { type: "array", items: { type: "string", enum: Object.keys(HIDEABLE) } },
      violations: { type: "boolean" }, ...VIEW_PROPERTIES,
    },
    async execute(context, args, designer) {
      const board = await readBoard(designer, args);
      const view = args as BoardArgs;
      const area = areaBox(view.area);
      const report = view.violations ? await checkBoard(designer, board.pcb.designId, board.pcb.revision) : null;
      const wantedNets = view.nets && new Set(view.nets.flatMap((name) => board.netsMatching(name)));
      const wantedRefs = view.refs && new Set(view.refs.map((ref) => board.placement(ref).reference.toLowerCase()));
      const { layout, footprints } = splitFindings(report?.violations ?? []);
      const chosen = byRelevance(layout.filter((item) => item.locationMm && !item.waived && (!area || isInside(item, area)) &&
        (!wantedNets && !wantedRefs || [...violationNets(board, item)].some((id) => wantedNets?.has(id)) || [...violationRefs(board, item)].some((ref) => wantedRefs?.has(ref)))));
      const shown = chosen.slice(0, MAX_MARKERS);
      const options: BoardImageOptions = {
        side: view.side ?? "top",
        ...(view.layers ? { layers: view.layers.map((name) => layerOf(board, name)) } : {}),
        ...Object.fromEntries((view.hide ?? []).map((name) => [HIDEABLE[name as keyof typeof HIDEABLE], false])),
        ...common(area, view, wantedNets && [...wantedNets], view.refs?.map((ref) => board.placement(ref).reference)),
        ...(shown.length ? { markers: shown.map((item): ImageMarker => ({ xMm: item.locationMm!.x, yMm: item.locationMm!.y, severity: item.severity })) } : {}),
      };
      return picture(deps, context, () => renderBoardImage(board.pcb, options), {
        design_revision: board.pcb.revision,
        ...(report ? { markers: shown.map((item, index) => ({ number: index + 1, ...violationRow(board, item) })),
          ...(chosen.length > shown.length ? { markers_left_out: chosen.length - shown.length } : {}),
          ...(footprints.length ? { not_marked: `${footprints.length} finding(s) inside library footprints; designer_run_drc lists them.` } : {}) } : {}),
      });
    },
  });
}

export function schematicRenderTool(deps: RenderToolDeps): AiTool {
  return boardTool(deps, {
    name: "schematic_render", effect: "read",
    description: "Look at the schematic: a picture with symbols, pin names and numbers, wires, net labels, power ports, values and unconnected pins, with a mm scale. " +
      "Use it to judge whether the drawing is readable and to find overlaps. Take connections from designer_get_schematic_connectivity, not from the picture.",
    properties: VIEW_PROPERTIES,
    async execute(context, args, designer) {
      const view = args as ViewArgs;
      const schematic = await designer.getSchematicProjection(String(args.designId));
      if (!schematic) throw new BoardInputError(`Design '${String(args.designId)}' not found.`);
      const refs = view.refs?.map((ref) => {
        const part = schematic.parts.find((item) => item.reference.toLowerCase() === ref.trim().toLowerCase());
        if (!part) throw new BoardInputError(`No component ${ref} in this schematic.`);
        return part.reference;
      });
      const nets = view.nets?.map((name) => {
        const net = schematic.nets.find((item) => item.name.toLowerCase() === name.trim().toLowerCase());
        if (!net) throw new BoardInputError(`No net ${name} in this schematic.`);
        return net.id;
      });
      return picture(deps, context, () => renderSchematicImage(schematic, common(areaBox(view.area), view, nets, refs)), { design_revision: schematic.revision });
    },
  });
}

function layerOf(board: BoardModel, name: string): BoardImageLayer {
  return OTHER_LAYERS.find((layer) => layer.toLowerCase() === name.trim().toLowerCase()) ?? board.layer(name);
}

function common(area: ReturnType<typeof areaBox>, view: ViewArgs, nets: string[] | undefined, references: string[] | undefined) {
  const areaMm: ImageAreaMm | null = area && { minXMm: area.minX, minYMm: area.minY, maxXMm: area.maxX, maxYMm: area.maxY };
  return { ...(areaMm ? { areaMm } : {}), ...(view.size_px ? { longestEdgePx: view.size_px } : {}),
    ...(nets || references ? { highlight: { ...(nets ? { nets } : {}), ...(references ? { references } : {}) } } : {}) };
}

function picture(deps: RenderToolDeps, context: AiToolExecutionContext, draw: () => RenderedImage, data: Record<string, unknown>): AiToolResult {
  let image: RenderedImage;
  try {
    image = draw();
  } catch (error) {
    if (error instanceof RenderImageError) throw new BoardInputError(error.message);
    throw error;
  }
  const { frame } = image;
  return success(context, image.caption, { ...data, size_px: [image.widthPx, image.heightPx],
    shows_mm: [frame.minXMm, frame.minYMm, frame.maxXMm, frame.maxYMm].map((value) => Math.round(value * 100) / 100),
    legend: Object.fromEntries(image.legend.map(({ label, color }) => [label, color])),
    ...(image.omitted.length ? { left_out: image.omitted } : {}), ...imageField(deps.images, image.png) });
}
