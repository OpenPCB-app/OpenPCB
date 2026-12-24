/** Boards and schematics for the picture tests. Coordinates are mm. */
import type {
  DesignerPcbProjection,
  DesignerPlacedPart,
  DesignerPrimitive,
  DesignerSchematicProjection,
  DesignerWire,
  PcbPlacedPart,
  PcbTrace,
  PcbVia,
  RatsnestSegment,
} from "../../../../sdks/designer";
import type {
  FootprintRenderSourcePad,
  PreviewGraphic,
  PreviewLabel,
} from "../../../../shared/rendering/types";
import {
  board,
  MM,
  pad,
  placement,
  projection,
  ratsSeg,
  trace,
  via,
} from "./drc-fixtures";
import { ercPart, ercPin, ercProjection } from "./erc-fixtures";
import { boardZoneRow } from "./pcb-zone-fixtures";

/** A part with a silkscreen body outline and a silkscreen refdes. */
export function silkPart(
  reference: string,
  at: { x: number; y: number },
  body: { w: number; h: number },
  pads: FootprintRenderSourcePad[],
  opts: { layer?: PcbPlacedPart["layer"]; rotationDeg?: number } = {},
): PcbPlacedPart {
  const part = placement(reference, { positionMm: at, pads, ...opts });
  const { w, h } = body;
  const line = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
  ): PreviewGraphic => ({
    kind: "line",
    a: { x: ax, y: ay },
    b: { x: bx, y: by },
    strokeWidthMm: 0.12,
    layer: "F.SilkS",
  });
  return {
    ...part,
    mirrored: opts.layer === "B.Cu",
    footprint: {
      ...part.footprint,
      preview: {
        ...part.footprint.preview!,
        graphics: [
          line(-w / 2, h / 2, w / 2, h / 2),
          line(-w / 2, -h / 2, w / 2, -h / 2),
        ],
        labels: [
          {
            id: "ref",
            text: "REF**",
            at: { x: 0, y: h > 5 ? 0 : h / 2 + 0.7 },
            fontSizeMm: 0.8,
            rotationDeg: 0,
            anchorX: "center",
            anchorY: "middle",
            role: "reference",
            layer: "F.SilkS",
          },
        ],
      },
    },
  };
}

function quadPads(perSide: number, pitch: number, reach: number) {
  const pads: FootprintRenderSourcePad[] = [];
  const first = (-(perSide - 1) * pitch) / 2;
  const sides = [
    (t: number) => ({ x: -reach, y: -t, w: 1.4, h: 0.28 }),
    (t: number) => ({ x: t, y: -reach, w: 0.28, h: 1.4 }),
    (t: number) => ({ x: reach, y: t, w: 1.4, h: 0.28 }),
    (t: number) => ({ x: -t, y: reach, w: 0.28, h: 1.4 }),
  ];
  for (const side of sides) {
    for (let i = 0; i < perSide; i += 1) {
      const { x, y, w, h } = side(first + i * pitch);
      pads.push(pad(String(pads.length + 1), { x, y }, w, h));
    }
  }
  return pads;
}

/**
 * 100 parts on four layers: four 48-pin packages amid rows of two-pad parts,
 * a quarter of those on the back, planes on three layers, a tenth unrouted.
 */
