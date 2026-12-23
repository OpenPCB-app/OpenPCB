// scratch harness, never committed
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { startBackendRuntime } from "../../../src/core/backend/runtime";
import { buildCoreLibraryFixture } from "../../../src/core/backend/tests/helpers/core-library-fixture-data";
const dir = process.env.APP_DATA_DIR!;
const fresh = !existsSync(path.join(dir, "seeded"));
const token = randomBytes(32).toString("hex");
process.env.OPENPCB_MCP_TOKEN = randomBytes(32).toString("hex");
const bundle = path.join(dir, "test-core.opclib");
if (fresh) await writeFile(bundle, buildCoreLibraryFixture());
process.env.OPENPCB_BUNDLED_LIBRARY_PATH = bundle;
const runtime = await startBackendRuntime({ host: "127.0.0.1", port: 0, localApi: { token, rendererOrigins: [process.env.ORIGIN!] },
  secretStore: { async get() { return null; }, async set() {}, async delete() {}, async listRefs() { return []; } } });
const api = async (route: string, body?: unknown, method = "POST") => {
  const r = await fetch(`${runtime.url}/api/modules/${route}`, { method, headers: { "X-OpenPCB-Token": token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!r.ok) throw new Error(`${route} ${r.status} ${await r.text()}`);
  return r.json() as Promise<any>;
};
if (fresh) {
  const f = path.resolve("src/core/backend/tests/fixtures/assistant-parity");
  const input = { symbolLibrary: { fileName: "C.kicad_sym", content: await readFile(path.join(f, "capacitor.kicad_sym"), "utf8") },
    footprints: [{ fileName: "C_0603_1608Metric.kicad_mod", content: await readFile(path.join(f, "capacitor.kicad_mod"), "utf8") }] };
  const i = await api("library/imports/kicad/inspect", input);
  await api("library/imports/kicad", { ...input, selection: { symbolId: i.data.symbols[0].id, footprintId: i.data.footprints[0].id }, component: { name: "Fixture Capacitor", description: "fixture" } });
  if (process.env.MCP_OFF !== "1") await api("assistant/settings", { mcpEnabled: true, mcpAllowWrites: process.env.WRITES !== "0" }, "PATCH");
  await writeFile(path.join(dir, "seeded"), "1");
}
await writeFile(path.join(dir, "mcp.json"), JSON.stringify({ version: 1, url: `${runtime.url}/api/modules/assistant/mcp`, port: runtime.port, token: process.env.OPENPCB_MCP_TOKEN, pid: process.pid, appVersion: "test" }));
console.log("READY " + JSON.stringify({ url: runtime.url, token, port: runtime.port }));
process.on("SIGTERM", () => void runtime.close().finally(() => process.exit(0)));
