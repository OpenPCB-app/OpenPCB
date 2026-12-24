/**
 * Read an Excellon drill file back: every hit and every slot with the tool
 * that cuts it, in mm. Reads what OpenPCB writes (`METRIC`, `G85` slots) and
 * what KiCad writes (`INCH`, slots routed between `M15` and `M16`).
 */
export interface ExcellonHit {
  aMm: { x: number; y: number };
  /** The other end of a slot; null for a round hole. */
  bMm: { x: number; y: number } | null;
  diameterMm: number;
}

const POINT = String.raw`X(-?[\d.]+)Y(-?[\d.]+)`;
const HIT = new RegExp(`^${POINT}(?:G85${POINT})?$`);
const ROUTE = new RegExp(`^G0([01])${POINT}$`);

export function parseExcellon(text: string): ExcellonHit[] {
  const out: ExcellonHit[] = [];
  const tools = new Map<string, number>();
  let tool = "";
  let unitMm: number | null = null;
  let routeStart: ExcellonHit["aMm"] | null = null;
  const point = (x: string, y: string) => {
    if (unitMm === null) throw new Error("drill file without a unit");
    if (!x.includes(".") || !y.includes("."))
      throw new Error(`coordinate without a decimal point: X${x}Y${y}`);
    return { x: Number(x) * unitMm, y: Number(y) * unitMm };
  };
  const push = (aMm: ExcellonHit["aMm"], bMm: ExcellonHit["bMm"]) => {
    const size = tools.get(tool);
    if (size === undefined) throw new Error(`tool ${tool || "?"} is not defined`);
    out.push({ aMm, bMm, diameterMm: size * unitMm! });
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^(METRIC|INCH)\b/.test(line)) {
      unitMm = line.startsWith("INCH") ? 25.4 : 1;
      continue;
    }
    const definition = /^T(\d+)C([\d.]+)$/.exec(line);
    if (definition) {
      tools.set(definition[1]!, Number(definition[2]));
      continue;
    }
    const selected = /^T(\d+)$/.exec(line);
    if (selected) {
      tool = selected[1]!;
      continue;
    }
    const route = ROUTE.exec(line);
    if (route) {
      const at = point(route[2]!, route[3]!);
      if (route[1] === "1") {
        if (!routeStart) throw new Error(`slot without a start: ${line}`);
        push(routeStart, at);
      }
      routeStart = at;
      continue;
    }
    const hit = HIT.exec(line);
    if (hit) {
      push(
        point(hit[1]!, hit[2]!),
        hit[3] === undefined ? null : point(hit[3], hit[4]!),
      );
    } else if (/^[XYG]\S*[XY]/.test(line)) {
      throw new Error(`unreadable drill line: ${line}`);
    }
  }
  return out;
}
