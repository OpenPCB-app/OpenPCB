/** Reference designators are unique whatever their case: "c1" next to "C1" is
 *  one part to anyone reading the BOM or the placement file. */
import { expect, test } from "bun:test";
import {
  bootDesignerRuntime,
  dispatchOk,
  envelope,
  importCapacitorComponent,
  placeCapacitors,
} from "./helpers/designer-runtime";

test("a reference that differs only in case is taken", async () => {
  const { sdk, server } = await bootDesignerRuntime("reference-names");
  const componentId = await importCapacitorComponent(server);
  const { id } = await sdk.createDesign({ name: "references" });
  const [first, second] = await placeCapacitors(sdk, id, componentId, 2);
  const read = async () => (await sdk.getSchematicProjection(id))!;
  const rename = async (partId: string, reference: string) =>
    sdk.dispatchCommand(
      id,
      envelope(id, (await read()).revision, {
        type: "update_part_properties",
        partId,
        reference,
      }),
    );

  expect(await rename(second!, "c1")).toMatchObject({
    ok: false,
    code: "DUPLICATE_REFERENCE",
  });
  // Changing the case of its own name is no conflict.
  expect((await rename(second!, "c2")).ok).toBe(true);
  expect((await rename(first!, "C1")).ok).toBe(true);

  // Numbering goes on after a name in the other case.
  const placed = await dispatchOk(sdk, id, {
    type: "place_part",
    componentId,
    positionNm: { x: 50_000_000, y: 0 },
  });
  const parts = (await read()).parts;
  expect(
    parts.find((part) => part.id === placed.createdEntityId)!.reference,
  ).toBe("C3");
});
