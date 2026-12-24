import { DESIGNER_EDITOR_SESSIONS, type DesignerCommand, type DesignerPcbProjection } from "../../../../../sdks/designer";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

export type BoardFixture = Awaited<ReturnType<typeof capacitorBoard>>;

/**
 * A new 50 x 30 mm board with its centre at 0, 0 and four capacitors in a row, C1 to C4 at
 * x = -15, -5, 5, 15 mm: pads 1 on VIN, pads 2 on GND, or on the nets that `netOf` gives for "C1.1" and so on.
 */
export async function capacitorBoard(netOf: (pad: string) => string = (pad) => pad.endsWith(".1") ? "VIN" : "GND") {
  const client = await mcpTestClient();
  const designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  await client.call("designer_place_components", { action_id: `place_caps_${designId}`, components: [{ componentId: client.domain.componentId, quantity: 4 }] });
  const schematic = (await client.domain.designer.getSchematicProjection(designId))!;
  await client.call("designer_propose_schematic_edits", { action_id: `wire_caps_${designId}`, title: "Wire", summary: "Wire",
    wires: schematic.parts.flatMap(({ reference }) => [`${reference}.1`, `${reference}.2`]).map((source) => ({ source, target: { net: netOf(source) } })) });
  const placed = await client.call("pcb_place", { moves: [-15, -5, 5, 15].map((x, index) => ({ ref: `C${index + 1}`, x_mm: x, y_mm: 0, rotation_deg: 0 })) });
  if (placed.data.status !== "applied") throw new Error(`The test board was not placed: ${JSON.stringify(placed.data)}`);
  return { client, designId,
    /** What the user does in OpenPCB with a pending proposal. */
    async approve(proposalId: string) {
      await client.proposals.approve({ proposalId, actor: "user", decidedBy: "desktop" });
      return client.proposals.apply({ proposalId, operationId: `native:${proposalId}` });
    },
    /** What the user changes in the editor, for settings these tools do not touch. */
    async dispatch(command: DesignerCommand) {
      const { revision } = (await client.domain.designer.getPcbProjection(designId))!;
      const result = await client.domain.designer.dispatchCommand(designId, { commandId: crypto.randomUUID(), sessionId: DESIGNER_EDITOR_SESSIONS.pcb, aggregateId: designId, baseRevision: revision, issuedAt: Date.now(), command });
      if (!result.ok) throw new Error(`The command was refused: ${JSON.stringify(result)}`);
    },
    board: async (): Promise<DesignerPcbProjection> => (await client.domain.designer.getPcbProjection(designId))! };
}
