import { describe, expect, test } from "bun:test";
import { buildGerberLayer } from "../../../modules/designer/backend/export/gerber/writer";
import { getSharedSqlite } from "../db/sqlite-client";
import {
  bootDesignerRuntime,
  dispatchOk,
  importCapacitorComponent,
  placeCapacitors,
  postCommand,
} from "./helpers/designer-runtime";

type Runtime = Awaited<ReturnType<typeof bootDesignerRuntime>>;

/** The designators named in the first column (pnp) or anywhere (bom). */
async function refs({ server }: Runtime, designId: string, file: "pnp.csv" | "bom.csv"): Promise<string[]> {
  const response = await server.fetch(
    new Request(`http://localhost/api/modules/designer/designs/${designId}/exports/${file}`),
  );
  expect(response.status).toBe(200);
  return [...new Set((await response.text()).match(/\bC\d\b/g) ?? [])].sort();
}

describe("parts kept out of the assembly files", () => {
  test("position file and BOM are separate choices, and copper and mask stay", async () => {
    const runtime = await bootDesignerRuntime("assembly-exclusions");
    const { sdk, server } = runtime;
    const componentId = await importCapacitorComponent(server);
    const design = await sdk.createDesign({ name: "Exclusions" });
    const [first, second] = await placeCapacitors(sdk, design.id, componentId, 3);
    const flashes = async () => {
      const pcb = (await sdk.getPcbProjection(design.id))!;
      return (["copper.top", "mask.top"] as const).map(
        (layer) => buildGerberLayer(pcb, layer, []).match(/D03\*/g)!.length,
      );
    };
    const before = await flashes();
    expect(await refs(runtime, design.id, "pnp.csv")).toEqual(["C1", "C2", "C3"]);

    const set = async (partId: string, flags: Record<string, boolean>) => {
      const part = (await sdk.getSchematicProjection(design.id))!.parts.find((p) => p.id === partId)!;
      const response = await postCommand(server, design.id, {
        commandId: crypto.randomUUID(),
        sessionId: "exclusions",
        aggregateId: design.id,
        baseRevision: (await sdk.getSchematicProjection(design.id))!.revision,
        issuedAt: Date.now(),
        command: {
          type: "update_part_properties",
          partId,
          propertiesJson: { ...part.propertiesJson, ...flags },
        },
      });
      expect(response.status).toBe(200);
    };
    await set(first!, { excludeFromPosition: true });
    await set(second!, { excludeFromBom: true });
    expect(await refs(runtime, design.id, "pnp.csv")).toEqual(["C2", "C3"]);
    expect(await refs(runtime, design.id, "bom.csv")).toEqual(["C1", "C3"]);
    expect(await flashes()).toEqual(before);

    // Not fitted is still not fitted, whether the BOM lists the part or not.
    await set(second!, { dnp: true });
    expect(await refs(runtime, design.id, "pnp.csv")).toEqual(["C3"]);
  });

  test.each([
    ["(attr smd exclude_from_pos_files exclude_from_bom)", { excludeFromPosition: true, excludeFromBom: true }],
    ["(attr smd exclude_from_bom)", { excludeFromBom: true }],
    ["(attr virtual)", { excludeFromPosition: true, excludeFromBom: true }],
    ["(attr smd)", {}],
  ])("a placed part takes %s from its KiCad footprint", async (attr, expected) => {
    const { sdk, server } = await bootDesignerRuntime("assembly-exclusions-kicad");
    const componentId = await importCapacitorComponent(server, (content) =>
      content.replace("(attr smd)", attr),
    );
    const design = await sdk.createDesign({ name: "KiCad attributes" });
    await dispatchOk(sdk, design.id, { type: "place_part", componentId, positionNm: { x: 0, y: 0 } });
    const { excludeFromPosition, excludeFromBom } = (await sdk.getSchematicProjection(design.id))!.parts[0]!
      .propertiesJson as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify({ excludeFromPosition, excludeFromBom }))).toEqual(expected);
  });

  test("a stored footprint file that does not parse leaves the part placeable", async () => {
    const { sdk, server } = await bootDesignerRuntime("assembly-exclusions-broken");
    const componentId = await importCapacitorComponent(server);
    getSharedSqlite()
      .query(
        `UPDATE library_footprints SET data_json = json_set(data_json, '$.raw.rawSource', '(footprint "cut off')
         WHERE json_extract(data_json, '$.raw.rawSource') IS NOT NULL`,
      )
      .run();
    const design = await sdk.createDesign({ name: "Broken source" });
    await dispatchOk(sdk, design.id, { type: "place_part", componentId, positionNm: { x: 0, y: 0 } });
    expect((await sdk.getSchematicProjection(design.id))!.parts).toHaveLength(1);
  });
});
