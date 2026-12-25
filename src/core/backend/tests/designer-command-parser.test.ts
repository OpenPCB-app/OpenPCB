/**
 * The HTTP parser rebuilds every command field by field, so a field without a
 * parser is dropped while the caller still reads "ok". `COMPLETE` holds one
 * command of every type with every optional field set (the type makes a new
 * field a compile error here), and each field must come through unchanged, or
 * be refused when its value has the wrong type.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type {
  DesignerCommand,
  DesignerPcbAddFreePadCommand,
  DesignerPcbAddKeepoutCommand,
  DesignerPcbAddOverlayShapeCommand,
  DesignerPcbAddOverlayTextCommand,
  DesignerPcbAddTraceCommand,
  DesignerPcbAddViaCommand,
  DesignerPcbAddZoneCommand,
  DesignerSDK,
  PcbBoardCutoutShape,
  PcbDesignRules,
} from "../../../sdks";
import { getSharedSqlite } from "../db/sqlite-client";
import { parseCommand } from "../../../modules/designer/backend/routes";
import { bootDesignerRuntime, envelope } from "./helpers/designer-runtime";

type Complete<T> = { [K in keyof T]-?: T[K] };
type CompleteCommands = {
  [T in DesignerCommand["type"]]: Complete<Extract<DesignerCommand, { type: T }>>;
};

const point = { x: 1, y: 2 };
const points = [
  { x: 0, y: 0 },
  { x: 5, y: 0 },
  { x: 5, y: 5 },
];
const trace: Complete<Omit<DesignerPcbAddTraceCommand, "type" | "legality">> = {
  layer: "F.Cu",
  pointsNm: points,
  widthMm: 0.3,
  netId: "net",
  netClassId: "default",
  segmentMode: "manhattan-45",
};
const via: Complete<Omit<DesignerPcbAddViaCommand, "type" | "legality">> = {
  centerMm: point,
  netId: "net",
  netClassId: "default",
  diameterMmOverride: 0.6,
  drillMmOverride: 0.3,
  fromLayer: "F.Cu",
  toLayer: "In1.Cu",
  viaType: "blind",
};
const contour: PcbBoardCutoutShape = {
  kind: "contour",
  widthMm: 5,
  heightMm: 5,
  centerMm: point,
  start: point,
  segments: [
    { type: "line", to: point },
    { type: "arc", to: point, centerMm: point, cw: true },
    { type: "line", to: point },
  ],
};
const zone: Complete<Omit<DesignerPcbAddZoneCommand, "type">> = {
  layer: "F.Cu",
  net: { netId: "net", netName: null },
  region: { kind: "polygon", pointsMm: points, holesMm: [points] },
  name: "Ground",
  enabled: false,
  priority: 2,
  padConnection: "solid",
  clearanceMm: 0.3,
  minWidthMm: 0.2,
  thermal: { gapMm: 0.3, spokeWidthMm: 0.4 },
  islandRemoval: "never",
};
const keepout: Complete<Omit<DesignerPcbAddKeepoutCommand, "type">> = {
  layers: ["F.Cu"],
  pointsMm: points,
  restrictions: { tracks: true, vias: true, pads: true, copperPour: true, footprints: true },
  name: "Antenna",
  enabled: false,
};
const freePad: Complete<Omit<DesignerPcbAddFreePadCommand, "type">> = {
  centerMm: point,
  rotationDeg: 45,
  padType: "std",
  shape: "roundrect",
  widthMm: 2,
  heightMm: 1.5,
  roundrectRatio: 0.2,
  drillMm: 0.8,
  layer: "B.Cu",
  netId: "net",
  solderMaskExpansionMm: 0.1,
  solderPasteExpansionMm: -0.1,
};
const overlayText: Complete<Omit<DesignerPcbAddOverlayTextCommand, "type">> = {
  layer: "B.SilkS",
  positionMm: point,
  text: "R1",
  fontSizeMm: 1,
  rotationDeg: 90,
  mirror: true,
  justify: "left",
};
const overlayShape: Complete<Omit<DesignerPcbAddOverlayShapeCommand, "type">> = {
  layer: "F.SilkS",
  kind: "polygon",
  pointsMm: points,
  strokeWidthMm: 0.2,
  fill: "solid",
};

const COMPLETE: CompleteCommands = {
  pcb_set_reference_texts: {
    type: "pcb_set_reference_texts",
    updates: [
      {
        placementId: "p",
        text: { atMm: point, rotationDeg: 90, heightMm: 0.8, hidden: true },
      },
      { placementId: "q", text: null },
    ],
  },
  pcb_rebind_net_references: {
    type: "pcb_rebind_net_references",
    bindings: [{ fromNetId: "a", fromNetName: "A", toNetId: "b" }],
  },
  place_part: {
    type: "place_part",
    componentId: "c",
    positionNm: point,
    rotationDeg: 90,
    mirrored: true,
    confirmMerge: true,
  },
  duplicate_part: { type: "duplicate_part", partId: "p", positionNm: point, confirmMerge: true },
  set_pin_electrical_intent: {
    type: "set_pin_electrical_intent",
    pinId: "p",
    intent: "no_connect",
  },
  create_wire: {
    type: "create_wire",
    sourcePinId: "a",
    targetPinId: "b",
    pointsNm: points,
    confirmMerge: false,
  },
  create_wire_junction: {
    type: "create_wire_junction",
    sourcePinId: "a",
    wireId: "w",
    targetPointNm: point,
    pointsNm: points,
  },
  update_wire_geometry: {
    type: "update_wire_geometry",
    wireId: "w",
    pointsNm: points,
    confirmMerge: true,
  },
  move_part: { type: "move_part", partId: "p", positionNm: point, confirmMerge: true },
  rotate_part: { type: "rotate_part", partId: "p", rotationDeg: 90, confirmMerge: true },
  mirror_part: { type: "mirror_part", partId: "p", mirrored: true, confirmMerge: true },
  update_part_properties: {
    type: "update_part_properties",
    partId: "p",
    reference: "R1",
    value: "10k",
    propertiesJson: { tolerance: "1%" },
    propertiesPatch: { notes: null },
  },
  update_parts_properties: {
    type: "update_parts_properties",
    partIds: ["p"],
    value: "10k",
    propertiesJson: { tolerance: "1%" },
  },
  refresh_part_footprint: {
    type: "refresh_part_footprint",
    partIds: ["p"],
    footprintIds: { p: "f" },
  },
  replace_part: {
    type: "replace_part",
    replacements: [{ partId: "p", componentId: "c", pinMap: { "1": "VIN" } }],
  },
  delete_entity: { type: "delete_entity", entityId: "e", entityKind: "wire" },
  upsert_label: {
    type: "upsert_label",
    labelId: "l",
    text: "SDA",
    positionNm: point,
    confirmMerge: true,
  },
  place_gnd_port: {
    type: "place_gnd_port",
    positionNm: point,
    rotationDeg: 90,
    lead: { pinId: "p:0", pointsNm: [point, point] },
    confirmMerge: true,
  },
  place_pwr_port: {
    type: "place_pwr_port",
    positionNm: point,
    rotationDeg: 90,
    railText: "+5V",
    lead: { pinId: "p:0", pointsNm: [point, point] },
    confirmMerge: true,
  },
  place_net_portal: {
    type: "place_net_portal",
    positionNm: point,
    rotationDeg: 90,
    portalText: "SDA",
    lead: { pinId: "p:0", pointsNm: [point, point] },
    confirmMerge: true,
  },
  move_primitive: {
    type: "move_primitive",
    primitiveId: "p",
    positionNm: point,
    confirmMerge: true,
  },
  rotate_primitive: {
    type: "rotate_primitive",
    primitiveId: "p",
    rotationDeg: 90,
    confirmMerge: true,
  },
  update_primitive_text: {
    type: "update_primitive_text",
    primitiveId: "p",
    text: "+3V3",
    confirmMerge: true,
  },
  auto_arrange_schematic: {
    type: "auto_arrange_schematic",
    originNm: point,
    scope: "all",
    confirmMerge: true,
  },
  pcb_set_board_settings: {
    type: "pcb_set_board_settings",
    widthMm: 60,
    heightMm: 40,
    centerMm: point,
    layerCount: 4,
    fabricator: "jlcpcb_4l",
    solderMaskExpansionMm: 0.05,
    solderPasteExpansionMm: -0.05,
    tracePresets: [0.2, 0.5],
  },
  pcb_set_board_outline: {
    type: "pcb_set_board_outline",
    outline: contour,
    cutouts: [{ id: "cut", shape: contour }],
  },
  pcb_move_placement: { type: "pcb_move_placement", placementId: "p", positionMm: point },
  pcb_move_placements: {
    type: "pcb_move_placements",
    updates: [{ placementId: "p", positionMm: point }],
  },
  pcb_rotate_placement: { type: "pcb_rotate_placement", placementId: "p", rotationDeg: 90 },
  pcb_flip_placement: { type: "pcb_flip_placement", placementId: "p" },
  pcb_flip_placements: { type: "pcb_flip_placements", placementIds: ["p"] },
  pcb_set_active_layer: { type: "pcb_set_active_layer", layer: "B.Cu" },
  pcb_set_visible_layers: { type: "pcb_set_visible_layers", visibleLayers: ["B.Cu"] },
  pcb_add_trace: { type: "pcb_add_trace", ...trace, legality: "report" },
  pcb_add_via: { type: "pcb_add_via", ...via, legality: "report" },
  pcb_add_trace_via: { type: "pcb_add_trace_via", trace, via, legality: "report" },
  pcb_commit_route: {
    type: "pcb_commit_route",
    traces: [trace],
    vias: [via],
    legality: "report",
  },
  pcb_apply_autolayout_candidate: {
    type: "pcb_apply_autolayout_candidate",
    jobId: "j",
    candidateId: "c",
    snapshotDigest: "d",
    placementOperations: [
      { type: "pcb_move_placement", placementId: "p", positionMm: point },
      { type: "pcb_rotate_placement", placementId: "p", rotationDeg: 90 },
      { type: "pcb_flip_placement", placementId: "p" },
    ],
    routeOperations: [
      { type: "pcb_add_trace", ...trace },
      { type: "pcb_add_via", ...via },
      { type: "pcb_add_trace_via", trace, via },
    ],
    provenance: {
      engineVersions: { router: "1" },
      objectiveVersion: "2",
      cloudSnapshotHash: "h",
    },
  },
  pcb_delete_trace: { type: "pcb_delete_trace", traceId: "t" },
  pcb_delete_via: { type: "pcb_delete_via", viaId: "v" },
  pcb_update_trace_geometry: {
    type: "pcb_update_trace_geometry",
    traceId: "t",
    pointsNm: points,
    legality: "report",
  },
  pcb_move_copper: {
    type: "pcb_move_copper",
    traces: [{ traceId: "t", pointsNm: points }],
    vias: [{ viaId: "v", centerMm: point }],
    legality: "off",
  },
  pcb_cleanup_pour_traces: { type: "pcb_cleanup_pour_traces" },
  pcb_set_view_state: { type: "pcb_set_view_state", patch: { viewSide: "bottom" } },
  pcb_set_design_rules: {
    type: "pcb_set_design_rules",
    designRules: { clearance: { traceToTraceMm: 0.2 } } as PcbDesignRules,
    netClasses: [],
    boardThicknessMm: 0.8,
    perNetClassAssignments: { net: "power" },
    lengthMatchGroups: [],
    drcSeverityOverrides: { UNCONNECTED_NET: "warning" },
    drcRules: [],
    diffPairs: [],
  },
  pcb_delete_placement: { type: "pcb_delete_placement", placementId: "p" },
  pcb_add_free_hole: { type: "pcb_add_free_hole", centerMm: point, drillMm: 3 },
  pcb_update_free_hole: {
    type: "pcb_update_free_hole",
    freeHoleId: "h",
    centerMm: point,
    drillMm: 3,
    locked: true,
  },
  pcb_delete_free_hole: { type: "pcb_delete_free_hole", freeHoleId: "h" },
  pcb_add_free_pad: { type: "pcb_add_free_pad", ...freePad },
  pcb_update_free_pad: {
    type: "pcb_update_free_pad",
    freePadId: "p",
    ...freePad,
    locked: true,
  },
  pcb_delete_free_pad: { type: "pcb_delete_free_pad", freePadId: "p" },
  pcb_add_manual_via: {
    type: "pcb_add_manual_via",
    centerMm: point,
    netId: "net",
    netClassId: "default",
    diameterMmOverride: 0.6,
    drillMmOverride: 0.3,
    legality: "report",
  },
  pcb_add_overlay_text: { type: "pcb_add_overlay_text", ...overlayText },
  pcb_update_overlay_text: {
    type: "pcb_update_overlay_text",
    overlayTextId: "t",
    ...overlayText,
    locked: true,
  },
  pcb_delete_overlay_text: { type: "pcb_delete_overlay_text", overlayTextId: "t" },
  pcb_add_overlay_shape: { type: "pcb_add_overlay_shape", ...overlayShape },
  pcb_update_overlay_shape: {
    type: "pcb_update_overlay_shape",
    overlayShapeId: "s",
    ...overlayShape,
    locked: true,
  },
  pcb_delete_overlay_shape: { type: "pcb_delete_overlay_shape", overlayShapeId: "s" },
  pcb_add_zone: { type: "pcb_add_zone", ...zone },
  pcb_update_zone: { type: "pcb_update_zone", zoneId: "z", ...zone, locked: true },
  pcb_delete_zone: { type: "pcb_delete_zone", zoneId: "z" },
  pcb_add_keepout: { type: "pcb_add_keepout", ...keepout },
  pcb_update_keepout: { type: "pcb_update_keepout", keepoutId: "k", ...keepout, locked: true },
  pcb_delete_keepout: { type: "pcb_delete_keepout", keepoutId: "k" },
  pcb_update_trace: {
    type: "pcb_update_trace",
    traceId: "t",
    widthMm: 0.3,
    layer: "B.Cu",
    netId: "n",
    legality: "report",
  },
  pcb_update_via: {
    type: "pcb_update_via",
    viaId: "v",
    diameterMm: 0.6,
    drillMm: 0.3,
    fromLayer: "F.Cu",
    toLayer: "In1.Cu",
    viaType: "blind",
    protection: "tented",
    netId: "n",
    legality: "report",
  },
  batch_commands: {
    type: "batch_commands",
    commands: [{ type: "pcb_add_trace_via", trace, via }],
  },
};

const commands = Object.entries(COMPLETE) as Array<[string, Record<string, unknown>]>;
/** A value of another type than the one the field holds. */
const wrongTypeFor = (value: unknown): unknown =>
  typeof value === "object" ? "wrong" : { wrong: true };

