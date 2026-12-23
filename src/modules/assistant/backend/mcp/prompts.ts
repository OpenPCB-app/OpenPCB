import {
  CORE_TOOL_INSTRUCTIONS,
  WRITE_TOOL_INSTRUCTIONS,
} from "../prompt-service";

/**
 * Guided workflows, surfaced as slash commands in MCP clients.
 *
 * The bodies reuse the same instruction blocks the in-app assistant runs on
 * (`prompt-service.ts`), so an external agent inherits the grounding rules that
 * were tuned here: search by generic family first, prefer `compile_circuit`,
 * batch wires into one call, and never claim a change without a tool result
 * confirming it. Duplicating those rules in prose would let the two surfaces
 * drift apart silently.
 */

function userText(text: string) {
  return {
    messages: [
      { role: "user" as const, content: { type: "text" as const, text } },
    ],
  };
}

const MCP_PROMPT_DEFINITIONS = [
  { name: "openpcb-build-circuit", title: "Build a circuit in OpenPCB", description: "Resolve a BOM from the installed library, create/choose a design, place the parts and wire them — in one pass.", arguments: [{ name: "spec", description: "What to build, e.g. '5V blinking red LED indicator at ~1Hz'.", required: true }] },
  { name: "openpcb-review-schematic", title: "Review the current schematic", description: "Read the connectivity, run ERC, and report concrete problems with the design." },
  { name: "openpcb-drc-triage", title: "Triage DRC violations", description: "Run DRC on the open board and group the violations by root cause, most severe first." },
  { name: "openpcb-bom-check", title: "Check the BOM", description: "Read the BOM and flag rows that would block ordering or assembly." },
];

/** Building needs write tools, so a read-only client is not offered it; AgentKit refuses to get an unlisted prompt. */
export function listMcpPrompts(writesEnabled: boolean) {
  return MCP_PROMPT_DEFINITIONS.filter((prompt) => writesEnabled || prompt.name !== "openpcb-build-circuit");
}

const promptBuilders: Record<string, (args: Record<string, string>) => ReturnType<typeof userText>> = {
  "openpcb-build-circuit": ({ spec }: Record<string, string>) =>
      userText(
        [
          `Build this circuit in OpenPCB: ${spec}`,
          "",
          "Follow these rules:",
          CORE_TOOL_INSTRUCTIONS,
          WRITE_TOOL_INSTRUCTIONS,
          "",
          "If no design is open, create one. Finish the build — placed AND wired — before summarising.",
        ].join("\n"),
      ),
  "openpcb-review-schematic": () =>
      userText(
        [
          "Review the schematic currently open in OpenPCB.",
          "",
          "1. Call designer_get_design_summary, then designer_get_schematic_connectivity.",
          "2. Call designer_run_erc.",
          "3. Report: unconnected or floating pins, missing decoupling, missing pull-ups on open-drain/reset lines, power rails that are not driven, and any part whose value looks wrong for its role.",
          "",
          "Ground every claim in a tool result — cite the reference designators and net names you saw. Do not propose edits unless asked; this is a review.",
          "",
          CORE_TOOL_INSTRUCTIONS,
        ].join("\n"),
      ),
  "openpcb-drc-triage": () =>
      userText(
        [
          "Triage the DRC state of the board currently open in OpenPCB.",
          "",
          "1. Call designer_get_pcb_state for the board setup and net classes.",
          "2. Call designer_run_drc.",
          "3. Group violations by root cause rather than listing them one by one — e.g. 'clearance too tight for the default net class', 'unrouted power net', 'annular ring below fab minimum'. Order by severity.",
          "4. For each group, say what would fix it and whether the fix is a rule change or a layout change.",
          "",
          "OpenPCB is the authoritative DRC engine — never compute clearances yourself, and re-run designer_run_drc after any change.",
        ].join("\n"),
      ),
  "openpcb-bom-check": () =>
      userText(
        [
          "Check the bill of materials of the design currently open in OpenPCB.",
          "",
          "1. Call designer_get_bom.",
          "2. Flag: rows with no MPN, parts marked DNP that still look required, duplicate reference designators, values that do not match the component's package or rating, and any row the projection warned about.",
          "3. Finish with the count of orderable vs. blocked lines.",
          "",
          "Report only what the BOM data supports — do not invent part numbers or suppliers.",
        ].join("\n"),
      ),
};

export function getMcpPrompt(name: string, args: Record<string, string>) {
  const build = promptBuilders[name];
  if (!build) throw new Error(`Unknown OpenPCB prompt: ${name}`);
  return build(args);
}
