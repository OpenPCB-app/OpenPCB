import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SqliteAssistantStore } from "agentkit/adapters-sqlite";
import type { AiToolResult } from "agentkit/contracts";
import * as McpFramework from "agentkit/mcp-server";
import { ProposalService, LeaseLostError, SessionWritePolicy, defaultClock, defaultIds, type ProposalApplier } from "agentkit/host";
import { isolatedDomain, UI_SESSION, type ParityDomain } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/core/backend/tests/fixtures/assistant-parity/domain";
import { createNativeMcpEndpoint } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/assistant/backend/agentkit/native-mcp";
import { createNativeMcpProposalApplier } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/assistant/backend/agentkit/native-mcp-applier";
import { NativeMcpActors, type NativeMcpSettings } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/assistant/backend/agentkit/native-mcp-actors";
import { nativeIdentity } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/assistant/backend/agentkit/native-identity";
import { mcpToolResult } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/assistant/backend/agentkit/native-mcp-result";
import { allowNativeSession } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/assistant/backend/agentkit/native-session-grants";
import * as ProviderClients from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/assistant/backend/agentkit/providers";
import { committedChange, type ProposalPresentation } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/assistant/frontend/agentkit-projections";
import { setActiveDesignId } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/designer/backend/active-design";
import { createDesignerStore } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/modules/designer/backend/store";
import { NotFoundError } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/core/contracts/errors";
import { createModuleDb } from "/tmp/claude-0/s/134865944038/scratchpad/wt-s9/src/core/backend/db/module-db-factory";

const TOKEN = "native-mcp-test-token";
let domain: ParityDomain;
let store: SqliteAssistantStore;
let proposals: ProposalService;
let policy: SessionWritePolicy;
let applier: ProposalApplier;
let actors: NativeMcpActors;
let endpoint: ReturnType<typeof createNativeMcpEndpoint>;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let settings: NativeMcpSettings;
let designId: string;
let sequence = 0;
let restoreInference: (() => void) | undefined;

beforeEach(async () => {
  domain = await isolatedDomain();
  store = new SqliteAssistantStore(`${domain.dbPath}.mcp-agentkit`);
  await domain.contextResolver.connectChats(store);
  settings = { mcpEnabled: true, mcpAllowWrites: true };
  actors = new NativeMcpActors(() => settings);
  policy = new SessionWritePolicy();
  applier = createNativeMcpProposalApplier({ context: domain.ctx, store, actors, contextResolver: domain.contextResolver });
  proposals = new ProposalService({ store, applier, policy, clock: defaultClock, ids: defaultIds });
  endpoint = createNativeMcpEndpoint({ context: domain.ctx, host: { store, proposals, policy }, actors,
    contextStore: domain.contextStore, contextResolver: domain.contextResolver, getSettings: () => settings, getToken: () => TOKEN });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => endpoint.fetch(request) });
  url = `http://127.0.0.1:${server.port}/mcp`;
  designId = (await domain.designer.createDesign({ name: "MCP real domain" })).id;
});
afterEach(async () => {
  restoreInference?.();
  restoreInference = undefined;
  setActiveDesignId(null);
  await endpoint?.close(); server?.stop(true); store?.close(); await domain?.close(); });

async function rpc(method: string, params?: unknown, sessionId?: string, headers: Record<string, string> = {}) {
  const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json", accept: "application/json, text/event-stream", "x-openpcb-mcp-client": "Same display name",
    ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" } : {}), ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, ...(params === undefined ? {} : { params }) }) });
  const text = await response.text();
  const body = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim() : text;
  return { response, value: body ? JSON.parse(body) as Record<string, unknown> : {} };
}

async function initialize(): Promise<string> {
  const initialized = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "Same display name", version: "1.0.0" } });
  expect(initialized.response.status).toBe(200);
  const id = initialized.response.headers.get("mcp-session-id");
  if (!id) throw new Error("Session ID missing");
  await fetch(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
    accept: "application/json, text/event-stream", "mcp-session-id": id, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  return id;
}

async function call(sessionId: string, name: string, args: Record<string, unknown> = {}) {
  const result = await rpc("tools/call", { name, arguments: args }, sessionId);
  const data = result.value.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  const json = data?.content?.map((item) => item.text).findLast((text) => text?.startsWith("{"));
  return { ...result, isError: data?.isError, data: json ? JSON.parse(json) as Record<string, unknown> : {} };
}

function placement(actionId: string, quantity = 2) {
  return { action_id: `place_${actionId}_${designId}`, components: [{ componentId: domain.componentId, quantity }] };
}

