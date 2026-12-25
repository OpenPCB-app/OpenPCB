/** Boards full of copper zones, and small edits of them, from a seed. */
import type {
  DesignerPcbProjection,
  PcbCopperLayerId,
  PcbPointMm,
  PcbZone,
} from "../../../../sdks/designer";
import { randomBoard } from "./autoroute-fixtures";
import { freeHole, freePad, trace, via } from "./drc-fixtures";
import { boardZoneRow, keepoutRow, polygonZoneRow } from "./pcb-zone-fixtures";

export type Random = () => number;

export function seeded(seed: number): Random {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LAYERS: PcbCopperLayerId[] = ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"];

export function zonedBoard(
  seed: number,
  size: { parts: number; widthMm: number; heightMm: number },
): DesignerPcbProjection {
  const random = seeded(seed * 104_729);
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)]!;
  const spot = (): [number, number] => [
    (random() - 0.5) * (size.widthMm - 3),
    (random() - 0.5) * (size.heightMm - 3),
  ];
  const at = (): PcbPointMm => {
    const [x, y] = spot();
    return { x, y };
  };
  const base = randomBoard(seed, { ...size, qfps: 1, backShare: 0.3 });
  const nets = Object.keys(base.netNames);
  const net = (): string | null => (random() < 0.1 ? null : pick(nets));
  const polygon = (reachMm: number): PcbPointMm[] => {
    const { x, y } = at();
    const corners = 3 + Math.floor(random() * 5);
    return Array.from({ length: corners }, (_, i) => {
      const angle = ((i + random() * 0.8) * 2 * Math.PI) / corners;
      const reach = reachMm * (0.4 + random() * 0.6);
      return { x: x + reach * Math.cos(angle), y: y + reach * Math.sin(angle) };
    });
  };
  const settings = (): Partial<PcbZone> => ({
    padConnection: pick(["solid", "thermal", "thruHoleThermal", "none"]),
    ...(random() < 0.4 ? { clearanceMm: 0.15 + random() * 0.3 } : {}),
    ...(random() < 0.4 ? { minWidthMm: 0.15 + random() * 0.3 } : {}),
    ...(random() < 0.3
      ? { thermal: { gapMm: 0.2 + random() * 0.3, spokeWidthMm: 0.25 + random() * 0.3 } }
      : {}),
    ...(random() < 0.5
      ? { islandRemoval: pick(["always", "never", { minAreaMm2: random() * 4 }]) }
      : {}),
    priority: Math.floor(random() * 3),
  });
  return {
    ...base,
    board: { ...base.board, layerCount: 4 },
    traces: Array.from({ length: size.parts }, (_, i) => {
      const [x, y] = spot();
      const across = (random() - 0.5) * 12;
      return trace(
        `t${i}`,
        net(),
        [[x, y], [x + across, y], [x + across + 2, y + 2]],
        { layer: pick(LAYERS), widthMm: 0.15 + random() * 0.4 },
      );
    }),
    vias: Array.from({ length: Math.ceil(size.parts / 2) }, (_, i) =>
      via(`v${i}`, { netId: net(), center: at(), diameterMm: 0.6, drillMm: 0.3 }),
    ),
    freeHoles: [freeHole("h1", at(), 2.2), freeHole("h2", at(), 3.2)],
    freePads: [
      freePad("p1", { center: at(), netId: net(), rotationDeg: random() * 90 }),
      freePad("p2", { center: at(), netId: net(), padType: "std", shape: "circle", drillMm: 0.6 }),
    ],
    zones: [
      ...LAYERS.map((layer) => boardZoneRow(layer, "GND", settings())),
      ...Array.from({ length: 4 }, (_, i) =>
        polygonZoneRow(`z${i}`, pick(LAYERS), net(), polygon(8), settings()),
      ),
    ],
    keepouts: [keepoutRow("k1", [pick(LAYERS)], polygon(3))],
  };
}

/** One edit as a user makes it: a part, a track, a via, a hole, a zone or a rule. */
export function edited(
  board: DesignerPcbProjection,
  random: Random,
): DesignerPcbProjection {
  const shift = (): number => Math.round((random() - 0.5) * 4e6) / 1e6;
  const moved = ({ x, y }: PcbPointMm): PcbPointMm => ({
    x: x + shift(),
    y: y + shift(),
  });
  const change = <T>(items: readonly T[], next: (item: T) => T): T[] => {
    const at = Math.floor(random() * items.length);
    return items.map((item, i) => (i === at ? next(item) : item));
  };
  switch (Math.floor(random() * 7)) {
    case 0:
      return {
        ...board,
        placements: change(board.placements, (part) => ({
          ...part,
          positionMm: moved(part.positionMm),
        })),
      };
    case 1:
      return {
        ...board,
        traces: change(board.traces, (track) => ({
          ...track,
          widthMm: track.widthMm + 0.05,
        })),
      };
    case 2:
      return {
        ...board,
        traces: change(board.traces, (track) => ({ ...track, netId: "GND" })),
      };
    case 3:
      return {
        ...board,
        vias: change(board.vias, (one) => ({
          ...one,
          centerMm: moved(one.centerMm),
        })),
      };
    case 4:
      return {
        ...board,
        freeHoles: change(board.freeHoles, (hole) => ({
          ...hole,
          drillMm: hole.drillMm + 0.1,
        })),
      };
    case 5:
      return {
        ...board,
        zones: change(board.zones, (zone) => ({
          ...zone,
          clearanceMm: 0.2 + random() * 0.3,
        })),
      };
    default: {
      const next = structuredClone(board);
      next.board.designRules.clearance.copperToBoardEdgeMm += 0.05;
      return next;
    }
  }
}
