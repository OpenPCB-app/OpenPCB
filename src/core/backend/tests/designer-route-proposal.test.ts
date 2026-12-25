import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import * as routing from "../../../shared/pcb-routing/autoroute/autoroute-worker-client";
import type {
  RouteFailure,
  RouteProposal,
} from "../../../modules/designer/backend/routing/route-proposal";
import type {
  DesignerCommand,
  DesignerSDK,
  PcbCopperLayerId,
  PcbPointMm,
} from "../../../sdks";
import { disposeDrcWorker } from "../../../shared/drc/worker/drc-worker-client";
import {
  bootDesignerRuntime,
  dispatchOk,
  envelope,
  importCapacitorComponent,
  placeCapacitors,
  postCommand,
  type TestServer,
} from "./helpers/designer-runtime";

const NM = 1_000_000;
/** The session every board command of the editor and the agents is stored in. */
const PCB_SESSION = "designer-pcb-session";

let sdk: DesignerSDK;
let server: TestServer;
let componentId: string;
let designId: string;

const board = async () => (await sdk.getPcbProjection(designId))!;
const send = (command: DesignerCommand) => dispatchOk(sdk, designId, command);

/** Four capacitors: C1 and C2 share VIN, C3 and C4 share VOUT, all share GND. */
beforeEach(async () => {
  designId = (await sdk.createDesign({ name: "Board" })).id;
  const partIds = await placeCapacitors(sdk, designId, componentId, 4);
  const { parts } = (await sdk.getSchematicProjection(designId))!;
  const pin = (index: number, number: string) =>
    parts
      .find((part) => part.id === partIds[index])!
      .pins.find((entry) => entry.number === number)!;
  for (const [a, b, number] of [
    [0, 1, "1"],
    [2, 3, "1"],
    [0, 1, "2"],
    [1, 2, "2"],
    [2, 3, "2"],
  ] as const) {
    await send({
      type: "create_wire",
      sourcePinId: pin(a, number).id,
      targetPinId: pin(b, number).id,
    });
  }
  for (const [index, number, text] of [
    [0, "1", "VIN"],
    [2, "1", "VOUT"],
    [0, "2", "GND"],
  ] as const) {
    await send({
      type: "upsert_label",
      text,
      positionNm: pin(index, number).worldPositionNm,
    });
  }
  const { placements } = await board();
  for (const [index, positionMm] of [
    { x: -12, y: 4 },
    { x: 12, y: 4 },
    { x: -12, y: -4 },
    { x: 12, y: -4 },
  ].entries()) {
    const { id } = placements.find((p) => p.partId === partIds[index])!;
    await send({ type: "pcb_move_placement", placementId: id, positionMm });
  }
});

beforeAll(async () => {
  ({ sdk, server } = await bootDesignerRuntime("route-proposal"));
  componentId = await importCapacitorComponent(server);
});
afterAll(() => disposeDrcWorker());

function ask(
  body: unknown = {},
  init: { signal?: AbortSignal; designId?: string } = {},
): Promise<Response> {
  return server.fetch(
    new Request(
      `http://localhost/api/modules/designer/designs/${init.designId ?? designId}/pcb/route-proposal`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(init.signal ? { signal: init.signal } : {}),
      },
    ),
  );
}

async function propose(body?: unknown): Promise<RouteProposal> {
  const response = await ask(body);
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: RouteProposal }).data;
}

async function problem(response: Response) {
  return (await response.json()) as { detail: string; code?: string };
}

async function netId(name: string): Promise<string> {
  const { netNames } = await board();
  return Object.entries(netNames).find(([, value]) => value === name)![0];
}

/** Stores a proposal the way the editor does: over HTTP, on its revision. */
async function store({ revision, command }: RouteProposal) {
  const response = await postCommand(server, designId, {
    ...envelope(designId, revision, command!),
    sessionId: PCB_SESSION,
  });
  return ((await response.json()) as { data: { result: { ok: boolean } } }).data
    .result;
}

async function addTrack(
  net: string,
  layer: PcbCopperLayerId,
  points: PcbPointMm[],
): Promise<void> {
  await send({
    type: "pcb_add_trace",
    layer,
    netId: await netId(net),
    netClassId: "default",
    widthMm: 0.3,
    segmentMode: "manhattan-45",
    pointsNm: points.map(({ x, y }) => ({
      x: Math.round(x * NM),
      y: Math.round(y * NM),
    })),
  });
}

