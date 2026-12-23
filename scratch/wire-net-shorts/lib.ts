const W = process.env.WT!;
export const { isolatedDomain, UI_SESSION } = await import(`${W}/src/core/backend/tests/fixtures/assistant-parity/domain`);
const { readOpclibFromPath } = await import(`${W}/src/modules/library/backend/sync/opclib-reader`);
const { createModuleDb } = await import(`${W}/src/core/backend/db/module-db-factory`);
export const lib: any = await (async () => { for (const p of ["sync/opclib-importer","sync/import-opclib","sync/opclib-import","sync/importer","sync/opclib-importer"]) { try { const m = await import(`${W}/src/modules/library/backend/${p}`); if (m.importOpclib) return m; } catch {} } return null; })();
export const ID: any = { u:"openpcb.core.ic.ne555-soic-8", led:"openpcb.core.opto.led", r:"openpcb.core.passive.resistor", c:"openpcb.core.passive.capacitor", j:"openpcb.core.connector.pin-header-1x02-2-54mm", reg:"openpcb.core.ic.ams1117-3v3-sot-223", lm:"openpcb.core.ic.lm358", q:"openpcb.core.transistor.npn-sot-23-ebc" };
export async function start() { const domain = await isolatedDomain(); const pkg = await readOpclibFromPath(`${W}/resources/core-library/openpcb-core-library-0.1.0-beta.1.opclib`);
  await lib.importOpclib({ ...domain.ctx, moduleId: "library", db: createModuleDb("library") }, pkg, { installOrigin: "bundled" }); return domain; }
export type Circuit = { parts: string[]; wires: [string, string][] };
export async function build(domain: any, name: string, c: Circuit, pos = (i: number) => ({ x: (i % 6) * 45720000, y: Math.floor(i / 6) * 45720000 })) {
  const d = (await domain.designer.createDesign({ name })).id; let P: any = await domain.designer.getSchematicProjection(d);
  const run = async (command: any) => { const r = await domain.designer.dispatchCommand(d, { commandId: crypto.randomUUID(), sessionId: UI_SESSION, aggregateId: d, baseRevision: P.revision, issuedAt: Date.now(), command }); P = await domain.designer.getSchematicProjection(d); return r; };
  const ids: string[] = []; for (const [i, k] of c.parts.entries()) { const r = await run({ type: "place_part", componentId: ID[k], positionNm: pos(i) }); if (!r.ok) throw new Error(JSON.stringify(r)); ids.push(r.createdEntityId); }
  const pin = (e: string) => { const [i, n] = e.split("."); return P.parts.find((p: any) => p.id === ids[Number(i)]).pins.find((q: any) => q.number === n).id; };
  const nm = (id: string) => { for (const [i, pid] of ids.entries()) for (const q of P.parts.find((p: any) => p.id === pid).pins) if (q.id === id) return `${i}.${q.number}`; return null; };
  const nets = () => P.nets.map((n: any) => n.pinIds.map(nm).filter(Boolean).sort().join("=")).filter((x: string) => x.includes("=")).sort();
  for (const [a, b] of c.wires) { const r = await run({ type: "create_wire", sourcePinId: pin(a), targetPinId: pin(b) }); if (!r.ok) throw new Error(`wire ${a} ${b} ${JSON.stringify(r)}`); }
  return { d, run, nets, P: () => P, nm };
}
export const LED: Circuit = { parts: ["j", "r", "led"], wires: [["0.1","1.1"],["1.2","2.2"],["2.1","0.2"]] };