export function denseBoard(): DesignerPcbProjection {
  const placements: PcbPlacedPart[] = [];
  const traces: PcbTrace[] = [];
  const vias: PcbVia[] = [];
  const ratsnest: RatsnestSegment[] = [];
  const padNets: Record<string, string> = {};
  const netNames: Record<string, string> = { gnd: "GND", vcc: "+3V3" };
  const twoPads = [
    pad("1", { x: -0.8, y: 0 }, 0.8, 0.9),
    pad("2", { x: 0.8, y: 0 }, 0.8, 0.9),
  ];
  for (const [i, x] of [-24, -8, 8, 24].entries()) {
    const id = `U${i + 1}`;
    placements.push(
      silkPart(id, { x, y: 0 }, { w: 7.2, h: 7.2 }, quadPads(12, 0.5, 4.2)),
    );
    for (let p = 1; p <= 48; p += 1) {
      padNets[`${id}|${p}`] = p % 12 === 0 ? "gnd" : `sig${i}-${p}`;
      netNames[`sig${i}-${p}`] = `SIG${i}_${p}`;
      // The pads of the lower and the upper side escape to staggered vias.
      const step = (p - 1) % 12;
      if (p <= 12 || (p > 24 && p <= 36)) continue;
      const down = p <= 24 ? -1 : 1;
      const px = x + down * -1 * (-2.75 + step * 0.5);
      const end = down * (6 + (step % 3) * 0.9);
      const netId = p % 12 === 0 ? "gnd" : `sig${i}-${p}`;
      traces.push(
        trace(`e${i}-${p}`, netId, [
          [px, down * 4.2],
          [px, end],
        ]),
      );
      vias.push(
        via(`e${i}-${p}`, {
          netId,
          center: { x: px, y: end },
          diameterMm: 0.6,
          drillMm: 0.3,
        }),
      );
    }
  }
  const rows = [-22, -18, -14, -10, 10, 14, 18, 22];
  for (let i = 0; i < 96; i += 1) {
    const x = -33 + 6 * (i % 12);
    const y = rows[Math.floor(i / 12)]!;
    const id = `${i % 2 ? "R" : "C"}${i + 1}`;
    const layer = i % 4 === 3 ? "B.Cu" : "F.Cu";
    placements.push(
      silkPart(id, { x, y }, { w: 1.4, h: 1.5 }, twoPads, { layer }),
    );
    const near = `run${i}`;
    netNames[near] = `NET_${i}`;
    // A part on the back is mirrored, so its pad 2 is on the left.
    const left = layer === "B.Cu" ? "2" : "1";
    const right = layer === "B.Cu" ? "1" : "2";
    padNets[`${id}|${left}`] = i % 12 === 0 ? "gnd" : `run${i - 1}`;
    padNets[`${id}|${right}`] = i % 12 === 11 ? "vcc" : near;
    if (i % 12 === 11) continue;
    const from: [number, number] = [x + 0.8, y];
    const to: [number, number] = [x + 5.2, y];
    if (i % 10 === 5) {
      ratsnest.push(ratsSeg(near, { x: from[0], y }, { x: to[0], y }));
      continue;
    }
    const nextLayer = i % 4 === 2 ? "B.Cu" : "F.Cu";
    if (layer === nextLayer) {
      const up = y + 1.1;
      traces.push(
        trace(`t${i}`, near, [from, [x + 1.9, up], [x + 4.1, up], to], {
          layer,
        }),
      );
      continue;
    }
    traces.push(trace(`a${i}`, near, [from, [x + 3, y]], { layer }));
    vias.push(via(`v${i}`, { netId: near, center: { x: x + 3, y } }));
    traces.push(trace(`b${i}`, near, [[x + 3, y], to], { layer: nextLayer }));
  }
  const base = board();
  return projection({
    board: {
      ...base,
      layerCount: 4,
      outline: {
        kind: "roundrect",
        widthMm: 76,
        heightMm: 52,
        centerMm: { x: 0, y: 0 },
        cornerRadiusMm: 3,
      },
    },
    placements,
    traces,
    vias,
    ratsnest,
    padNets,
    netNames,
    zones: [
      boardZoneRow("B.Cu", "gnd"),
      boardZoneRow("In1.Cu", "gnd"),
      boardZoneRow("In2.Cu", "vcc"),
    ],
  });
}

