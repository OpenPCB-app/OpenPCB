import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { createServer, type ViteDevServer } from "vite";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const S = process.env.HARNESS!;
const root = path.resolve(".");
let vite: ViteDevServer; let origin = ""; let app: ChildProcess; let boot: { url: string; token: string; port: number };
let dir = ""; let shim: ChildProcess; const waits = new Map<number, (v: any) => void>(); let last = 0; let first = true;
async function startApp() {
  app = spawn(`${S}/app.sh`, [root, dir], { env: { ...process.env, ORIGIN: origin, ...(first ? {} : { NOBUILD: "1" }) }, stdio: ["ignore", "pipe", "pipe"] });
  first = false; let log = ""; app.stderr!.on("data", (d) => (log += d));
  boot = await new Promise((ok, no) => { createInterface({ input: app.stdout! }).on("line", (l) => { if (l.startsWith("READY ")) ok(JSON.parse(l.slice(6))); else log += l; }); app.once("exit", (c) => no(new Error(`exit ${c} ${log.slice(-3000)}`))); });
}
const kill = (sig: NodeJS.Signals) => new Promise<void>((done) => { app.once("exit", () => done()); app.kill(sig); });
function startBridge() {
  shim = spawn("node", [`${S}/shim.js`], { env: { ...process.env, OPENPCB_MCP_PORTFILE: `${dir}/mcp.json` }, stdio: ["pipe", "pipe", "pipe"] });
  shim.stderr!.on("data", (d) => process.env.VERBOSE && console.log(String(d)));
  createInterface({ input: shim.stdout! }).on("line", (l) => { const m = JSON.parse(l); waits.get(m.id)?.(m); });
}
const rpc = (method: string, params: object = {}) => new Promise<any>((ok) => { const id = ++last; waits.set(id, ok); shim.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
async function call(name: string, args: object = {}) { const m = await rpc("tools/call", { name, arguments: args }); const text = m.error ? m.error.message : m.result.content.map((c: any) => c.text).join("\n"); return { isError: !!m.error || m.result?.isError === true, text: text as string }; }
async function ok(name: string, args: object = {}) { const r = await call(name, args); expect(r.isError, `${name}: ${r.text}`).toBe(false); return r.text; }
const parts = async (id: string) => { const r = await fetch(`${boot.url}/api/modules/designer/designs/${id}/projection/schematic`, { headers: { "X-OpenPCB-Token": boot.token } }); return ((await r.json()) as any).data.projection.parts.map((p: any) => p.reference as string).sort() as string[]; };
async function open(page: Page, name: string) {
  await page.addInitScript(({ boot }) => Object.defineProperty(window, "electronAPI", { configurable: true, value: { getBackendUrl: async () => ({ url: boot.url, port: boot.port }), onBackendReady: () => () => {}, localApi: { bootstrap: async () => boot } } }), { boot });
  await page.goto(origin); await page.getByText(name, { exact: true }).first().dblclick();
  await page.getByRole("group", { name: "Outline view" }).getByRole("button", { name: "Parts", exact: true }).click();
}
const row = (page: Page, text: string) => page.locator(`span[title="${text}"]`);
test.beforeAll(async () => {
  dir = mkdtempSync(`${S}/flow-`);
  vite = await createServer({ configFile: `${root}/src/core/frontend/vite.config.ts`, root: `${root}/src/core/frontend`, envFile: false, logLevel: "error", server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null, proxy: { "/api": { target: "http://127.0.0.1:1" } } } });
  await vite.listen(); origin = `http://127.0.0.1:${(vite.httpServer!.address() as any).port}`;
  await startApp(); startBridge();
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Claude Code", version: "2" } });
  shim.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); await rpc("tools/list");
});
test.afterAll(async () => { shim?.stdin?.end(); if (app?.exitCode === null) await kill("SIGTERM"); await vite?.close(); });