describe("POST /designs/:designId/pcb/route-proposal", () => {
  test("answers with one command that makes every connection, and stores nothing", async () => {
    const before = await board();
    expect(before.ratsnest).toHaveLength(5);

    const proposal = await propose();
    expect(proposal).toMatchObject({
      revision: before.revision,
      routed: 5,
      failed: [],
      relaidNets: [],
      command: { type: "batch_commands" },
    });
    expect(await board()).toEqual({
      ...before,
      board: { ...before.board, updatedAt: expect.any(String) },
    });

    expect(await store(proposal)).toMatchObject({ ok: true });
    const routed = await board();
    expect(routed.revision).toBe(before.revision + 1);
    expect(routed.ratsnest).toEqual([]);

    expect((await sdk.undo(designId, PCB_SESSION)).ok).toBe(true);
    const undone = await board();
    expect(undone.traces).toEqual([]);
    expect(undone.vias).toEqual([]);
    expect(undone.ratsnest).toHaveLength(5);
  });

  test("routes only the nets it is given, and has no command when they are done", async () => {
    const vin = await netId("VIN");
    const proposal = await propose({ netIds: [vin] });
    expect(proposal.routed).toBe(1);
    expect(await store(proposal)).toMatchObject({ ok: true });
    expect((await board()).traces.map((t) => t.netId)).toEqual(
      (await board()).traces.map(() => vin),
    );
    expect((await board()).ratsnest).toHaveLength(4);
    expect(await propose({ netIds: [vin] })).toMatchObject({
      command: null,
      routed: 0,
      failed: [],
    });
  });

  test("names the pads, the place and the track that blocks, and lays that track anew when it may", async () => {
    for (const layer of ["F.Cu", "B.Cu"] as const) {
      await addTrack("VOUT", layer, [
        { x: 0, y: -14.2 },
        { x: 0, y: 14.2 },
      ]);
    }
    const netIds = [await netId("VIN")];
    const blocked = await propose({ netIds });
    expect(blocked).toMatchObject({ routed: 0, command: null });
    expect(blocked.failed).toHaveLength(1);
    const [failure] = blocked.failed as [RouteFailure];
    expect(failure).toMatchObject({
      netName: "VIN",
      from: "C1.1",
      to: "C2.1",
      reason: "no-path",
      partsToPlace: [],
    });
    expect(failure.blockedBy[0]).toMatchObject({
      kind: "trace",
      netName: "VOUT",
      pad: null,
    });
    expect(Math.abs(failure.stuckAt.x)).toBeLessThan(1);
    expect(["F.Cu", "B.Cu"]).toContain(failure.stuckAt.layer!);

    const freed = await propose({ netIds, mayRemove: true });
    expect(freed).toMatchObject({
      routed: 1,
      failed: [],
      relaidNets: ["VOUT"],
    });
    expect(await store(freed)).toMatchObject({ ok: true });
    expect(
      (await board()).ratsnest.filter((r) => r.netId === netIds[0]),
    ).toEqual([]);
  });

  test("leaves the tracks of a net alone that are not in the way", async () => {
    const pads = [-12, 12].map((x) => ({ x: x + 0.775, y: 4 }));
    await addTrack("GND", "F.Cu", [
      pads[0]!,
      { x: pads[0]!.x, y: 10 },
      { x: pads[1]!.x, y: 10 },
      pads[1]!,
    ]);
    const { ratsnest, traces } = await board();
    expect(ratsnest).toHaveLength(4);
    const { command, routed } = await propose({
      netIds: [await netId("GND")],
      mayRemove: true,
    });
    expect(routed).toBe(2);
    expect(traces).toHaveLength(1);
    expect(command!.commands.map((c) => c.type)).toEqual(["pcb_commit_route"]);
  });

  test("names the pad that no track leaves", async () => {
    const { placements, padNets, netNames } = await board();
    const [key, net] = Object.entries(padNets!).find(
      ([, id]) => netNames[id] !== "GND",
    )!;
    const [placementId, number] = key.split("|");
    const part = placements.find((p) => p.id === placementId)!;
    const pad = part.footprint.preview!.pads.find((p) => p.number === number)!;
    const x = part.positionMm.x + pad.centerMm.x;
    const y = part.positionMm.y + pad.centerMm.y;
    const inner = Math.max(pad.widthMm, pad.heightMm) / 2 + 0.1;
    for (const [left, bottom, right, top] of [
      [-inner - 1, -inner - 1, -inner, inner + 1],
      [inner, -inner - 1, inner + 1, inner + 1],
      [-inner, inner, inner, inner + 1],
      [-inner, -inner - 1, inner, -inner],
    ] as const) {
      await send({
        type: "pcb_add_keepout",
        layers: ["F.Cu", "B.Cu"],
        pointsMm: [
          { x: x + left, y: y + bottom },
          { x: x + right, y: y + bottom },
          { x: x + right, y: y + top },
          { x: x + left, y: y + top },
        ],
        restrictions: {
          tracks: true,
          vias: true,
          pads: false,
          copperPour: false,
          footprints: false,
        },
      });
    }
    const { failed } = await propose({ netIds: [net] });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      reason: "pad-enclosed",
      enclosedPad: `${part.reference}.${number}`,
    });
  });

  test("a part beside the board is the reason, by its name", async () => {
    const { placements } = await board();
    const c2 = placements.find((p) => p.reference === "C2")!;
    await send({
      type: "pcb_move_placement",
      placementId: c2.id,
      positionMm: { x: 60, y: 0 },
    });
    const { failed, routed, command } = await propose();
    expect(command).not.toBeNull();
    expect(routed).toBe(3);
    expect(failed).toHaveLength(2);
    for (const failure of failed) {
      expect(failure).toMatchObject({
        reason: "part-not-on-board",
        partsToPlace: ["C2"],
      });
      expect(failure.stuckAt.x).toBeCloseTo(60, -1);
    }
  });

  test("another active layer does not void a run; the answer fits the new revision", async () => {
    const { revision } = await board();
    const answer = ask();
    await send({ type: "pcb_set_active_layer", layer: "B.Cu" });
    const response = await answer;
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as { data: RouteProposal };
    expect(data.revision).toBe(revision + 1);
    expect(await store(data)).toMatchObject({ ok: true });
  });

  test("a change of the board ends the run, and the next run is not kept waiting", async () => {
    const answer = ask();
    const { id } = (await board()).placements[0]!;
    await send({
      type: "pcb_move_placement",
      placementId: id,
      positionMm: { x: -12, y: 8 },
    });
    const response = await answer;
    expect(response.status).toBe(409);
    expect(await problem(response)).toMatchObject({ code: "BOARD_CHANGED" });
    expect((await propose()).routed).toBe(5);
  });

  test("a client that leaves stops the run", async () => {
    const leave = new AbortController();
    // Abort after submission, even when the worker finishes in under 50 ms.
    const run = routing.runAutorouteOnWorker;
    const submitted = spyOn(routing, "runAutorouteOnWorker").mockImplementationOnce((input, opts) => {
      const result = run(input, opts);
      leave.abort();
      expect(opts?.signal?.aborted).toBe(true);
      return result;
    });
    try {
      expect((await ask({}, { signal: leave.signal })).status).toBe(499);
      expect(submitted).toHaveBeenCalledTimes(1);
    } finally {
      submitted.mockRestore();
    }
    expect((await propose()).routed).toBe(5);
  });

  test("refuses what it cannot use", async () => {
    for (const body of [
      [],
      { netIds: "VIN" },
      { netIds: [] },
      { netIds: [""] },
      { netIds: [7] },
      { mayRemove: "yes" },
      { timeLimitS: 0 },
      { timeLimitS: "20" },
      { timeLimitS: 241 },
      { netIds: ["no-such-net"] },
    ]) {
      expect((await ask(body)).status).toBe(400);
    }
    expect((await ask({}, { designId: "no-such-design" })).status).toBe(404);
  });

  test("a board whose outline crosses itself is refused in words", async () => {
    await send({
      type: "pcb_set_board_outline",
      outline: {
        kind: "polygon",
        widthMm: 40,
        heightMm: 20,
        centerMm: { x: 0, y: 0 },
        pointsMm: [
          { x: -20, y: -10 },
          { x: 20, y: 10 },
          { x: 20, y: -10 },
          { x: -20, y: 10 },
        ],
      },
    });
    const response = await ask();
    expect(response.status).toBe(400);
    expect((await problem(response)).detail).toContain("Repair the outline");
  });
});

test("one route may hold more tracks than a person draws at once", async () => {
  const vin = await netId("VIN");
  const track = (index: number) => ({
    layer: "F.Cu" as const,
    netId: vin,
    netClassId: "default",
    widthMm: 0.2,
    segmentMode: "manhattan-90" as const,
    pointsNm: [
      { x: (-20 + index * 0.05) * NM, y: -14 * NM },
      { x: (-20 + index * 0.05) * NM, y: -13 * NM },
    ].map(({ x, y }) => ({ x: Math.round(x), y })),
  });
  const { revision } = await board();
  const response = await postCommand(
    server,
    designId,
    envelope(designId, revision, {
      type: "pcb_commit_route",
      traces: Array.from({ length: 501 }, (_, index) => track(index)),
      vias: [],
    }),
  );
  expect(response.status).toBe(200);
  expect((await board()).traces).toHaveLength(501);
});
