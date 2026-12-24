/** Every way in refuses a KiCad footprint whose copper would be lost, and keeps a drill offset. */
import { beforeAll, describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import type { LibrarySDK } from "../../../sdks";
import { MODULE_SDK_TOKENS } from "../../../sdks";
import { padDrillFields } from "../../../shared/rendering/pcb/pcb-drills";
import { resetSharedSqliteForTesting } from "../db/sqlite-client";
import { DiagnosticsStore } from "../diagnostics/diagnostics-store";
import { createHttpServer } from "../http/create-http-server";
import { ModuleRuntime } from "../modules/module-loader";
import { ModuleRouterRegistry } from "../router/module-registry";
import { drawnSymbol, symbolLibrary } from "./helpers/library-import-quarantine-fixtures";

const footprint = (name: string, pad1: string, extra = "") => ({
  fileName: `${name}.kicad_mod`,
  content: `(footprint "${name}" (version 20240108) (generator "pcbnew") (layer "F.Cu") (attr smd)
    (pad "1" ${pad1})
    (pad "2" smd rect (at 5 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask" "F.Paste")) ${extra})`,
});
const custom = (halfLength: number) =>
  `smd custom (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask" "F.Paste") (options (clearance outline) (anchor rect))
     (primitives (gr_poly (pts (xy 0 -0.25) (xy ${halfLength} -0.25) (xy ${halfLength} 0.25) (xy 0 0.25)) (width 0) (fill yes)))`;
const RECT = 'smd rect (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask" "F.Paste")';

const LONG_PAD = footprint("LONG_PAD", custom(4.25));
const NET_TIE = footprint(
  "NET_TIE",
  RECT,
  '(fp_poly (pts (xy 0 -0.25) (xy 5 -0.25) (xy 5 0.25) (xy 0 0.25)) (stroke (width 0)) (fill yes) (layer "F.Cu"))',
);
const SHORT_PAD = footprint("SHORT_PAD", custom(0.25));
const OFFSET_HOLE = footprint(
  "OFFSET_HOLE",
  'thru_hole oval (at 0 0) (size 2 1) (drill 0.8 (offset 0.5 0)) (layers "*.Cu" "*.Mask")',
);

type Footprint = typeof LONG_PAD;
interface Reply {
  status: number;
  detail: string;
  componentId: string | null;
}

let fetchApi: (route: string, init: RequestInit) => Promise<Response>;
let library: LibrarySDK;

beforeAll(async () => {
  resetSharedSqliteForTesting();
  process.env.OPENPCB_DB_PATH = path.join(os.tmpdir(), `footprint-guard-${crypto.randomUUID()}.sqlite`);
  const moduleRegistry = new ModuleRouterRegistry();
  const moduleRuntime = new ModuleRuntime({
    moduleRegistry,
    workspaceRoot: path.resolve(import.meta.dir, "../../.."),
  });
  await moduleRuntime.bootstrap();
  library = moduleRuntime.getSdkRegistry().resolve<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY);
  const server = createHttpServer({ diagnosticsStore: new DiagnosticsStore(), moduleRegistry, moduleRuntime });
  fetchApi = (route, init) =>
    server.fetch(new Request(`http://localhost/api/modules/library/imports/${route}`, { method: "POST", ...init }));
});

async function reply(response: Promise<Response>): Promise<Reply> {
  const settled = await response;
  const body = (await settled.json()) as { detail?: string; data?: { componentId?: string } };
  return { status: settled.status, detail: body.detail ?? "", componentId: body.data?.componentId ?? null };
}
const postJson = (route: string, body: unknown) =>
  fetchApi(route, { headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function inspected(file: Footprint) {
  const response = await postJson("kicad/inspect", { symbolLibrary, footprints: [file] });
  return ((await response.json()) as { data: { symbols: { id: string }[]; footprints: { id: string }[] } }).data;
}

const WAYS_IN: Record<string, (file: Footprint) => Promise<Reply>> = {
  "KiCad files": async (file) => {
    const { symbols, footprints } = await inspected(file);
    return reply(
      postJson("kicad", {
        symbolLibrary,
        footprints: [file],
        selection: { symbolId: symbols[0]!.id, footprintId: footprints[0]!.id },
        component: { name: file.fileName, description: "" },
      }),
    );
  },
  "KiCad zip": (file) => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const zip = zipSync({
      [symbolLibrary.fileName]: encode(symbolLibrary.content),
      [file.fileName]: encode(file.content),
    });
    const form = new FormData();
    form.set("file", new File([zip], "part.zip", { type: "application/zip" }));
    return reply(fetchApi("kicad/zip", { body: form }));
  },
  "drawn symbol with a KiCad footprint": async (file) => {
    const { footprints } = await inspected(file);
    return reply(
      postJson("drawn", {
        drawnSymbol,
        footprintMode: "import",
        footprintFiles: [file],
        footprintSelection: { footprintId: footprints[0]!.id },
        component: { name: file.fileName, description: "" },
      }),
    );
  },
};

describe.each(Object.entries(WAYS_IN))("%s", (_name, importFootprint) => {
  test("copper outside a custom pad's anchor is refused, naming the pad", async () => {
    const { status, detail } = await importFootprint(LONG_PAD);
    expect(status).toBe(400);
    expect(detail).toBe(
      'Footprint "LONG_PAD" can\'t be imported correctly yet: pad 1 has a custom copper shape, and the part outside its basic shape would be lost. Use another footprint, or draw this one in OpenPCB.',
    );
  });

  test("drawings on copper are refused, naming the layer", async () => {
    const { status, detail } = await importFootprint(NET_TIE);
    expect(status).toBe(400);
    expect(detail).toContain("it has drawings on a copper layer (F.Cu), and that copper would be lost");
  });

  test("a custom pad inside its anchor is imported", async () => {
    expect(await importFootprint(SHORT_PAD)).toMatchObject({ detail: "", componentId: expect.any(String) });
  });

  test("a drill offset reaches the placed pad", async () => {
    const { componentId } = await importFootprint(OFFSET_HOLE);
    const part = await library.resolveComponentForPlacement(componentId!);
    const pad = part!.footprint.preview!.pads.find((p) => p.number === "1")!;
    // KiCad: the hole is at (0, 0) and the copper centre 0.5 mm to its right.
    expect(pad.centerMm).toEqual({ x: 0.5, y: 0 });
    expect(padDrillFields(pad).drillOffsetMm).toEqual({ x: -0.5, y: 0 });
  });
});
