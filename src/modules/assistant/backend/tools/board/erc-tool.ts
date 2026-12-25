import type { AiTool } from "agentkit/core";
import type { ErcReport, ErcViolation } from "../../../../../sdks/designer";
import { countByRule, SEVERITY_ORDER } from "./board-checks";
import { boardTool, readSchematic, success, type BoardToolDeps } from "./board-edit";
import { LIST_PROPERTIES, page, pageOf } from "./board-read";
import { BoardInputError } from "./board-model";
import type { SchematicModel } from "./schematic-model";

/** The components a finding is about: named by it, or owning a pin that it names. */
function refsOf(circuit: SchematicModel, violation: ErcViolation): Set<string> {
  return new Set(violation.anchors.flatMap((anchor) => circuit.ownerOf(anchor) ?? []).map((ref) => ref.toLowerCase()));
}

function ercSummary({ summary, violations }: ErcReport): string {
  return `ERC: ${violations.length} violation(s) (${summary.errors} error(s), ${summary.warnings} warning(s), ${summary.infos} info).`;
}

export function ercTool(deps: Pick<BoardToolDeps, "context">): AiTool {
  return boardTool(deps, {
    name: "designer_run_erc", effect: "read",
    description: "Run the electrical rule check (ERC) on the schematic: open pins, missing power, outputs that drive each other, nets that fall apart, duplicate references, loose labels and ports. " +
      "Each finding names the rule, what is affected and where it is on the sheet in millimetres, and says how to fix it. Errors first. clean is true only when nothing at all was found. Read-only. " +
      "designer_set_pin_intent marks a pin left open on purpose, and the pin that brings power in from outside.",
    properties: {
      rules: { type: "array", items: { type: "string" }, description: "Only these rule codes, e.g. UNCONNECTED_PIN." },
      severity: { type: "string", enum: [...SEVERITY_ORDER], description: "Only this severity." },
      refs: { type: "array", items: { type: "string" }, description: "Only these components, e.g. U1." },
      ...LIST_PROPERTIES,
    },
    async execute(context, args, designer) {
      const designId = typeof args.designId === "string" ? args.designId : "";
      if (!designId) throw new BoardInputError("No design selected. Call designer_list_designs and pass designId.");
      const circuit = await readSchematic(designer, designId);
      const report = await designer.runErc(designId);
      if (!report) throw new BoardInputError(`Design '${designId}' not found.`);
      const rules = args.rules ? new Set(args.rules as string[]) : null;
      const refs = args.refs ? (args.refs as string[]).map((ref) => circuit.part(ref).reference.toLowerCase()) : null;
      const listed = report.violations
        .filter((item) => (!rules || rules.has(item.code)) && (!args.severity || item.severity === args.severity))
        .filter((item) => !refs || refs.some((ref) => refsOf(circuit, item).has(ref)))
        .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
      return success(context, ercSummary(report), {
        design_id: report.designId, design_revision: report.revision, clean: report.violations.length === 0, counts: report.summary, by_rule: countByRule(report.violations),
        violations: page(listed, pageOf(args), (item) => ({ rule: item.code, severity: item.severity, message: item.message,
          at: item.anchors.map((anchor) => ({ what: circuit.describe(anchor), ...circuit.position(anchor) })) })),
      });
    },
  });
}
