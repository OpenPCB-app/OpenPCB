/** Boards for the autorouter suites, and the one check every result must pass. */
import { expect } from "bun:test";
import type {
  DesignerPcbProjection,
  PcbBoardSettings,
  PcbPlacedPart,
  PcbPointMm,
  RatsnestEndpoint,
} from "../../../../sdks/designer";
import { buildDrcContext } from "../../../../shared/drc/drc-context";
import { runDrc } from "../../../../shared/drc/drc-engine";
import {
  planRoutes,
  type AutorouteHooks,
  type AutorouteRequest,
  type AutorouteResult,
} from "../../../../shared/pcb-routing/autoroute";
import type { FootprintRenderSourcePad } from "../../../../shared/rendering/types";
import {
  board,
  boardWithRules,
  pad,
  placement,
  projection,
} from "./drc-fixtures";
import { boardZoneRow } from "./pcb-zone-fixtures";

export const ALL: AutorouteRequest = { connections: { kind: "all" } };

export function pin(placementId: string, padNumber = "1"): RatsnestEndpoint {
  return { kind: "pad", placementId, padNumber };
}

export function rectOutline(
  widthMm: number,
  heightMm: number,
): PcbBoardSettings["outline"] {
  return { kind: "rect", widthMm, heightMm, centerMm: { x: 0, y: 0 } };
}

/** One 1 x 1 mm SMD pad per entry; `net` is also the net's id. */
export function pads(
  entries: Array<{
    id: string;
    net: string;
    at: [number, number];
    b?: boolean;
  }>,
): Pick<DesignerPcbProjection, "placements" | "padNets" | "netNames"> {
  return {
    placements: entries.map(({ id, at, b }) =>
      placement(id, {
        positionMm: { x: at[0], y: at[1] },
        layer: b ? "B.Cu" : "F.Cu",
        pads: [pad("1", { x: 0, y: 0 }, 1, 1, { layer: "F.Cu" })],
      }),
    ),
    padNets: Object.fromEntries(entries.map((e) => [`${e.id}|1`, e.net])),
    netNames: Object.fromEntries(entries.map((e) => [e.net, e.net])),
  };
}

export function applied(
  before: DesignerPcbProjection,
  result: AutorouteResult,
): DesignerPcbProjection {
  const gone = new Set([...result.removedTraceIds, ...result.removedViaIds]);
  return {
    ...before,
    traces: [...before.traces.filter((t) => !gone.has(t.id)), ...result.traces],
    vias: [...before.vias.filter((v) => !gone.has(v.id)), ...result.vias],
  };
}

/** Error-severity findings by code, without the open connections. */
function errors(board: DesignerPcbProjection): Map<string, number> {
  const count = new Map<string, number>();
  for (const v of runDrc(board).violations) {
    if (v.severity !== "error" || v.code === "UNCONNECTED_NET") continue;
    count.set(v.code, (count.get(v.code) ?? 0) + 1);
  }
  return count;
}

/** Pin → the piece of copper it is on. */
function pieces(board: DesignerPcbProjection): Map<string, number> {
  const ctx = buildDrcContext(board);
  const { componentOf } = ctx.connectivity();
  const out = new Map<string, number>();
  for (const item of ctx.copperItems()) {
    if (item.kind !== "pad" || item.anchor.kind !== "pad") continue;
    const key = `${item.anchor.placementId}|${item.anchor.padNumber}`;
    if (!out.has(key)) out.set(key, componentOf.get(item.key)!);
  }
  return out;
}

/** Pins that were joined and are not any more. */
function parted(
  before: DesignerPcbProjection,
  after: DesignerPcbProjection,
): string[] {
  const now = pieces(after);
  const first = new Map<number, string>();
  const out: string[] = [];
  for (const [key, piece] of pieces(before)) {
    const other = first.get(piece);
    if (other === undefined) first.set(piece, key);
    else if (now.get(other) !== now.get(key)) out.push(`${other} - ${key}`);
  }
  return out;
}

/**
 * The full DRC finds no error that the board did not have before, and no two
 * pins lost each other.
 */
export function expectClean(
  before: DesignerPcbProjection,
  result: AutorouteResult,
): void {
  const old = errors(before);
  const added = [...errors(applied(before, result))].filter(
    ([code, n]) => n > (old.get(code) ?? 0),
  );
  expect(added).toEqual([]);
  expect(parted(before, applied(before, result))).toEqual([]);
}

