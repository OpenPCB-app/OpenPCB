/**
 * Footprints stored mirrored by older versions (KF1 §6): the library converts
 * them, keeps a backup, and a design that already placed one is told, blocked
 * from manufacturing and fixed by one undoable command.
 *
 * Uses the committed beta pack, which predates the conversion.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { DesignerSDK, LibraryFootprintPlacementSnapshot } from "../../../sdks";
import { convertLegacyFootprintData } from "../../../modules/library/backend/builtins/footprint-frame-repair";
import { classifyFootprintData } from "../../../modules/library/backend/import/footprint-frame-class";
import { readAssetJson, readOpclibFromPath } from "../../../modules/library/backend/sync/opclib-reader";
import { getSharedSqlite, resetSharedSqliteForTesting } from "../db/sqlite-client";
import { ModuleRuntime } from "../modules/module-loader";
import { ModuleRouterRegistry } from "../router/module-registry";
import { bootDesignerRuntime, dispatchOk, type TestServer } from "./helpers/designer-runtime";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const PACK = path.join(REPO_ROOT, "resources/core-library/openpcb-core-library-0.1.0-beta.1.opclib");
const LM358 = "openpcb.core.ic.lm358";
const SOIC8 = "openpcb.core.footprint.package.soic-8-3-9x4-9mm-p1-27mm";
const SOT23 = "openpcb.core.footprint.package.sot-23";
const NPN = "openpcb.core.transistor.npn-sot-23-ebc";

type Data = Record<string, any>;

const sqlite = () => getSharedSqlite() as unknown as Database;

async function packFootprints(): Promise<Map<string, Data>> {
  const pkg = await readOpclibFromPath(PACK);
  return new Map(
    pkg.manifest.footprints.map((entry) => [entry.id, readAssetJson<Data>(pkg, entry.path)]),
  );
}

const rowData = (id: string): Data =>
  JSON.parse(
    (sqlite().prepare("SELECT data_json AS j FROM library_footprints WHERE id = ?").get(id) as { j: string }).j,
  );

const writeRow = (id: string, data: Data, sourceId: string) =>
  sqlite()
    .prepare("UPDATE library_footprints SET data_json = ?, source_id = ? WHERE id = ?")
    .run(JSON.stringify(data), sourceId, id);

async function reboot(): Promise<void> {
  await new ModuleRuntime({
    moduleRegistry: new ModuleRouterRegistry(),
    workspaceRoot: path.resolve(import.meta.dir, "../../.."),
  }).bootstrap();
}

const padY = (snapshot: { preview: LibraryFootprintPlacementSnapshot["preview"] }, number: string) =>
  snapshot.preview!.pads.find((pad) => pad.number === number)!.centerMm.y;

const previousPack = process.env.OPENPCB_BUNDLED_LIBRARY_PATH;
afterAll(() => {
  if (previousPack === undefined) delete process.env.OPENPCB_BUNDLED_LIBRARY_PATH;
  else process.env.OPENPCB_BUNDLED_LIBRARY_PATH = previousPack;
});
beforeEach(() => {
  resetSharedSqliteForTesting();
  process.env.OPENPCB_BUNDLED_LIBRARY_PATH = PACK;
});

describe("packs built before the conversion", () => {
  test("every footprint of the beta pack converts and keeps its pads", async () => {
    for (const [id, data] of await packFootprints()) {
      expect({ id, cls: classifyFootprintData(data).frameClass }).toEqual({ id, cls: "legacy-kicad-ydown" });
      const next = convertLegacyFootprintData(data)!;
      expect({ id, cls: classifyFootprintData(next).frameClass }).toEqual({ id, cls: "kicad-converted" });
      const before = data.normalized.preview.pads.filter((p: Data) => p.number && p.role !== "paste");
      const after = (next.normalized as Data).preview.pads as Data[];
      for (const pad of before) {
        const match = after.filter((p) => p.number === pad.number);
        expect(match.some((p) =>
          Math.abs(p.centerMm.x - pad.centerMm.x) < 1e-6 && Math.abs(p.centerMm.y + pad.centerMm.y) < 1e-6,
        )).toBe(true);
      }
      expect(convertLegacyFootprintData(next)).toBeNull();
    }
  });

  test("the installed library is converted; SOT-23 transistors follow their footprint", async () => {
    const { sdk } = await bootDesignerRuntime("frame-pack");
    expect(classifyFootprintData(rowData(SOIC8)).frameClass).toBe("kicad-converted");
    const npn = (await sdk.resolveLibraryComponentForPlacement(NPN))!;
    expect(npn.footprint.frameClass).toBe("kicad-converted");
    // MMBT3904 (onsemi, KiCad `Q_NPN_BEC`): pin 1 base, 2 emitter, 3 collector.
    const padOf = Object.fromEntries(npn.footprint.pinMap!.map((m) => [m.pinName, m.padNumber]));
    expect(padOf).toEqual({ B: "1", E: "2", C: "3" });
    expect(npn.component.name).toContain("BEC");
  });
});

describe("rows already in the database", () => {
  test("converted once at start-up, with the old row kept", async () => {
    await bootDesignerRuntime("frame-rows");
    const legacy = (await packFootprints()).get(SOIC8)!;
    writeRow(SOIC8, legacy, "user.local");
    await reboot();
    const converted = rowData(SOIC8);
    expect(classifyFootprintData(converted).frameClass).toBe("kicad-converted");
    const backup = sqlite()
      .prepare("SELECT data_json AS j FROM library_footprint_frame_backups WHERE footprint_id = ?")
      .get(SOIC8) as { j: string };
    expect(JSON.parse(backup.j)).toEqual(legacy);
    const snapshot = new Database(`${process.env.OPENPCB_DB_PATH}.before-footprint-conversion`, { readonly: true });
    const before = snapshot.prepare("SELECT data_json AS j FROM library_footprints WHERE id = ?").get(SOIC8) as { j: string };
    snapshot.close();
    expect(JSON.parse(before.j)).toEqual(legacy);
    await reboot();
    expect(rowData(SOIC8)).toEqual(converted);
  });

  test("a row that does not match its KiCad source is left alone", async () => {
    await bootDesignerRuntime("frame-ambiguous");
    const edited = structuredClone((await packFootprints()).get(SOT23)!);
    edited.normalized.preview.pads[0].centerMm.y += 0.3;
    writeRow(SOT23, edited, "user.local");
    await reboot();
    expect(rowData(SOT23)).toEqual(edited);
  });
});

describe("designs that already placed a mirrored footprint", () => {
  async function legacyDesign(sdk: DesignerSDK) {
    const design = await sdk.createDesign({ name: "legacy" });
    const placed = await dispatchOk(sdk, design.id, {
      type: "place_part", componentId: LM358, positionNm: { x: 0, y: 0 },
    });
    const partId = placed.createdEntityId!;
    const part = (await sdk.getSchematicProjection(design.id))!.parts[0]!;
    const old = (await packFootprints()).get(SOIC8)!.normalized.preview;
    const { frameClass: _new, ...snapshot } = part.footprint;
    sqlite()
      .prepare("UPDATE designer_schematic_parts SET footprint_snapshot_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...snapshot, preview: old }), partId);
    return { designId: design.id, partId };
  }
  const exportGerber = async (server: TestServer, designId: string) => {
    const res = await server.fetch(
      new Request(`http://localhost/api/modules/designer/designs/${designId}/exports/gerber`, { method: "POST" }),
    );
    return { status: res.status, body: (await res.json()) as Data };
  };

  test("told, blocked, fixed by one refresh, and blocked again after undo", async () => {
    const { sdk, server } = await bootDesignerRuntime("frame-placed");
    const { designId, partId } = await legacyDesign(sdk);
    const part = async () => (await sdk.getSchematicProjection(designId))!.parts[0]!;

    expect(await part()).toMatchObject({ footprintStale: true, footprintFrame: "mirrored" });
    const refused = await exportGerber(server, designId);
    expect(refused.status).toBe(422);
    expect(refused.body.detail).toContain((await part()).reference);
    expect(refused.body.code).toBe("FOOTPRINT_FRAME_UNQUALIFIED");

    const mirroredY = padY((await part()).footprint, "1");
    await dispatchOk(sdk, designId, { type: "refresh_part_footprint", partIds: [partId] });
    const fixed = await part();
    expect(fixed.footprintStale).toBe(false);
    expect(fixed.footprintFrame).toBeUndefined();
    expect(padY(fixed.footprint, "1")).toBeCloseTo(-mirroredY, 9);
    expect((await exportGerber(server, designId)).status).toBe(200);

    await sdk.undo(designId, "designer-test-session");
    expect((await part()).footprintFrame).toBe("mirrored");
  });

  test("Gerber: SOIC-8 pads run counter-clockwise from pin 1 top left", async () => {
    const { sdk, server } = await bootDesignerRuntime("frame-gerber");
    const design = await sdk.createDesign({ name: "soic" });
    await dispatchOk(sdk, design.id, { type: "place_part", componentId: LM358, positionNm: { x: 0, y: 0 } });
    const { status, body } = await exportGerber(server, design.id);
    expect(status).toBe(200);
    const artifacts = (body.data.bundle ?? body.data).artifacts as Array<{ fileName: string; text: string }>;
    const copper = artifacts.find((a) => /F[._]Cu/i.test(a.fileName))!.text;
    const flashes = new Map<string, { x: number; y: number }>();
    let pin: string | null = null;
    for (const line of copper.split(/\r?\n/)) {
      const attribute = /^%TO\.P,[^,]+,([^,*]+)/.exec(line);
      if (attribute) pin = attribute[1]!;
      const flash = /^X(-?\d+)Y(-?\d+)D03\*/.exec(line);
      if (flash && pin) {
        flashes.set(pin, { x: Number(flash[1]), y: Number(flash[2]) });
        pin = null;
      }
    }
    const pads = ["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => flashes.get(n)!);
    const area = pads.reduce((sum, a, i) => {
      const b = pads[(i + 1) % 8]!;
      return sum + a.x * b.y - b.x * a.y;
    }, 0);
    expect(area).toBeGreaterThan(0);
    expect(pads[0]!.x).toBeLessThan(pads[7]!.x);
    expect(pads[0]!.y).toBeGreaterThan(pads[3]!.y);
  });
});
