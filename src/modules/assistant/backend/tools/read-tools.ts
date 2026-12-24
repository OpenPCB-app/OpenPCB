import type { AiTool, AiToolRegistry } from "agentkit/core";
import type {
  AiJsonSchemaObject,
  AiToolResult,
} from "agentkit/contracts";
import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import {
  MODULE_SDK_TOKENS,
  type DesignerSDK,
} from "../../../../sdks";
import { boardStateTool, drcTool } from "./board/board-read";
import { bomSummary } from "./board/bom-summary";
import { ercTool } from "./board/erc-tool";
import { drcStateText, exportRefusalMessage } from "./board/export-tool";

/**
 * Read tools that exist for MCP clients only.
 *
 * The in-app assistant deliberately does NOT get these: its system prompt and
 * Definition-of-Done harness are tuned against the current 15-tool set
 * (`prompt-service.ts`, `verification/run-dod.ts`), and widening the advertised
 * surface changes that loop's behaviour in ways that need measuring separately.
 * An external agent has no such tuning to disturb — it needs breadth (PCB
 * state, DRC, BOM, exports) to be useful at all.
 *
 * Everything here is `effect: "read"`, so none of it is gated on the
 * `mcpAllowWrites` setting.
 */

const NO_DESIGNER: Omit<AiToolResult<null>, "limits"> = {
  ok: false,
  data: null,
  sources: [],
  warnings: ["Designer module is not available."],
  truncated: false,
};

function designerOf(ctx: CoreBackendModuleContext): DesignerSDK | undefined {
  return ctx.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER) ?? undefined;
}

function missingDesign(designId: string | undefined): string {
  return designId
    ? `Design '${designId}' not found.`
    : "No design selected. Open one in OpenPCB, or call designer_list_designs and pass designId.";
}

/** Shared shape: every tool below takes an optional designId. */
const DESIGN_INPUT_SCHEMA: AiJsonSchemaObject = {
  type: "object",
  properties: {
    designId: {
      type: "string",
      description:
        "Target design. Omit to use the design currently focused in the OpenPCB UI.",
    },
  },
};

interface DesignInput {
  designId?: string;
}

function makeListDesignsTool(ctx: CoreBackendModuleContext): AiTool {
  return {
    definition: {
      name: "designer_list_designs",
      version: "1",
      effect: "read",
      capability: "designer.read",
      description:
        "List every design in this OpenPCB installation (id, name, revision, last updated). Use this to discover a designId when the user names a project that is not currently open.",
      inputSchema: { type: "object", properties: {} },
    },
    async execute(execCtx): Promise<AiToolResult<unknown>> {
      const designer = designerOf(ctx);
      if (!designer) return { ...NO_DESIGNER, limits: execCtx.limits };
      const designs = await designer.listDesigns();
      const activeDesignId = designer.getActiveDesignId();
      const rows = designs.map((d) => ({
        id: d.id,
        name: d.name,
        revision: d.revision,
        updatedAt: d.updatedAt,
        active: d.id === activeDesignId,
      }));
      return {
        ok: true,
        data: { designs: rows, activeDesignId },
        modelData: { designs: rows, activeDesignId },
        summary:
          rows.length === 0
            ? "No designs yet."
            : `${rows.length} design(s); active: ${activeDesignId ?? "none"}.`,
        sources: [],
        warnings: [],
        truncated: false,
        limits: execCtx.limits,
      };
    },
  };
}

