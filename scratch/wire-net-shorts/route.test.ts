import { test } from "bun:test"; import { start, build, LED } from "./lib";
// which step joins: plain create_wire, and the arrange, on clean master
test("where", async () => { const dom = await start(); const N = 12; const want = ["0.1=1.1","1.2=2.2","0.2=2.1"].sort().join("|");
  const spots: [string, any][] = [["45 mm grid", undefined], ["76 mm row", (i: number) => ({ x: i * 76200000, y: 0 })], ["76 mm, resistor above", (i: number) => [{x:0,y:0},{x:76200000,y:76200000},{x:152400000,y:0}][i]]];
  for (const [n, pos] of spots) { let c = 0, a = 0, ok = 0; for (let k = 0; k < N; k++) { const b = await build(dom, "led", LED, pos); if (b.nets().join("|") !== want) c++; const r = await b.run({ type: "auto_arrange_schematic" }); if (r.ok) ok++; if (b.nets().join("|") !== want) a++; } console.log("@@", n, "joined after create_wire", c + "/" + N, "after arrange", a + "/" + N, "arrange ok", ok); }
  await dom.close(); }, 100000);