function parsed(command: Record<string, unknown>): Record<string, unknown> | "refused" {
  try {
    return parseCommand(command) as unknown as Record<string, unknown>;
  } catch (error) {
    expect((error as { status?: number }).status).toBe(400);
    return "refused";
  }
}

describe("the command parser", () => {
  test.each(commands)("%s keeps every field", (_type, command) => {
    expect(parseCommand(command)).toEqual(command as never);
  });

  test.each(commands)("%s never swallows a value of the wrong type", (_type, command) => {
    for (const [field, value] of Object.entries(command)) {
      // Bookkeeping that nothing acts on: only what is readable is kept.
      if (field === "type" || field === "provenance") continue;
      const wrong = wrongTypeFor(value);
      const result = parsed({ ...command, [field]: wrong });
      // Passing the value on is fine: the executor refuses it.
      if (result !== "refused") expect({ field, value: result[field] }).toEqual({ field, value: wrong });
    }
  });

  test("the same holds for the trace and the via inside a routing command", () => {
    for (const [part, fields] of [["trace", trace], ["via", via]] as const) {
      for (const [field, value] of Object.entries(fields)) {
        const bad = { ...fields, [field]: wrongTypeFor(value) };
        expect(parsed({ ...COMPLETE.pcb_add_trace_via, [part]: bad })).toBe("refused");
        expect(parsed({ ...COMPLETE.pcb_commit_route, [`${part}s`]: [bad] })).toBe("refused");
      }
    }
  });
});