/** Runs the router; whatever it returns has to pass the full DRC. */
export function route(
  before: DesignerPcbProjection,
  request: AutorouteRequest = ALL,
  hooks?: AutorouteHooks,
): AutorouteResult {
  const result = planRoutes(before, request, hooks);
  expectClean(before, result);
  return result;
}

/** Everything of a result that must not depend on the clock. */
export function timeless(result: AutorouteResult): AutorouteResult {
  return { ...result, statistics: { ...result.statistics, elapsedMs: 0 } };
}

/**
 * 50 parts, 232 pads, 80 x 60 mm, two layers: four 0.8 mm QFP-32, two 8-pin
 * headers, 44 resistors. 90 connections besides GND, on nets n1, n2, ….
 */
export function benchBoard(seed: number): DesignerPcbProjection {
  let state = seed >>> 0;
  const random = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const smd = (
    n: number,
    x: number,
    y: number,
    w: number,
    h: number,
  ): FootprintRenderSourcePad =>
    pad(String(n), { x, y }, w, h, { layer: "F.Cu" });
  const qfp = Array.from({ length: 32 }, (_, i) => {
    const along = -2.8 + (i % 8) * 0.8;
    if (i < 8) return smd(i + 1, -4.2, -along, 1.5, 0.5);
    if (i < 16) return smd(i + 1, along, -4.2, 0.5, 1.5);
    if (i < 24) return smd(i + 1, 4.2, along, 1.5, 0.5);
    return smd(i + 1, -along, 4.2, 0.5, 1.5);
  });
  const resistor = [smd(1, -0.8, 0, 0.8, 0.95), smd(2, 0.8, 0, 0.8, 0.95)];
  const header = Array.from({ length: 8 }, (_, i) =>
    pad(String(i + 1), { x: 0, y: 8.89 - i * 2.54 }, 1.7, 1.7, {
      shape: "circle",
      drillDiameterMm: 1,
    }),
  );
  const chips: PcbPointMm[] = [
    { x: -18, y: 13 },
    { x: 18, y: 13 },
    { x: -18, y: -13 },
    { x: 18, y: -13 },
  ];
  const tenth = (v: number): number => Math.round(v * 10) / 10;
  const placements: PcbPlacedPart[] = [
    ...chips.map((positionMm, i) =>
      placement(`U${i + 1}`, { positionMm, pads: qfp }),
    ),
    placement("J1", { positionMm: { x: -36, y: 0 }, pads: header }),
    placement("J2", { positionMm: { x: 36, y: 0 }, pads: header }),
    ...chips.flatMap(({ x, y }, i) =>
      Array.from({ length: 11 }, (_, k) => {
        const angle = (k / 11) * Math.PI * 2;
        return placement(`R${i * 11 + k + 1}`, {
          positionMm: {
            x: tenth(x + 10 * Math.cos(angle)),
            y: tenth(y + 9 * Math.sin(angle)),
          },
          rotationDeg: k % 2 ? 90 : 0,
          pads: resistor,
        });
      }),
    ),
  ];

  const all = placements.flatMap((part) =>
    part.footprint!.preview!.pads.map((p) => {
      const turned = part.rotationDeg === 90;
      return {
        key: `${part.id}|${p.number}`,
        ref: part.id,
        x: part.positionMm.x + (turned ? -p.centerMm.y : p.centerMm.x),
        y: part.positionMm.y + (turned ? p.centerMm.x : p.centerMm.y),
      };
    }),
  );
  type Pin = (typeof all)[number];
  const padNets: Record<string, string> = {};
  let nets = 0;
  const join = (...pins: Pin[]): void => {
    nets += 1;
    for (const p of pins) padNets[p.key] = `n${nets}`;
  };
  const chipPins = (keep: (p: Pin) => boolean = () => true): Pin[] =>
    all.filter((p) => p.ref.startsWith("U") && !padNets[p.key] && keep(p));
  const any = (pins: Pin[]): Pin => pins[Math.floor(random() * pins.length)]!;
  for (const a of all) {
    if (!a.ref.startsWith("R") || !a.key.endsWith("|1")) continue;
    const far = (p: Pin): number => Math.hypot(p.x - a.x, p.y - a.y);
    join(a, chipPins().sort((p, q) => far(p) - far(q))[0]!);
  }
  for (const a of all.filter((p) => p.ref.startsWith("J")).slice(0, 14)) {
    join(a, any(chipPins((p) => Math.sign(p.x) === Math.sign(a.x))));
  }
  for (let i = 0; i < 24; i += 1) {
    const a = any(chipPins());
    const b = any(chipPins((p) => p.ref !== a.ref));
    if (i % 3 !== 0) join(a, b);
    else join(a, b, any(chipPins((p) => p.ref !== a.ref && p !== b)));
  }
  for (const p of all) padNets[p.key] ??= "GND";
  return projection({
    board: board({ outline: rectOutline(80, 60) }),
    placements,
    padNets,
    netNames: Object.fromEntries(Object.values(padNets).map((id) => [id, id])),
  });
}

