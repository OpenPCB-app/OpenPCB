/**
 * An independent reading of a `.kicad_pcb`, for checking the project importer.
 * It shares no code with the importer: own tokenizer, own transform.
 *
 * KiCad board files are Y-down. A footprint child's position is relative to the
 * footprint and unrotated (a back-side footprint is stored already flipped); a
 * pad's angle is absolute. So for both sides:
 *   world = at + RotatePoint(child, θ) + RotatePoint(drill offset, α)
 * with `RotatePoint(x, y, a) = (x cos a + y sin a, −x sin a + y cos a)`.
 * OpenPCB is Y-up, so the expected y is the negated KiCad y.
 */

export type Node = Array<string | number | Node>;
export interface Pt {
  x: number;
  y: number;
}

export interface OraclePad {
  key: string;
  reference: string;
  number: string;
  /** Y-up world position of the copper centre. */
  at: Pt;
  /** Absolute angle, counter-clockwise. */
  angleDeg: number;
  size: [number, number];
  shape: string;
  drilled: boolean;
  layers: string[];
  net: string | null;
}

export interface OracleFootprint {
  reference: string;
  libId: string;
  back: boolean;
  angleDeg: number;
  pads: OraclePad[];
}

export function readSexpr(text: string): Node {
  const stack: Node[] = [[]];
  const token = /"((?:[^"\\]|\\.)*)"|([()])|([^\s()"]+)/g;
  for (const m of text.matchAll(token)) {
    const top = stack[stack.length - 1]!;
    if (m[2] === "(") {
      const next: Node = [];
      top.push(next);
      stack.push(next);
    } else if (m[2] === ")") stack.pop();
    else if (m[1] !== undefined) top.push(m[1].replace(/\\(.)/g, "$1"));
    else top.push(Number.isNaN(Number(m[3])) ? m[3]! : Number(m[3]));
  }
  return stack[0]![0] as Node;
}

export function nodes(parent: Node, tag: string): Node[] {
  return parent.filter((c): c is Node => Array.isArray(c) && c[0] === tag);
}

export function values(parent: Node, tag: string): Node {
  return nodes(parent, tag)[0]?.slice(1) ?? [];
}

function rotatePoint(p: Pt, deg: number): Pt {
  const a = (deg * Math.PI) / 180;
  return {
    x: p.x * Math.cos(a) + p.y * Math.sin(a),
    y: -p.x * Math.sin(a) + p.y * Math.cos(a),
  };
}

export function yUp(tag: Node): Pt {
  return { x: Number(tag[0]), y: -Number(tag[1]) };
}

export function readFootprints(board: Node): OracleFootprint[] {
  return nodes(board, "footprint").map((fp) => {
    const [ax, ay, theta = 0] = values(fp, "at").map(Number);
    const reference = String(
      nodes(fp, "property").find((p) => p[1] === "Reference")![2],
    );
    return {
      reference,
      libId: String(fp[1]),
      back: values(fp, "layer")[0] === "B.Cu",
      angleDeg: theta,
      pads: nodes(fp, "pad").flatMap((pad, i) => {
        const [px, py, alpha = 0] = values(pad, "at").map(Number);
        const layers = values(pad, "layers").map(String);
        const drill = nodes(pad, "drill")[0];
        // Paste-only and mask-only windows are not pads: no copper, no hole.
        if (!drill && !layers.some((l) => l.endsWith(".Cu"))) return [];
        const [ox = 0, oy = 0] = drill ? values(drill, "offset").map(Number) : [];
        const local = rotatePoint({ x: px!, y: py! }, theta);
        const offset = rotatePoint({ x: ox, y: oy }, alpha);
        const [w, h] = values(pad, "size").map(Number);
        const net = values(pad, "net");
        return [
          {
            key: `${reference}|${String(pad[1])}|${i}`,
            reference,
            number: String(pad[1]),
            at: { x: ax! + local.x + offset.x, y: -(ay! + local.y + offset.y) },
            angleDeg: alpha,
            size: [w!, h!] as [number, number],
            shape: String(pad[3]),
            drilled: drill !== undefined,
            layers,
            net: String(net[net.length - 1] ?? "") || null,
          },
        ];
      }),
    };
  });
}

/** Groups of two or more keys that share a value, in a comparable form. */
export function partition(entries: Iterable<[string, string | null]>): string[] {
  const groups = new Map<string, string[]>();
  for (const [key, value] of entries) {
    if (value === null) continue;
    groups.set(value, [...(groups.get(value) ?? []), key]);
  }
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => g.sort().join(" "))
    .sort();
}