async function snapshot(target = designId) {
  const result = await domain.designer.getSchematicProjection(target);
  if (!result) throw new Error("Missing real projection");
  return result;
}

async function disconnect(sessionId: string) {
  return fetch(url, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}`, "mcp-session-id": sessionId,
    "mcp-protocol-version": "2025-06-18" } });
}

/** Selects a ChatGPT-like remote provider app-wide, then records any provider construction or off-host request. */
async function watchInference() {
  await domain.providers.updateProvider("openai", { enabled: true, apiKey: "sk-chatgpt-canary-0123456789abcdef", defaultModel: "gpt-5" });
  domain.settings.updateSettings({ defaultProviderId: "openai" });
  expect(domain.settings.getSettings().defaultProviderId).toBe("openai");
  const providerReads = spyOn(domain.providers, "getProvider");
  const clients = spyOn(ProviderClients, "buildAgentKitProviderClient");
  const original = globalThis.fetch;
  const outbound: string[] = [];
  const network = spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = input instanceof Request ? input.url : String(input);
    if (!target.startsWith(`http://127.0.0.1:${server.port}/`)) outbound.push(target);
    return original(input, init);
  });
  restoreInference = () => { providerReads.mockRestore(); clients.mockRestore(); network.mockRestore(); };
  return {
    assertNone() {
      expect(providerReads).toHaveBeenCalledTimes(0);
      expect(clients).toHaveBeenCalledTimes(0);
      expect(outbound).toEqual([]);
    },
  };
}

async function deleteDesign(target: string) {
  await createDesignerStore({ ...domain.ctx, moduleId: "designer", db: createModuleDb("designer") }).deleteDesign(target);
}

import { readOpclibFromPath } from "../wt-s9/src/modules/library/backend/sync/opclib-reader";
import { importOpclib } from "../wt-s9/src/modules/library/backend/sync/opclib-importer";
const W="/tmp/claude-0/s/134865944038/scratchpad/wt-s9";
async function core(){ const pkg=await readOpclibFromPath(W+"/resources/core-library/openpcb-core-library-0.1.0-beta.1.opclib"); await importOpclib({...domain.ctx,moduleId:"library",db:createModuleDb("library")} as any,pkg,{installOrigin:"bundled"} as any); }
const J=(l:string,x:unknown,n=2500)=>console.log("@@",l,JSON.stringify(x)?.slice(0,n));
async function approve(id:string){ const a=await proposals.approve({proposalId:id,actor:"user"}); return proposals.apply({proposalId:id,operationId:`user:${id}`,authorize:()=>true} as any).catch(e=>({err:String(e)})); }
const ID={u:"openpcb.core.ic.ne555-soic-8",led:"openpcb.core.opto.led",r:"openpcb.core.passive.resistor",c:"openpcb.core.passive.capacitor",j:"openpcb.core.connector.pin-header-1x02-2-54mm",reg:"openpcb.core.ic.ams1117-3v3-sot-223",lm:"openpcb.core.ic.lm358",q:"openpcb.core.transistor.npn-sot-23-ebc"} as any;
type W=[string,string];
async function build(s:string,name:string,parts:string[],wires:W[],per=40,placeIn?:string,pos?:(i:number)=>any){
  let d=placeIn; if(!d){const c=await call(s,"designer_create_design",{name,action_id:`create_${name}_1`}); d=String(c.data.designId);} await call(s,"designer_use_design",{designId:d});
  const before=new Set(((await call(s,"designer_get_schematic_connectivity")).data as any).parts.map((p:any)=>p.reference));
  let i2=0; for(let q=0;q<parts.length;q+=20){let i=q;const p=await call(s,"designer_propose_schematic_edits",{action_id:`place_${name}${i}_${d}`,title:"t",summary:"s",parts:parts.slice(i,i+20).map(k=>({componentId:ID[k]??k,value:k,...(pos?{positionNm:pos(i++)}:{})}))}); if(p.data.status!=="ok") J("place!",p.data,600);}
  const all=(await snapshot(d)).parts.filter(p=>!before.has(p.reference)).map(p=>p.reference);
  // wires reference parts by index: "0.1"
  const m=(e:string)=>/^\d+\./.test(e)?all[Number(e.split(".")[0])]+"."+e.split(".")[1]:/^=/.test(e)?e.slice(1):{net:e};
  const st:any[]=[];
  for(let i=0;i<wires.length;i+=per){const w=await call(s,"designer_propose_schematic_wires",{action_id:`wire_${name}${i}_${d}`,title:"t",summary:"s",wires:wires.slice(i,i+per).map(([a,b])=>({source:m(a),target:m(b)}))}); st.push([w.data.status,w.data.appliedCount,w.data.errorMessage,...(w.data.warnings as any[]??[])]);}
  J(name+" wire",st,900);
  // expected partition via union-find
  const P=await snapshot(d); const pinName=new Map<string,string>(); for(const p of P.parts) for(const q of p.pins) pinName.set(q.id,p.reference+"."+q.number);
  const uf=new Map<string,string>(); const f=(x:string):string=>{ if(!uf.has(x))uf.set(x,x); return uf.get(x)===x?x:f(uf.get(x)!)}; for(const [a,b] of wires){const x=m(a),y=m(b); const k=(z:any)=>typeof z==="string"?z:"net:"+z.net; uf.set(f(k(x)),f(k(y)));}
  const groups=new Map<string,string[]>(); for(const k of [...uf.keys()]) if(!k.startsWith("net:")){const r=f(k); groups.set(r,[...(groups.get(r)??[]),k]);}
  const exp=[...groups.values()].map(g=>g.sort().join(",")).sort(); const act=P.nets.map(n=>n.pinIds.map(i=>pinName.get(i)).filter(Boolean).sort().join(",")).filter(Boolean).sort();
  const refs=new Set(all); J(name+" "+(JSON.stringify(exp)===JSON.stringify(act)?"NETS OK":"NETS WRONG"),placeIn?{exp,act}:{missing:exp.filter(e=>!act.includes(e)),got:act.filter(a=>!exp.includes(a))},2500);
  return {d,all};
}
const T555:W[]=[["0.1","+5V"],["0.2","GND"],["1.8","+5V"],["1.4","+5V"],["1.1","GND"],["2.1","+5V"],["2.2","1.7"],["1.7","3.1"],["3.2","1.6"],["1.6","1.2"],["1.2","6.1"],["6.2","GND"],["1.5","7.1"],["7.2","GND"],["1.3","4.1"],["4.2","5.2"],["5.1","GND"],["8.1","+5V"],["8.2","GND"]];
const P555=["j","u","r","r","r","led","c","c","c"];