function makeGetBomTool(ctx: CoreBackendModuleContext): AiTool {
  return {
    definition: {
      name: "designer_get_bom",
      version: "1",
      effect: "read",
      capability: "designer.read.bom",
      description:
        "Bill of materials: one line per kind of part with its references, quantity, value, footprint, manufacturer, MPN and LCSC number, then the totals. " +
        "The warnings name the parts that still lack a value or a part number; set those with designer_edit_parts.",
      inputSchema: DESIGN_INPUT_SCHEMA,
    },
    async execute(execCtx, input): Promise<AiToolResult<unknown>> {
      const { designId } = (input ?? {}) as DesignInput;
      const designer = designerOf(ctx);
      if (!designer) return { ...NO_DESIGNER, limits: execCtx.limits };
      const bom = designId ? await designer.getBomProjection(designId) : null;
      if (!bom) {
        return {
          ok: false,
          data: null,
          sources: [],
          warnings: [missingDesign(designId)],
          truncated: false,
          limits: execCtx.limits,
        };
      }
      const { data, warnings } = bomSummary(bom);
      return {
        ok: true,
        data: bom,
        modelData: data,
        summary: `BOM: ${bom.rows.length} line(s), ${bom.summary.partCount} part(s).`,
        sources: [],
        warnings,
        truncated: false,
        limits: execCtx.limits,
      };
    },
  };
}

function makeExportManufacturingTool(ctx: CoreBackendModuleContext): AiTool {
  return {
    definition: {
      name: "designer_export_manufacturing",
      version: "1",
      effect: "read",
      capability: "designer.read.export",
      description:
        "Check what the manufacturing export of this board would contain: Gerbers, Excellon drills and, unless you leave them out, the BOM and the pick-and-place file. Returns the bundle name, the name and size of every file, warnings, and drc: whether the last DRC passed, failed, is stale (the board changed since) or was not run. A board that cannot be made as drawn is refused with the reason. Saves nothing. To get the files, call designer_save_manufacturing_files if it is offered; or the user opens this design in OpenPCB, clicks Export… in the toolbar of the PCB editor and then Download ZIP.",
      inputSchema: {
        type: "object",
        properties: {
          ...DESIGN_INPUT_SCHEMA.properties,
          includeBom: { type: "boolean" },
          includePickAndPlace: { type: "boolean" },
        },
      },
    },
    async execute(execCtx, input): Promise<AiToolResult<unknown>> {
      const args = (input ?? {}) as DesignInput & {
        includeBom?: boolean;
        includePickAndPlace?: boolean;
      };
      const designer = designerOf(ctx);
      if (!designer) return { ...NO_DESIGNER, limits: execCtx.limits };
      let summary: Awaited<
        ReturnType<DesignerSDK["getManufacturingExportSummary"]>
      > | null = null;
      try {
        summary = args.designId
          ? await designer.getManufacturingExportSummary(args.designId, {
              includeBom: args.includeBom,
              includePickAndPlace: args.includePickAndPlace,
            })
          : null;
      } catch (error) {
        // The export REFUSES a board it cannot manufacture faithfully (422:
        // non-through vias, more than four copper layers). That is an answer
        // about the design, not a tool failure.
        const refusal = exportRefusalMessage(error);
        if (refusal === null) throw error;
        return {
          ok: false,
          data: null,
          sources: [],
          warnings: [refusal],
          truncated: false,
          limits: execCtx.limits,
        };
      }
      if (!summary) {
        return {
          ok: false,
          data: null,
          sources: [],
          warnings: [missingDesign(args.designId)],
          truncated: false,
          limits: execCtx.limits,
        };
      }
      const drc = drcStateText(summary.drc);
      return {
        ok: true,
        data: summary,
        modelData: summary,
        summary: `Export '${summary.bundleName}': ${summary.files.length} file(s), ${summary.warnings.length} warning(s). ${drc}`,
        sources: [],
        warnings:
          summary.drc.state === "passed"
            ? summary.warnings
            : [drc, ...summary.warnings],
        truncated: false,
        limits: execCtx.limits,
      };
    },
  };
}

export function registerExtendedReadTools(
  registry: AiToolRegistry,
  ctx: CoreBackendModuleContext,
): void {
  registry.register(makeListDesignsTool(ctx));
  registry.register(boardStateTool({ context: ctx }));
  registry.register(ercTool({ context: ctx }));
  registry.register(drcTool({ context: ctx }));
  registry.register(makeGetBomTool(ctx));
  registry.register(makeExportManufacturingTool(ctx));
}
