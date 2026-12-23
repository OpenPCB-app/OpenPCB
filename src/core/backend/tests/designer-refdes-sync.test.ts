import { describe, expect, test } from "bun:test";
import {
  bootDesignerRuntime,
  dispatchOk,
  importCapacitorComponent,
  placeCapacitors,
  TEST_SESSION,
} from "./helpers/designer-runtime";

async function download(
  server: Awaited<ReturnType<typeof bootDesignerRuntime>>["server"],
  designId: string,
  file: string,
): Promise<string> {
  const response = await server.fetch(
    new Request(
      `http://localhost/api/modules/designer/designs/${designId}/exports/${file}`,
    ),
  );
  expect(response.status).toBe(200);
  return response.text();
}

async function patchBomRef(
  server: Awaited<ReturnType<typeof bootDesignerRuntime>>["server"],
  designId: string,
  refdes: string,
  patch: Record<string, unknown>,
): Promise<{ partId: string | null; refdes: string }> {
  const response = await server.fetch(
    new Request(
      `http://localhost/api/modules/designer/designs/${designId}/bom/refs/${refdes}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      },
    ),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    data: { override: { partId: string | null; refdes: string } };
  };
  return body.data.override;
}

/** The designators pnp.csv places, header dropped. */
async function placedRefs(
  server: Awaited<ReturnType<typeof bootDesignerRuntime>>["server"],
  designId: string,
): Promise<string[]> {
  const pnp = await download(server, designId, "pnp.csv");
  return pnp
    .split("\r\n")
    .slice(1)
    .filter((line) => line.length > 0)
    .map((line) => line.split(",")[0]!)
    .sort();
}

describe("refdes rename reaches the PCB, BOM and CPL (T-217)", () => {
  test("rename → placement reference, BOM refs and pnp.csv follow; undo follows back", async () => {
    const { sdk, server } = await bootDesignerRuntime("refdes-sync");
    const design = await sdk.createDesign({ name: "Refdes sync" });
    const componentId = await importCapacitorComponent(server);
    const [c1, c2] = await placeCapacitors(sdk, design.id, componentId, 2);
    // The PCB projection creates the placements with the original refs.
    const seeded = (await sdk.getPcbProjection(design.id))!;
    const originalRef = seeded.placements.find((p) => p.partId === c1)!
      .reference;

    await dispatchOk(sdk, design.id, {
      type: "update_part_properties",
      partId: c1!,
      reference: "C77",
    });

    const pcb = (await sdk.getPcbProjection(design.id))!;
    expect(pcb.placements.find((p) => p.partId === c1)?.reference).toBe("C77");
    expect(pcb.placements).toHaveLength(2);

    const bom = (await sdk.getBomProjection(design.id))!;
    expect(bom.summary.partCount).toBe(2);
    const refs = bom.rows.flatMap((row) => row.refs.map((ref) => ref.refdes));
    expect(refs.sort()).toEqual(
      ["C77", pcb.placements.find((p) => p.partId === c2)!.reference].sort(),
    );
    expect(refs).not.toContain(originalRef);

    const jlc = await download(server, design.id, "bom-jlc.csv");
    expect(jlc).toContain("C77");
    expect(jlc).not.toContain(`${originalRef},`);
    const pnp = await download(server, design.id, "pnp.csv");
    expect(pnp).toContain("C77");
    expect(pnp.split("\r\n").filter((line) => line.length > 0)).toHaveLength(3);

    // Undo is a schematic-only patch; the placement is derived, so it follows.
    await sdk.undo(design.id, TEST_SESSION);
    const undone = (await sdk.getPcbProjection(design.id))!;
    expect(undone.placements.find((p) => p.partId === c1)?.reference).toBe(
      originalRef,
    );
  });

  test("BOM overrides follow the part across a rename, its undo/redo and a reused refdes", async () => {
    const { sdk, server } = await bootDesignerRuntime("refdes-sync-overrides");
    const design = await sdk.createDesign({ name: "Override sync" });
    const componentId = await importCapacitorComponent(server);
    const [c1, c2] = await placeCapacitors(sdk, design.id, componentId, 2);
    const schematic = (await sdk.getSchematicProjection(design.id))!;
    const refOf = (id: string) =>
      schematic.parts.find((part) => part.id === id)!.reference;
    const [ref1, ref2] = [refOf(c1!), refOf(c2!)];
    await sdk.getPcbProjection(design.id);

    const written = await patchBomRef(server, design.id, ref1, {
      dnp: true,
      lcscPartNumber: "C12345",
    });
    expect(written).toMatchObject({ partId: c1, refdes: ref1 });
    expect(await placedRefs(server, design.id)).toEqual([ref2]);

    const rowOf = async (partId: string) => {
      const bom = (await sdk.getBomProjection(design.id))!;
      return bom.rows.find((row) => row.refs.some((ref) => ref.partId === partId))!;
    };
    const expectDnpUnder = async (ref: string) => {
      const row = await rowOf(c1!);
      expect(row.refdesList).toBe(ref);
      expect(row.dnp).toBe(true);
      expect(row.lcscPartNumber).toBe("C12345");
      expect(await placedRefs(server, design.id)).toEqual([ref2]);
    };

    await dispatchOk(sdk, design.id, {
      type: "update_part_properties",
      partId: c1!,
      reference: "C77",
    });
    await expectDnpUnder("C77");

    // Undo/redo replay ECS patches past every command handler.
    await sdk.undo(design.id, TEST_SESSION);
    await expectDnpUnder(ref1);
    await sdk.redo(design.id, TEST_SESSION);
    await expectDnpUnder("C77");

    // C2 takes C1's old reference: C1's override (still written under that
    // reference) must not reach it, and a new override for it must not collide.
    await dispatchOk(sdk, design.id, {
      type: "update_part_properties",
      partId: c2!,
      reference: ref1,
    });
    const reused = await rowOf(c2!);
    expect(reused.refdesList).toBe(ref1);
    expect(reused.dnp).toBe(false);
    expect(reused.lcscPartNumber).toBeNull();
    expect(await placedRefs(server, design.id)).toEqual([ref1]);

    const second = await patchBomRef(server, design.id, ref1, {
      lcscPartNumber: "C999",
    });
    expect(second).toMatchObject({ partId: c2, refdes: ref1 });
    expect((await rowOf(c2!)).lcscPartNumber).toBe("C999");
    expect(await placedRefs(server, design.id)).toEqual([ref1]);
    const renamed = await rowOf(c1!);
    expect(renamed.refdesList).toBe("C77");
    expect(renamed.lcscPartNumber).toBe("C12345");
    expect(renamed.dnp).toBe(true);
  });

  test("a BOM edit addressed by part survives a swapped reference, and shows that part's own values", async () => {
    const { sdk, server } = await bootDesignerRuntime("bom-part-address");
    const design = await sdk.createDesign({ name: "BOM by part" });
    const componentId = await importCapacitorComponent(server);
    const [p1, p2] = await placeCapacitors(sdk, design.id, componentId, 2);
    const before = (await sdk.getSchematicProjection(design.id))!.parts.find((p) => p.id === p1)!.reference;
    await dispatchOk(sdk, design.id, { type: "update_part_properties", partId: p1!, reference: "C77" });
    await dispatchOk(sdk, design.id, { type: "update_part_properties", partId: p2!, reference: before });

    // The client still shows p1 under its old reference, which p2 carries now.
    const written = await patchBomRef(server, design.id, before, { supplier: "ForP1", partId: p1 });
    expect(written).toMatchObject({ partId: p1, refdes: "C77" });
    await patchBomRef(server, design.id, before, { supplier: "ForP2", partId: p2 });

    const line = (await sdk.getBomProjection(design.id))!.rows[0]!;
    const own = Object.fromEntries(
      line.refs.map((ref) => [ref.partId, ref.differs?.supplier ?? line.supplier]),
    );
    expect(own).toEqual({ [p1!]: "ForP1", [p2!]: "ForP2" });
    expect(line.refs.filter((ref) => ref.differs)).toHaveLength(1);

    const send = (partId: unknown) => server.fetch(new Request(
      `http://localhost/api/modules/designer/designs/${design.id}/bom/refs/C77`,
      { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ supplier: "X", partId }) },
    ));
    expect((await send("deleted-part")).status).toBe(404);
    expect((await send(7)).status).toBe(400);
    expect((await sdk.getBomProjection(design.id))!.rows[0]!.supplier).toBe(line.supplier);
  });

  test("a BOM edit for a deleted part is refused, and a first edit keeps the part's own DNP", async () => {
    const { sdk, server } = await bootDesignerRuntime("bom-deleted-part");
    const design = await sdk.createDesign({ name: "BOM deleted part" });
    const componentId = await importCapacitorComponent(server);
    const [gone, kept] = await placeCapacitors(sdk, design.id, componentId, 2);
    const parts = (await sdk.getSchematicProjection(design.id))!.parts;
    const refOf = (id: string) => parts.find((p) => p.id === id)!.reference;
    await dispatchOk(sdk, design.id, { type: "delete_entity", entityId: gone!, entityKind: "part" });
    const response = await server.fetch(new Request(
      `http://localhost/api/modules/designer/designs/${design.id}/bom/refs/${refOf(gone!)}`,
      { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ supplier: "ForOld", partId: gone }) },
    ));
    expect(response.status).toBe(404);
    const [next] = await placeCapacitors(sdk, design.id, componentId, 1);
    const rows = (await sdk.getBomProjection(design.id))!.rows;
    expect(rows.flatMap((row) => row.refs).map((ref) => ref.partId).sort()).toEqual([kept!, next!].sort());
    expect(rows.every((row) => row.supplier !== "ForOld")).toBe(true);

    await dispatchOk(sdk, design.id, { type: "update_part_properties", partId: kept!, propertiesJson: { dnp: true } });
    await patchBomRef(server, design.id, refOf(kept!), { notes: "n", partId: kept });
    const line = (await sdk.getBomProjection(design.id))!.rows.find((row) => row.refs[0]!.partId === kept);
    expect(line).toMatchObject({ notes: "n", dnp: true });
  });
});