const G=1270000; const grid=(i:number)=>({x:(i%5)*60*G,y:Math.floor(i/5)*60*G});
const LEDp=["j","r","led"]; const LEDpp:W[]=[["0.1","1.1"],["1.2","2.2"],["2.1","0.2"]];
const LEDnn:W[]=[["0.1","+5V"],["1.1","+5V"],["1.2","LED_A"],["2.2","LED_A"],["2.1","GND"],["0.2","GND"]];
// every connection as a named net
function named(ws:W[]):W[]{ const uf=new Map<string,string>(); const f=(x:string):string=>{if(!uf.has(x))uf.set(x,x);return uf.get(x)===x?x:f(uf.get(x)!)}; for(const [a,b] of ws) uf.set(f(a),f(b)); const nm=new Map<string,string>(); for(const k of uf.keys()) if(!/^\d+\./.test(k)) nm.set(f(k),k); let n=0; const out:W[]=[]; for(const k of uf.keys()) if(/^\d+\./.test(k)){ const r=f(k); if(!nm.has(r)) nm.set(r,"N"+(++n)); out.push([k,nm.get(r)!]); } return out; }
const MIX=(ws:W[])=>ws;
const cases:[string,string[],W[],any][]=[["LED pin2pin",LEDp,LEDpp,undefined],["LED named",LEDp,LEDnn,undefined],["LED pin2pin grid",LEDp,LEDpp,grid],["LED named grid",LEDp,LEDnn,grid],
 ["555 pin2pin",P555,T555,undefined],["555 named",P555,named(T555),undefined],["555 pin2pin grid",P555,T555,grid],["555 named grid",P555,named(T555),grid]];
const only=process.env.CASE!; const N=Number(process.env.N??6);
test("rate", async()=>{ await core(); const orig=console.log; const s=await initialize();
 for(const [n,p,w,g] of cases){ if(!n.startsWith(only)) continue; let ok=0; const st:string[]=[]; for(let k=0;k<N;k++){ const lines:string[]=[]; console.log=(...a:any[])=>{lines.push(a.join(" "))}; await build(s,"X"+n.replace(/\W/g,"")+k,p,w,40,undefined,g); console.log=orig; const l=lines.join("\n"); if(l.includes("NETS OK")) ok++; st.push(/wire \[\["(\w+)"/.exec(l)?.[1]??"?"); } orig("@@RATE",n,ok+"/"+N,st.join(",")); } }, 170000);