/** Two layers, one part, a track that cuts the ground plane on the front. */
export function planeBoard(): DesignerPcbProjection {
  return projection({
    board: {
      ...board(),
      outline: {
        kind: "rect",
        widthMm: 40,
        heightMm: 24,
        centerMm: { x: 0, y: 0 },
      },
      cutouts: [
        {
          id: "slot",
          shape: {
            kind: "circle",
            centerMm: { x: 14, y: -7 },
            widthMm: 5,
            heightMm: 5,
          },
        },
      ],
    },
    placements: [
      silkPart("R1", { x: -10, y: 5 }, { w: 2, h: 3 }, [
        pad("1", { x: -2, y: 0 }, 2, 2),
        pad("2", { x: 2, y: 0 }, 2, 2),
      ]),
      silkPart("J1", { x: 12, y: 6 }, { w: 8, h: 4 }, [
        pad("1", { x: -2.54, y: 0 }, 1.8, 1.8, { drillDiameterMm: 1 }),
        pad("2", { x: 0, y: 0 }, 1.8, 1.8, {
          drillDiameterMm: 1,
          shape: "circle",
        }),
        pad("3", { x: 2.54, y: 0 }, 1.8, 1.8, {
          drillDiameterMm: 1,
          shape: "circle",
        }),
      ]),
    ],
    traces: [
      trace(
        "cut",
        "sig",
        [
          [-8, 5],
          [-4, 5],
          [-4, -8],
          [4, -8],
        ],
        {
          widthMm: 0.6,
        },
      ),
      trace(
        "back",
        "sig",
        [
          [4, -8],
          [4, 6],
          [9.46, 6],
        ],
        {
          widthMm: 0.6,
          layer: "B.Cu",
        },
      ),
    ],
    vias: [via("v1", { netId: "sig", center: { x: 4, y: -8 } })],
    ratsnest: [
      ratsSeg(
        "vcc",
        { x: -12, y: 5 },
        { x: 14.54, y: 6 },
        {
          from: { kind: "pad", placementId: "R1", padNumber: "1" },
          to: { kind: "pad", placementId: "J1", padNumber: "3" },
        },
      ),
    ],
    padNets: {
      "R1|1": "vcc",
      "R1|2": "sig",
      "J1|1": "sig",
      "J1|2": "gnd",
      "J1|3": "vcc",
    },
    netNames: { gnd: "GND", vcc: "+5V", sig: "LED" },
    zones: [boardZoneRow("F.Cu", "gnd")],
  });
}

type Pin = [name: string, x: number, y: number, bodyX: number, bodyY: number];

function schematicPart(
  reference: string,
  value: string,
  at: { x: number; y: number },
  graphics: PreviewGraphic[],
  pins: Pin[],
  referenceY: number,
  opts: { rotationDeg?: number; mirrored?: boolean } = {},
): DesignerPlacedPart {
  const base = ercPart([]);
  const { rotationDeg = 0, mirrored = false } = opts;
  const rad = (rotationDeg * Math.PI) / 180;
  const flip = mirrored ? -1 : 1;
  const world = (x: number, y: number) => ({
    x: Math.round((at.x + flip * x * Math.cos(rad) - y * Math.sin(rad)) * MM),
    y: Math.round((at.y + flip * x * Math.sin(rad) + y * Math.cos(rad)) * MM),
  });
  const text = (
    id: string,
    label: string,
    x: number,
    y: number,
    role: PreviewLabel["role"],
    anchorX: PreviewLabel["anchorX"] = "center",
    anchorY: PreviewLabel["anchorY"] = "bottom",
  ): PreviewLabel => ({
    id,
    text: label,
    at: { x, y },
    fontSizeMm: 1.27,
    rotationDeg: 0,
    anchorX,
    anchorY,
    role,
  });
  return {
    ...base,
    id: reference,
    reference,
    value,
    positionNm: { x: at.x * MM, y: at.y * MM },
    rotationDeg,
    mirrored,
    pins: pins.map(([name, x, y], i) => ({
      ...ercPin(`${reference}:${i + 1}`, "passive"),
      originPinKey: `p${i + 1}`,
      number: String(i + 1),
      name,
      worldPositionNm: world(x, y),
    })),
    symbol: {
      ...base.symbol,
      preview: {
        ...base.symbol.preview,
        graphics,
        pins: pins.map(([name, x, y, bodyX, bodyY], i) => ({
          id: `p${i + 1}`,
          name,
          number: String(i + 1),
          electricalType: "passive",
          unit: 1,
          anchor: { x, y },
          bodyEnd: { x: bodyX, y: bodyY },
          rotationDeg: 0,
        })),
        labels: [
          text("symbol:reference", "X?", 0, referenceY, "reference"),
          ...pins.flatMap(([name, x, y, bodyX], i) => {
            const inward = x < 0 ? 0.5 : -0.5;
            return [
              text(
                `p${i + 1}:number`,
                String(i + 1),
                (x + bodyX) / 2,
                y + 0.4,
                "pin-number",
              ),
              text(
                `p${i + 1}:name`,
                name,
                bodyX + inward,
                y,
                "pin-name",
                x < 0 ? "left" : "right",
                "middle",
              ),
            ];
          }),
        ],
        bounds: { minX: -8, minY: -8, maxX: 8, maxY: referenceY + 1 },
      },
    },
  };
}

