import type { AiToolRegistry } from "agentkit/core";
import { areasTool } from "./areas-tool";
import { arrangeTool } from "./arrange-tool";
import { boardSetupTool } from "./board-setup-tool";
import { calculateTool } from "./calculate-tool";
import { componentEditTool } from "./component-edit-tool";
import { componentTool } from "./component-tool";
import { componentViewTool, footprintSearchTool } from "./component-view-tool";
import { connectTool } from "./connect-tool";
import { copperTool } from "./copper-tool";
import { copyDesignTool } from "./copy-design-tool";
import { editPartsTool } from "./edit-parts-tool";
import { saveExportTool } from "./export-tool";
import { featuresTool } from "./features-tool";
import { footprintTool } from "./footprint-tool";
import { groupTool } from "./group-tool";
import { pairTool } from "./pair-tool";
import { pinIntentTool } from "./pin-intent-tool";
import { placeTool } from "./place-tool";
import { renameNetTool } from "./rename-net-tool";
import { renameTool } from "./rename-tool";
import { boardRenderTool, schematicRenderTool, type RenderToolDeps } from "./render-tool";
import { replacePartTool } from "./replace-part-tool";
import { reviewTool } from "./review-tool";
import { routeTool } from "./route-tool";
import { rulesTool } from "./rules-tool";
import { stitchTool } from "./stitch-tool";
import { tuneTool } from "./tune-tool";
import { undoTool } from "./undo-tool";

const TOOLS = [
  boardSetupTool, rulesTool, placeTool, groupTool, routeTool, pairTool, tuneTool, copperTool, stitchTool, areasTool, featuresTool,
  boardRenderTool, schematicRenderTool, reviewTool, calculateTool,
  connectTool, editPartsTool, arrangeTool, renameNetTool, undoTool, pinIntentTool, footprintTool, replacePartTool, renameTool, copyDesignTool, saveExportTool,
  componentTool, componentEditTool, componentViewTool, footprintSearchTool,
];

/**
 * Tools for changing and checking a whole design. MCP clients only, for the same reason as the extended
 * reads: the in-app assistant's prompt and checks are tuned against its own set.
 */
export function registerBoardTools(registry: AiToolRegistry, deps: RenderToolDeps): void {
  for (const tool of TOOLS) registry.register(tool(deps));
}
