import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mcpTestClient } from "../agentkit/mcp-test-client";

let client: Awaited<ReturnType<typeof mcpTestClient>>;
let designId: string;

beforeEach(async () => {
  client = await mcpTestClient();
  designId = String((await client.call("designer_create_design", { name: "Nets", action_id: "create_Nets_1" })).data.designId);
  await client.call("designer_use_design", { designId });
});
afterEach(() => client.close());

const place = (quantity: number) => client.call("designer_place_components", { action_id: `place_caps_${quantity}`, components: [{ componentId: client.domain.componentId, quantity }] });
const wire = (wires: unknown[], action: string) => client.call("designer_propose_schematic_edits", { action_id: `wire_${action}_1`, title: "Wire", summary: "Wire", wires });
const nets = async () => {
  const { parts, nets: derived } = (await client.domain.designer.getSchematicProjection(designId))!;
  const names = new Map(parts.flatMap((part) => part.pins.map((pin) => [pin.id, `${part.reference}.${pin.number}`] as const)));
  return Object.fromEntries(derived.filter((net) => !net.autoNamed).map((net) => [net.name, net.pinIds.map((id) => names.get(id)!).sort()]));
};

describe("connecting pins to nets by name", () => {
  // The default placement grid puts parts so close that straight leads of neighbouring rows overlap.
  test("many pins in one call end up on the nets they were given, and only there", async () => {
    await place(9);
    const refs = Array.from({ length: 9 }, (_, index) => `C${index + 1}`);
    const result = await wire(refs.flatMap((ref) => [{ source: `${ref}.1`, target: { net: "VIN" } }, { source: `${ref}.2`, target: { net: "GND" } }]), "all");
    expect(result.data).toMatchObject({ status: "ok", failedCount: 0 });
    expect(await nets()).toEqual({ VIN: refs.map((ref) => `${ref}.1`), GND: refs.map((ref) => `${ref}.2`) });
  }, 30_000);

  test("a wire or port that would short two named nets is refused, names both, and changes nothing", async () => {
    await place(1);
    await wire([{ source: "C1.1", target: { net: "VIN" } }, { source: "C1.2", target: { net: "GND" } }], "named");
    const before = await nets();
    const wired = await wire([{ source: "C1.1", target: "C1.2" }], "short");
    expect(wired.data.status).not.toBe("ok");
    expect(JSON.stringify(wired.data)).toContain("this would join VIN and GND into one net");
    const ported = await wire([{ source: "C1.1", target: { net: "GND" } }], "port");
    expect(JSON.stringify(ported.data)).toContain("would short VIN and GND");
    expect(await nets()).toEqual(before);
  });

  test("a part placed where another one stands goes to a free place, says so, and joins no nets", async () => {
    await place(1);
    const { componentId } = client.domain;
    const [first] = (await client.domain.designer.getSchematicProjection(designId))!.parts;
    const [one, two] = first!.pins.map((pin) => pin.worldPositionNm);
    // The same place; end to end, so that pin 2 of one meets pin 1 of the next; well away.
    const beside = { x: first!.positionNm.x + two!.x - one!.x, y: first!.positionNm.y + two!.y - one!.y };
    const away = { x: first!.positionNm.x, y: first!.positionNm.y + 25_400_000 };
    const result = await client.call("designer_propose_schematic_edits", { action_id: "place_over_1", title: "Place", summary: "Place",
      parts: [first!.positionNm, beside, away].map((positionNm) => ({ componentId, positionNm })) });
    expect(result.data).toMatchObject({ status: "ok", appliedCount: 3, failedCount: 0, skipped: [] });
    expect(result.data.warnings.map((text: string) => text.split(" and pins")[0])).toEqual([first!.positionNm, beside].map(({ x, y }) => `Note: Parity Capacitor at ${x}, ${y} nm would touch C1,`));
    const { parts, nets: derived } = (await client.domain.designer.getSchematicProjection(designId))!;
    expect(parts).toHaveLength(4);
    expect(parts.filter((part) => part.positionNm.x === away.x && part.positionNm.y === away.y)).toHaveLength(1);
    expect(derived.filter((net) => net.pinIds.length > 1)).toEqual([]);
  });
});