export function schematicResistor(
  reference: string,
  value: string,
  at: { x: number; y: number },
  opts: { rotationDeg?: number; mirrored?: boolean } = {},
): DesignerPlacedPart {
  return schematicPart(
    reference,
    value,
    at,
    [
      {
        kind: "rect",
        x: -2.54,
        y: -1,
        width: 5.08,
        height: 2,
        fill: "none",
        strokeWidthMm: 0.254,
      },
    ],
    [
      ["~", -5.08, 0, -2.54, 0],
      ["~", 5.08, 0, 2.54, 0],
    ],
    3,
    opts,
  );
}

/** 15 parts: a controller, twelve series resistors, two of them turned. */
export function sampleSchematic(): DesignerSchematicProjection {
  const names = ["TX", "RX", "~{RESET}", "SDA", "SCL", "INT"];
  const pinY = (i: number): number => 15.24 - i * 6.096;
  const controller = schematicPart(
    "U1",
    "CONTROLLER",
    { x: 0, y: 0 },
    [
      {
        kind: "rect",
        x: -10.16,
        y: -20.32,
        width: 20.32,
        height: 40.64,
        fill: "solid",
        strokeWidthMm: 0.254,
      },
    ],
    [
      ...names.map((name, i): Pin => [name, -15.24, pinY(i), -10.16, pinY(i)]),
      ...names.map((_, i): Pin => [`IO${i}`, 15.24, pinY(i), 10.16, pinY(i)]),
    ],
    23,
  );
  const parts = [controller];
  const wires: DesignerWire[] = [];
  const nets: DesignerSchematicProjection["nets"] = [];
  const labels: DesignerSchematicProjection["labels"] = [];
  const primitives: DesignerPrimitive[] = [];
  const point = (x: number, y: number) => ({
    x: Math.round(x * MM),
    y: Math.round(y * MM),
  });
  for (let i = 0; i < 12; i += 1) {
    const side = i < 6 ? -1 : 1;
    const y = pinY(i % 6);
    const id = `R${i + 1}`;
    parts.push(schematicResistor(id, `${i + 1}k`, { x: side * 27.94, y }));
    const inner = side < 0 ? 2 : 1;
    const outer = side < 0 ? 1 : 2;
    wires.push(
      {
        id: `w${i}`,
        sourcePinId: `U1:${i + 1}`,
        targetPinId: `${id}:${inner}`,
        pointsNm: [point(side * 15.24, y), point(side * 22.86, y)],
      },
      {
        id: `o${i}`,
        sourcePinId: `${id}:${outer}`,
        targetPinId: `l${i}`,
        pointsNm: [point(side * 33.02, y), point(side * 40.64, y)],
      },
    );
    const outerIds = { labelIds: [] as string[], primitiveIds: [] as string[] };
    if (i % 6 === 5) {
      primitives.push({
        id: `g${i}`,
        kind: "gnd",
        positionNm: point(side * 40.64, y),
        rotationDeg: 0,
      });
      outerIds.primitiveIds.push(`g${i}`);
    } else if (i % 6 === 0) {
      primitives.push({
        id: `p${i}`,
        kind: "pwr",
        railText: "+3V3",
        positionNm: point(side * 40.64, y),
        rotationDeg: 0,
      });
      outerIds.primitiveIds.push(`p${i}`);
    } else {
      labels.push({
        id: `l${i}`,
        text: `BUS_${i}`,
        positionNm: point(side * 40.64, y),
        attached: true,
      });
      outerIds.labelIds.push(`l${i}`);
    }
    const net = (name: string, pinIds: string[], wireId: string) => ({
      id: `net-${name}`,
      name,

      pinIds,
      wireIds: [wireId],
      labelIds: [],
      primitiveIds: [],
    });
    nets.push(net(`IN_${i}`, [`U1:${i + 1}`, `${id}:${inner}`], `w${i}`), {
      ...net(`BUS_${i}`, [`${id}:${outer}`], `o${i}`),
      ...outerIds,
    });
  }
  const spare = schematicResistor("R13", "0R", { x: -10, y: -32 });
  const turned = schematicResistor(
    "R14",
    "120R",
    { x: 10, y: -32 },
    {
      rotationDeg: 90,
    },
  );
  for (const pin of spare.pins) pin.electricalIntent = "no_connect";
  parts.push(spare, turned);
  nets.push({
    id: "net-open",
    name: "open",

    pinIds: ["R14:1"],
    wireIds: [],
    labelIds: [],
    primitiveIds: [],
  });
  return ercProjection({ parts, wires, labels, primitives, nets });
}