/**
 * Parts thrown at random on a board with 0.15 mm rules: QFP-48 with 0.5 mm
 * pitch, headers, SO-8, SOT-23 and 0603, on both sides; about a fifth of the
 * pads on GND, some on no net, the rest on nets N1, N2, … of 2 to 5 pins.
 */
export function randomBoard(
  seed: number,
  size: {
    parts: number;
    widthMm: number;
    heightMm: number;
    qfps: number;
    backShare: number;
  },
): DesignerPcbProjection {
  let state = (seed * 7919 + 13) | 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const smd = (
    n: number,
    x: number,
    y: number,
    w: number,
    h: number,
    more: Partial<FootprintRenderSourcePad> = {},
  ): FootprintRenderSourcePad =>
    pad(String(n), { x, y }, w, h, { layer: "F.Cu", ...more });
  const qfp48 = Array.from({ length: 48 }, (_, i) => {
    const along = -2.75 + (i % 12) * 0.5;
    if (i < 12) return smd(i + 1, -4.15, -along, 1.4, 0.28);
    if (i < 24) return smd(i + 1, along, -4.15, 0.28, 1.4);
    if (i < 36) return smd(i + 1, 4.15, along, 1.4, 0.28);
    return smd(i + 1, -along, 4.15, 0.28, 1.4);
  });
  const round = { shape: "roundrect" as const, roundrectRatio: 0.25 };
  const r0603 = [
    smd(1, -0.8, 0, 0.8, 0.95, round),
    smd(2, 0.8, 0, 0.8, 0.95, round),
  ];
  const sot23 = [
    smd(1, -0.95, -1, 0.6, 0.9),
    smd(2, 0.95, -1, 0.6, 0.9),
    smd(3, 0, 1, 0.6, 0.9),
  ];
  const so8 = Array.from({ length: 8 }, (_, i) =>
    i < 4
      ? smd(i + 1, -2.7, 1.905 - i * 1.27, 1.55, 0.6)
      : smd(i + 1, 2.7, -1.905 + (i - 4) * 1.27, 1.55, 0.6),
  );
  const header = (n: number): FootprintRenderSourcePad[] =>
    Array.from({ length: n }, (_, i) =>
      pad(String(i + 1), { x: 0, y: (n - 1) * 1.27 - i * 2.54 }, 1.7, 1.7, {
        shape: i === 0 ? "rect" : "circle",
        drillDiameterMm: 1,
      }),
    );
  const headers = Math.ceil(size.parts / 12);
  const parts = Array.from(
    { length: size.parts },
    (_, i): [string, FootprintRenderSourcePad[]] => {
      if (i < size.qfps) return ["U", qfp48];
      if (i < size.qfps + headers) {
        return ["J", header(4 + Math.floor(random() * 5))];
      }
      if (i % 9 === 4) return ["S", so8];
      if (i % 7 === 3) return ["Q", sot23];
      return ["R", r0603];
    },
  );

  type Pin = { key: string; part: string; x: number; y: number };
  const placements: PcbPlacedPart[] = [];
  const pins: Pin[] = [];
  const taken: Array<Pin & { hx: number; hy: number; back: boolean }> = [];
  parts.forEach(([kind, padList], i) => {
    const part = `${kind}${i + 1}`;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const back = random() < size.backShare && kind !== "J";
      const turn = Math.floor(random() * 4) * 90;
      const reach = (axis: "x" | "y"): number =>
        0.6 +
        Math.max(
          ...padList.map(
            (p) =>
              Math.abs(p.centerMm[axis]) +
              (axis === "x" ? p.widthMm : p.heightMm) / 2,
          ),
        );
      const across = turn % 180 === 90;
      const hx = reach(across ? "y" : "x");
      const hy = reach(across ? "x" : "y");
      const spot = (sideMm: number, half: number): number =>
        Math.round((random() - 0.5) * (sideMm - 2 * half - 1.6) * 100) / 100;
      const x = spot(size.widthMm, hx);
      const y = spot(size.heightMm, hy);
      const through = kind === "J";
      const hits = taken.some(
        (t) =>
          (through || t.part.startsWith("J") || t.back === back) &&
          Math.abs(t.x - x) < t.hx + hx &&
          Math.abs(t.y - y) < t.hy + hy,
      );
      if (hits) continue;
      taken.push({ key: "", part, x, y, hx, hy, back });
      placements.push(
        placement(part, {
          positionMm: { x, y },
          rotationDeg: turn,
          layer: back ? "B.Cu" : "F.Cu",
          pads: padList,
        }),
      );
      for (const p of padList) {
        pins.push({ key: `${part}|${p.number}`, part, x, y });
      }
      break;
    }
  });

  const padNets: Record<string, string> = {};
  const free = new Set(pins);
  for (const p of pins) {
    const dice = random();
    if (dice < 0.18) padNets[p.key] = "GND";
    if (dice < 0.3) free.delete(p);
  }
  const near = (from: Pin): Pin | undefined => {
    const far = (p: Pin): number => Math.hypot(p.x - from.x, p.y - from.y);
    const others = [...free]
      .filter((p) => p.part !== from.part)
      .sort((a, b) => far(a) - far(b));
    if (others.length === 0) return undefined;
    const at = Math.floor(random() * random() * others.length * 0.5);
    return others[Math.min(others.length - 1, at)];
  };
  let nets = 0;
  while (free.size > 1) {
    const first = [...free][0]!;
    free.delete(first);
    const count = random() < 0.7 ? 2 : random() < 0.7 ? 3 : 5;
    const group = [first];
    while (group.length < count) {
      const next = near(first);
      if (!next) break;
      free.delete(next);
      group.push(next);
    }
    if (group.length < 2) continue;
    nets += 1;
    for (const p of group) padNets[p.key] = `N${nets}`;
  }
  return projection({
    board: boardWithRules({
      outline: rectOutline(size.widthMm, size.heightMm),
      clearance: {
        traceToTraceMm: 0.15,
        traceToPadMm: 0.15,
        padToPadMm: 0.15,
        traceToViaMm: 0.15,
        viaToViaMm: 0.2,
        copperToBoardEdgeMm: 0.3,
      },
      minimums: {
        traceWidthMm: 0.15,
        drillSizeMm: 0.3,
        annularRingMm: 0.13,
        viaDiameterMm: 0.6,
        viaDrillMm: 0.3,
      },
      netClasses: [
        {
          ...board().netClasses[0]!,
          traceWidthMm: 0.15,
          clearanceMm: 0.15,
          viaDiameterMm: 0.6,
          viaDrillMm: 0.3,
        },
      ],
    }),
    placements,
    padNets,
    netNames: Object.fromEntries(Object.values(padNets).map((id) => [id, id])),
  });
}