describe("over HTTP", () => {
  let sdk: DesignerSDK;
  let server: Awaited<ReturnType<typeof bootDesignerRuntime>>["server"];
  let designId: string;

  beforeAll(async () => {
    ({ sdk, server } = await bootDesignerRuntime("command-parser-http"));
    designId = (await sdk.createDesign({ name: "Parser" })).id;
  });
  const board = async () => (await sdk.getPcbProjection(designId))!;
  const post = async (command: unknown) => {
    const response = await server.fetch(
      new Request(`http://localhost/api/modules/designer/designs/${designId}/commands`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(envelope(designId, (await board()).revision, command as DesignerCommand)),
      }),
    );
    const body = (await response.json()) as {
      data?: { result: { ok: boolean; code?: string; detail?: string } };
    };
    return { status: response.status, result: body.data?.result };
  };

  test("a blind via of pcb_add_trace_via is stored blind, or refused where it cannot exist", async () => {
    const add = () =>
      post({
        type: "pcb_add_trace_via",
        trace: {
          ...trace,
          netId: null,
          pointsNm: [
            { x: 0, y: 0 },
            { x: 5_000_000, y: 0 },
          ],
        },
        via: {
          centerMm: { x: 5, y: 0 },
          netId: null,
          netClassId: "default",
          fromLayer: "F.Cu",
          toLayer: "In1.Cu",
          viaType: "blind",
        },
        legality: "off",
      });
    expect((await add()).result?.ok).toBe(false);
    expect((await board()).vias).toHaveLength(0);

    getSharedSqlite()
      .query(
        "update designer_pcb_entities set payload_json = json_set(payload_json, '$.layerCount', 4) where design_id = ? and kind = 'board_settings'",
      )
      .run(designId);
    expect(await add()).toMatchObject({ result: { ok: true } });
    expect((await board()).vias).toMatchObject([
      { fromLayer: "F.Cu", toLayer: "In1.Cu", viaType: "blind" },
    ]);
  });

  test("a board thickness that is not a number is refused", async () => {
    const before = (await board()).board.boardThicknessMm;
    const sent = await post({ type: "pcb_set_design_rules", boardThicknessMm: "0.8" });
    expect(sent.result).toMatchObject({ ok: false, code: "INVALID_PCB_BOARD_SETTINGS" });
    expect((await board()).board.boardThicknessMm).toBe(before);
  });

  test("a net id that is not a string does not take a pad off its net", async () => {
    const sent = await post({ type: "pcb_update_free_pad", freePadId: "p", netId: 42 });
    expect(sent.status).toBe(400);
  });
});
