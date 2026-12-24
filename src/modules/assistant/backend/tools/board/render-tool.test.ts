import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mcpTestClient } from "../../agentkit/mcp-test-client";

let client: Awaited<ReturnType<typeof mcpTestClient>>;

beforeEach(async () => {
  client = await mcpTestClient();
  const designId = String((await client.call("designer_create_design", { name: "Board", action_id: "create_Board_1" })).data.designId);
  await client.call("designer_use_design", { designId });
  await client.call("designer_place_components", { action_id: "place_caps_1", components: [{ componentId: client.domain.componentId, quantity: 2 }] });
  await client.call("designer_propose_schematic_edits", { action_id: "wire_caps_1", title: "Wire", summary: "Wire",
    wires: ["C1", "C2"].flatMap((ref) => [{ source: `${ref}.1`, target: { net: "VIN" } }, { source: `${ref}.2`, target: { net: "GND" } }]) });
  await client.call("pcb_place", { moves: [{ ref: "C1", x_mm: 0, y_mm: 0 }, { ref: "C2", x_mm: 0.5, y_mm: 0 }] });
});
afterEach(() => client.close());

type Block = { type: string; data?: string; mimeType?: string; _meta?: unknown };
const imageOf = ({ content }: { content: unknown[] }) => (content as Block[]).find((block) => block.type === "image");
const sizeOf = (block: Block) => { const png = Buffer.from(block.data!, "base64"); return [png.readUInt32BE(16), png.readUInt32BE(20)]; };

describe("pictures for agents", () => {
  test("the board arrives as a PNG block beside facts about what it shows", async () => {
    const result = await client.call("pcb_render", { violations: true });
    const image = imageOf(result)!;
    expect(image).toMatchObject({ type: "image", mimeType: "image/png", _meta: { "codex/imageDetail": "original" } });
    expect(Buffer.from(image.data!, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect(sizeOf(image)).toEqual(result.data.size_px);
    expect(Math.max(...result.data.size_px)).toBe(1568);
    expect(result.data.image_block).toBeUndefined();
    // The two capacitors lie on top of each other; every finding has its number in the picture.
    expect(result.data.markers.length).toBeGreaterThan(0);
    expect(result.data.markers[0]).toMatchObject({ number: 1, severity: "error", at_mm: [expect.any(Number), expect.any(Number)] });
  });

  test("area, size and highlight are taken over, and a schematic can be shown too", async () => {
    const zoomed = await client.call("pcb_render", { area: { x1_mm: -5, y1_mm: -5, x2_mm: 5, y2_mm: 5 }, size_px: 640, nets: ["GN*"], layers: ["top", "Edge.Cuts"], hide: ["grid"] });
    expect(Math.max(...sizeOf(imageOf(zoomed)!))).toBe(640);
    expect(zoomed.data.shows_mm[0]).toBeGreaterThan(-8);
    const schematic = await client.call("schematic_render", { refs: ["c2"], nets: ["VIN"] });
    expect(sizeOf(imageOf(schematic)!)).toEqual(schematic.data.size_px);
  });

  test("a request that cannot be drawn says why and sends no picture", async () => {
    for (const [tool, args, reason] of [["pcb_render", { layers: ["In7.Cu"] }, "F.Cu, B.Cu"], ["pcb_render", { nets: ["VOUT"] }, "GND"],
      ["schematic_render", { refs: ["R9"] }, "R9"], ["pcb_render", { area: { x1_mm: 0, y1_mm: 0, x2_mm: 0, y2_mm: 5 } }, ""]] as const) {
      const result = await client.call(tool, args);
      expect(result.isError).toBe(true);
      expect(imageOf(result)).toBeUndefined();
      expect(String(result.data.errorMessage)).toContain(reason);
    }
  });
});