let designId = ""; let componentId = "";
const place = (key: string, quantity: number) => ({ designId, action_id: `place_${key}_${designId}`, components: [{ componentId, quantity }] });
const del = (key: string, refs: string[]) => ({ designId, action_id: `delete_${key}_${designId}`, title: `Remove ${key}`, summary: "not needed", entities: refs.map((entityId) => ({ entityId, entityKind: "part" })) });
test("agent edits show up, deletions wait for the user", async ({ page }) => {
  const pageErrors: string[] = []; page.on("pageerror", (e) => pageErrors.push(`${e.message} ${e.stack}`)); page.on("requestfailed", (r) => console.log("request failed:", r.url().slice(0, 120), r.failure()?.errorText));
  designId = /"designId":\s*"([^"]+)"/.exec(await ok("designer_create_design", { name: "Flow", action_id: "create_Flow_1" }))![1]!;
  componentId = /"(?:componentId|id)":\s*"([^"]+)"/.exec(await ok("library_search_components", { query: "Fixture Capacitor", limit: 1 }))![1]!;
  await ok("designer_place_components", place("one", 1));
  await open(page, "Flow");
  const [p1] = await parts(designId); await expect(row(page, p1!)).toBeVisible();
  // live canvas / outline
  await ok("designer_place_components", place("many", 14));
  const all = await parts(designId); expect(all).toHaveLength(15);
  for (const p of all.slice(0, 3)) await expect(row(page, p)).toBeVisible();
  console.log("live update ok", all.join());
  // deletion: badge, dock, apply
  const staged = await ok("designer_propose_schematic_deletions", del("first", [all[0]!]));
  console.log("staged:", staged.slice(0, 500));
  expect(await parts(designId)).toHaveLength(15);
  await expect(page.getByText("waiting for your approval").first()).toBeAttached();
  await page.getByTitle(/^Open the assistant/).click();
  const list = page.getByRole("region", { name: "Waiting for your approval" });
  await expect(list).toContainText(all[0]!);
  await page.screenshot({ path: `${S}/shot-pending.png` });
  await list.getByRole("button", { name: "Apply" }).click();
  await expect(row(page, all[0]!)).toHaveCount(0); expect(await parts(designId)).toHaveLength(14);
  console.log("approve ok");
  // user undoes the agent's applied deletion
  await expect(list).toHaveCount(0);
  await page.locator("[tabindex='0']").filter({ has: page.locator("canvas") }).first().focus().catch(() => undefined);
  await page.getByRole("button", { name: /^Undo/ }).first().click();
  await expect(row(page, all[0]!)).toBeVisible(); console.log("undo ok", (await parts(designId)).length);
  // double click on Show fewer
  await ok("designer_propose_schematic_deletions", del("long", all.slice(1)));
  await ok("designer_propose_schematic_deletions", del("next", [all[0]!]));
  await expect(list.getByRole("button", { name: "Apply" })).toHaveCount(2);
  await list.getByRole("button", { name: /^Show all/ }).click(); await page.waitForTimeout(700);
  const fewer = list.getByRole("button", { name: "Show fewer operations" }); await fewer.scrollIntoViewIfNeeded();
  const box = (await fewer.boundingBox())!; const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.dblclick(x, y); await page.waitForTimeout(200);
  console.log("after dblclick under pointer:", await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("button")?.textContent ?? "(no button)", [x, y]));
  await page.waitForTimeout(900);
  await expect(list.getByRole("button", { name: "Apply" })).toHaveCount(2); await expect(list.getByRole("button", { name: "Revoke" })).toHaveCount(0);
  expect(await parts(designId)).toHaveLength(15); console.log("double click ok");
  // reject both
  for (let i = 2; i > 0; i--) { await page.waitForTimeout(700); await list.getByRole("button", { name: "Reject" }).first().click(); await expect(list.getByRole("button", { name: "Apply" })).toHaveCount(i - 1); }
  const again = await call("designer_propose_schematic_deletions", del("next", [all[0]!]));
  console.log("resend after reject:", again.isError, again.text.slice(0, 400));
  expect(await parts(designId)).toHaveLength(15);
  expect(pageErrors.filter((e) => !/font|troika/i.test(e))).toEqual([]);
});
test("a restart in the middle of a write loses nothing silently", async ({ page }) => {
  if (!designId) { designId = /"designId":\s*"([^"]+)"/.exec(await ok("designer_create_design", { name: "Flow", action_id: "create_Flow_1" }))![1]!;
    componentId = /"(?:componentId|id)":\s*"([^"]+)"/.exec(await ok("library_search_components", { query: "Fixture Capacitor", limit: 1 }))![1]!; }
  await ok("designer_use_design", { designId });
  const ms: number[] = []; for (let i = 0; i < 4; i++) { const t = performance.now(); await ok("designer_place_components", place(`time${i}`, 1)); ms.push(performance.now() - t); } console.log("call ms", ms.map(Math.round).join());
  for (const [i, extra] of [0, 0, 1, 2, 4, 6].entries()) {
    const before = (await parts(designId)).length;
    const { designId: _, ...args } = place(`crash${i}`, 1);
    const pending = call("designer_place_components", args);
    const db = new DatabaseSync(`${dir}/app.sqlite`, { readOnly: true }); const rev = () => (db.prepare("select revision from designer_design_heads where id = ?").get(designId) as any).revision; const was = rev();
    const until = performance.now() + 5000; while (rev() === was && performance.now() < until) await new Promise((r) => setImmediate(r));
    if (extra) await new Promise((r) => setTimeout(r, extra)); db.close(); await kill("SIGKILL"); await startApp();
    const reply = await pending; const after = (await parts(designId)).length;
    console.log(`kill ${extra} ms after the commit: parts ${before}->${after}, error=${reply.isError}, ${reply.text.slice(0, 260).replace(/\s+/g, " ")}`);
    expect(after - before).toBeLessThanOrEqual(1);
    if (!reply.isError) expect(after - before).toBe(1);
    if (reply.isError && after > before) { const retry = await call("designer_place_components", args); const n = (await parts(designId)).length; console.log("   applied but answer lost; the same action again gives", n - after, "more parts:", retry.isError, retry.text.slice(0, 200)); }
    expect((await call("designer_get_design_summary")).isError).toBe(false);
  }
  const n = (await parts(designId)).length; await ok("designer_place_components", { ...place("afterwards", 1), designId: undefined });
  expect(await parts(designId)).toHaveLength(n + 1);
  await open(page, "Flow"); await expect(page.getByRole("group", { name: "Outline view" })).toBeVisible();
});
test("editors: board size and BOM next to agent edits", async ({ page }) => {
  designId = /"designId":\s*"([^"]+)"/.exec(await ok("designer_create_design", { name: "Editors", action_id: "create_Editors_1" }))![1]!;
  componentId = /"(?:componentId|id)":\s*"([^"]+)"/.exec(await ok("library_search_components", { query: "Fixture Capacitor", limit: 1 }))![1]!;
  await ok("designer_place_components", place("ed", 2));
  await open(page, "Editors");
  const tab = (name: RegExp) => page.getByRole("tab", { name }).or(page.getByRole("button", { name })).first();
  await tab(/^PCB/).click();
  await page.getByRole("button", { name: /^Edit/ }).first().click();
  const width = page.locator('input[aria-label="Width"]'); await expect(width).toBeVisible();
  const before = await width.inputValue();
  let hold = true;
  await page.route("**/designs/*/commands", async (route) => {
    if (hold) { hold = false; await ok("designer_place_components", place("between", 1)); }
    await route.continue();
  });
  await width.fill("70"); await page.getByRole("button", { name: "Apply", exact: true }).click();
  const notice = page.getByText("edit(s) retained in this session");
  await expect(notice).toBeVisible(); await expect(width).toHaveValue(before);
  await width.fill("66");
  await page.getByText("Review retained edits").click();
  await page.getByRole("button", { name: "Apply this edit to refreshed design" }).click();
  await page.getByRole("button", { name: "Apply edit", exact: true }).click();
  await expect(notice).toHaveCount(0); await expect(width).toHaveValue("70"); console.log("retained size ok", before, "-> 70");
  await tab(/^BOM/).click();
  const supplier = page.locator('input[aria-label="Supplier"]'); await expect(supplier).toBeVisible();
  await supplier.fill("Mouser"); await ok("designer_place_components", place("bom", 1));
  await expect(page.getByText("Saved", { exact: true })).toBeVisible(); await expect(supplier).toHaveValue("Mouser");
  await page.screenshot({ path: `${S}/shot-bom.png` });
  const r = await fetch(`${boot.url}/api/modules/designer/designs/${designId}/bom`, { headers: { "X-OpenPCB-Token": boot.token } });
  console.log("bom", JSON.stringify(((await r.json()) as any).data).match(/"supplier":"?[^",]*/g), (await parts(designId)).length);
});
