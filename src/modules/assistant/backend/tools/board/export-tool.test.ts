import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { capacitorBoard } from "./board-test-fixture";

const { APP_DATA_DIR, OPENPCB_FEATURE_DESIGNER_OUTPUTQUARANTINE } = process.env;
let appData: string;

beforeEach(async () => {
  appData = await mkdtemp(join(tmpdir(), "openpcb-export-"));
  process.env.APP_DATA_DIR = appData;
  process.env.OPENPCB_FEATURE_DESIGNER_OUTPUTQUARANTINE = "off";
});

afterEach(async () => {
  await rm(appData, { recursive: true, force: true });
  for (const [name, value] of Object.entries({ APP_DATA_DIR, OPENPCB_FEATURE_DESIGNER_OUTPUTQUARANTINE })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("designer_save_manufacturing_files", () => {
  test("puts every file and the ZIP in a folder of its own, the same bytes each time", async () => {
    const { client, designId } = await capacitorBoard();
    const { data } = await client.call("designer_save_manufacturing_files", {});
    expect(data).toMatchObject({ ok: true, status: "saved", drc: { state: "failed", text: expect.stringContaining("Do not order this board") } });
    const folder = String(data.folder);
    expect(dirname(folder)).toBe(join(appData, "exports"));
    expect(folder).toContain(designId.slice(0, 8));
    const names = (data.files as Array<{ name: string; bytes: number }>).map(({ name }) => name);
    expect((await readdir(folder)).sort()).toEqual([...names, String(data.zip)].sort());
    const { files } = (await client.domain.designer.getManufacturingExportFiles(designId))!;
    for (const { fileName, text } of files) expect(await readFile(join(folder, fileName), "utf8")).toBe(text);
    const zip = await readFile(join(folder, String(data.zip)));
    expect(zip.subarray(0, 2).toString()).toBe("PK");

    const again = await client.call("designer_save_manufacturing_files", {});
    expect(again.data.folder).toBe(folder);
    expect((await readFile(join(folder, String(data.zip)))).equals(zip)).toBe(true);
    // No undo step and no new revision: the design is as it was.
    expect((await client.domain.designer.getDesignHead(designId))!.revision).toBe(Number(data.design_revision));
  });

  test("warns before ordering a board without parts", async () => {
    const { client } = await capacitorBoard();
    try {
      const created = await client.call("designer_create_design", { name: "Empty" });
      await client.call("designer_use_design", { designId: created.data.designId });
      const { data } = await client.call("designer_save_manufacturing_files", {});
      expect(data.warnings).toContainEqual(expect.stringContaining("no placed parts"));
    } finally { await client.close(); }
  });

  test("saves nothing where the export is locked", async () => {
    const { client } = await capacitorBoard();
    process.env.OPENPCB_FEATURE_DESIGNER_OUTPUTQUARANTINE = "on";
    const { data } = await client.call("designer_save_manufacturing_files", {});
    expect(data).toMatchObject({ ok: false, errorCode: "not_exportable" });
    expect(await readdir(appData)).toEqual([]);
  });
});