/**
 * 25 parts with a 0.5 mm QFP-48, 40 x 32 mm, four layers: ground fills In1.Cu,
 * a supply that every sixth net became fills In2.Cu, and every fifth of the
 * other nets has tracks of `wideMm`.
 */
export function planeBoard(
  seed: number,
  wideMm: number,
): DesignerPcbProjection {
  const before = randomBoard(seed, {
    parts: 25,
    widthMm: 40,
    heightMm: 32,
    qfps: 1,
    backShare: 0.3,
  });
  const { padNets, netNames } = before;
  const nets = [...new Set(Object.values(padNets!))].filter((n) => n !== "GND");
  const supply = new Set(nets.filter((_, i) => i % 6 === 0));
  for (const [pin, net] of Object.entries(padNets!)) {
    if (supply.has(net)) padNets![pin] = "PWR";
  }
  netNames.PWR = "PWR";
  const settings = before.board;
  settings.layerCount = 4;
  settings.netClasses.push({
    ...settings.netClasses[0]!,
    id: "power",
    name: "Power",
    traceWidthMm: wideMm,
  });
  settings.perNetClassAssignments = Object.fromEntries(
    nets
      .filter((n) => !supply.has(n))
      .filter((_, i) => i % 5 === 0)
      .map((n) => [n, "power"]),
  );
  before.zones = [boardZoneRow("In1.Cu", "GND"), boardZoneRow("In2.Cu", "PWR")];
  return before;
}
