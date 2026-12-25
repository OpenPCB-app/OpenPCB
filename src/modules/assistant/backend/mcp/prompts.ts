import { CORE_TOOL_INSTRUCTIONS } from "../prompt-service";

/**
 * Guided workflows, surfaced as slash commands in MCP clients.
 *
 * The grounding rules are the ones the in-app assistant runs on
 * (`prompt-service.ts`). How to build is said here: MCP clients have tools that
 * the in-app assistant does not, such as `schematic_connect`. The skills for
 * Claude Code (`electron/resources/claude-plugin`) say the same at more length.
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
  { name: "openpcb-lay-out-board", title: "Lay out the board in OpenPCB", description: "Set up the board, place the parts, route them and work through the checks until the board is clean.", arguments: [{ name: "requirements", description: "What is fixed, e.g. '40 x 30 mm, USB-C on the left edge, two M3 holes, JLCPCB, 2 layers'.", required: false }] },
  { name: "openpcb-review-schematic", title: "Review the current schematic", description: "Read the connectivity, run ERC, and report concrete problems with the design." },
  { name: "openpcb-drc-triage", title: "Triage DRC violations", description: "Run DRC on the open board and group the violations by root cause, most severe first." },
  { name: "openpcb-bom-check", title: "Check the BOM", description: "Read the BOM and flag rows that would block ordering or assembly." },
];

const WRITE_PROMPTS = new Set(["openpcb-build-circuit", "openpcb-lay-out-board"]);

/** These need write tools, so a read-only client is not offered them; AgentKit refuses to get an unlisted prompt. */
export function listMcpPrompts(writesEnabled: boolean) {
  return MCP_PROMPT_DEFINITIONS.filter((prompt) => writesEnabled || !WRITE_PROMPTS.has(prompt.name));
}

const promptBuilders: Record<string, (args: Record<string, string>) => ReturnType<typeof userText>> = {
  "openpcb-build-circuit": ({ spec }: Record<string, string>) =>
      userText(
        [
          `Build this circuit in OpenPCB: ${spec}`,
          "",
          "1. Choose the design with designer_list_designs, or make one with designer_create_design, and pin it with designer_use_design.",
          "2. library_resolve_bom once for the whole circuit. Compare each selected part with what you asked for. Add a missing one with library_create_component only from its datasheet.",
          "3. designer_propose_schematic_edits for the parts only, at most 20 per call, with their values and without positions, power symbols or labels.",
          "4. schematic_connect with all nets of the circuit in one call: {nets:[{net, pins:[\"U1.8\", …]}]}. Take the pins from designer_get_schematic_connectivity.",
          "5. Compare the pins of every net in the result with what you intended. Then designer_run_erc, and designer_set_pin_intent for pins that are open on purpose or bring in a supply. Look at the sheet with schematic_render.",
          "6. Finish the build, placed and connected, before you sum up. Report only what the results confirmed.",
          "",
          "Follow these rules:",
          CORE_TOOL_INSTRUCTIONS,
        ].join("\n"),
      ),
  "openpcb-lay-out-board": ({ requirements }: Record<string, string>) =>
      userText(
        [
          `Lay out the board of the design currently open in OpenPCB.${requirements ? ` Requirements: ${requirements}` : ""}`,
          "",
          "1. Read designer_get_pcb_state and designer_run_erc. Ask, in one message, for what is missing and makes a board useless when it is wrong: size, positions of connectors and holes, supply currents, dangerous voltages, manufacturer.",
          "2. pcb_set_board for outline and layers; pcb_set_rules for the manufacturer's limits and for net classes, with a width for the current of each supply.",
          "3. pcb_place: first what the case fixes, then the main ICs, then what belongs right beside one pin (decoupling capacitors, crystals, regulator parts), then the rest. Look at it with pcb_render; long or crossing airwires mean the placement is not ready. pcb_move_group shifts or turns a whole block.",
          "4. Ground and supply zones with pcb_edit_areas.",
          "5. pcb_route for the critical nets, a few at a time; then once for all the rest. For each connection that failed, change what blocked it (move a part, allow a layer, may_remove) before you call it again.",
          "6. Review, also when every call succeeded: designer_run_drc, pcb_review_layout, pcb_render of top and bottom. Fix the causes and review again.",
          "7. Report what the last results confirmed, each accepted warning with its reason, and what nobody has checked, such as currents, heat and impedance.",
          "",
          "Never loosen a rule, waive a finding or alter a footprint to make a check pass. Take positions and clearances from the tools, never from a picture.",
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
