// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  DesignerBatchCommandsCommand,
  DesignerPcbProjection,
} from "../../../../../sdks";
import { RevisionConflictError } from "../../../../../shared/frontend/commands/revision-command-queue";
import { useToastStore } from "../../../../../shared/frontend/ui/toast-store";
import type { RouteProposal } from "../../../backend/routing/route-proposal";
import { DesignerApiProblemError } from "../../api";
import { emptyPcbSelection } from "../pcb-selection";
import { PcbRoutePanel } from "./PcbRoutePanel";
import { useAutoroute, type Autoroute } from "./use-autoroute";

const open = {
  designId: "a",
  revision: 4,
  netNames: { gnd: "GND", vin: "VIN" },
  padNets: { "r1|1": "gnd", "r2|1": "gnd", "r1|2": "vin", "r2|2": "vin" },
  placements: [
    { id: "r1", reference: "R1" },
    { id: "r2", reference: "R2" },
  ],
  traces: [],
  vias: [],
  freePads: [],
  zones: [],
  ratsnest: ["gnd", "vin"].map((netId) => ({
    netId,
    netClassId: "default",
    fromMm: { x: -5, y: 0 },
    toMm: { x: 5, y: 0 },
    from: { kind: "pad", placementId: "r1", padNumber: "1" },
    to: { kind: "pad", placementId: "r2", padNumber: "1" },
  })),
  board: {
    outline: {
      kind: "rect",
      widthMm: 40,
      heightMm: 40,
      centerMm: { x: 0, y: 0 },
    },
    cutouts: [],
  },
} as unknown as DesignerPcbProjection;
const withTrack = {
  ...open,
  revision: 5,
  traces: [{ id: "new", netId: "gnd" }],
  ratsnest: open.ratsnest.slice(1),
} as unknown as DesignerPcbProjection;

const command: DesignerBatchCommandsCommand = {
  type: "batch_commands",
  commands: [],
};
const partly: RouteProposal = {
  revision: 4,
  command,
  routed: 1,
  relaidNets: [],
  failed: [
    {
      netId: "vin",
      netName: "VIN",
      from: "R1.2",
      to: "R2.2",
      reason: "congested",
      partsToPlace: [],
      stuckAt: { x: 3, y: 4, layer: "F.Cu" },
      blockedBy: [],
      enclosedPad: null,
      exit: null,
    },
  ],
};

const proposeRoute =
  vi.fn<Parameters<typeof useAutoroute>[0]["proposeRoute"]>();
const applyRoute = vi.fn<Parameters<typeof useAutoroute>[0]["applyRoute"]>();
const settled = vi.fn(async () => {});
const onShowPlace = vi.fn();
const nothing = emptyPcbSelection();

let root: Root;
let host: HTMLDivElement;
let autoroute: Autoroute;
function Host({ projection = open, designId = "a", selection = nothing }) {
  autoroute = useAutoroute({
    designId,
    projection,
    selection,
    pinnedNetId: null,
    proposeRoute,
    applyRoute,
    settled,
  });
  return <PcbRoutePanel autoroute={autoroute} onShowPlace={onShowPlace} />;
}
const show = (props: React.ComponentProps<typeof Host> = {}) =>
  act(async () => root.render(<Host {...props} />));
const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  );
const press = (name: string) => act(async () => button(name)!.click());
/** Answers like fetch: it rejects when it is aborted. */
const untilAborted = (_: string, __: unknown, signal: AbortSignal) =>
  new Promise<RouteProposal>((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason)),
  );

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  useToastStore.setState({ toasts: [] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await show();
  await act(async () => autoroute.toggle());
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("routes everything open for the revision of the proposal and lists what failed", async () => {
  expect(host.textContent).toContain("All 2 open connections");
  proposeRoute.mockResolvedValue(partly);
  await press("Route");
  expect(settled).toHaveBeenCalledBefore(proposeRoute);
  expect(proposeRoute.mock.calls[0]!.slice(0, 2)).toEqual([
    "a",
    { mayRemove: false },
  ]);
  expect(applyRoute).toHaveBeenCalledExactlyOnceWith(command, 4);

  await show({ projection: withTrack });
  expect(host.textContent).toContain("1 of 2 connections routed");
  const row = host.querySelector<HTMLButtonElement>("li button")!;
  expect(row.textContent).toContain("R1.2 to R2.2 (VIN)");
  await act(async () => row.click());
  expect(onShowPlace).toHaveBeenCalledWith(
    expect.objectContaining({ x: 3, y: 4 }),
    "vin",
    expect.any(Number),
  );

  // Undone: the result describes a board that is gone.
  await show({ projection: open });
  expect(host.textContent).not.toContain("connections routed");
});

it("sends the checkbox and only the open nets of the selection", async () => {
  await show({
    projection: withTrack,
    selection: { ...nothing, placementIds: new Set(["r1"]) },
  });
  expect(host.textContent).toContain("Net VIN: 1 open connection");
  await act(async () => host.querySelector("input")!.click());
  proposeRoute.mockResolvedValue({ ...partly, command: null, routed: 0 });
  await press("Route");
  expect(proposeRoute.mock.calls[0]![1]).toEqual({
    netIds: ["vin"],
    mayRemove: true,
  });
  expect(applyRoute).not.toHaveBeenCalled();
  expect(host.textContent).toContain("0 of 1 connection routed");
});

it("runs once at a time, and Cancel stops the search and stores nothing", async () => {
  proposeRoute.mockImplementation(untilAborted);
  await press("Route");
  expect(host.textContent).toContain("Routing 2 connections…");
  expect(button("Close")).toBeUndefined();
  await act(async () => {
    autoroute.toggle();
    autoroute.start();
    autoroute.routeNets(new Set(["gnd"]));
  });
  expect(proposeRoute).toHaveBeenCalledTimes(1);
  await press("Cancel");
  expect(host.textContent).toContain("Cancelled. Nothing was changed.");
  expect(applyRoute).not.toHaveBeenCalled();
  expect(button("Route again")).toBeDefined();
});

it.each([
  [
    "the search",
    () =>
      proposeRoute.mockRejectedValue(
        new DesignerApiProblemError(409, {
          type: "conflict",
          title: "Conflict",
          status: 409,
          code: "BOARD_CHANGED",
        }),
      ),
  ],
  [
    "the storing",
    () => {
      proposeRoute.mockResolvedValue(partly);
      applyRoute.mockRejectedValue(new RevisionConflictError("changed"));
    },
  ],
])(
  "says that the board changed during %s and offers to route again",
  async (_, change) => {
    change();
    await press("Route");
    expect(host.textContent).toContain(
      "The board changed while it was being routed, so nothing was routed.",
    );
    proposeRoute.mockResolvedValue(partly);
    applyRoute.mockResolvedValue();
    await press("Route again");
    await show({ projection: withTrack });
    expect(host.textContent).toContain("1 of 2 connections routed");
  },
);

it("routes the same again although an edit during the run selected a part", async () => {
  proposeRoute.mockImplementation(untilAborted);
  await press("Route");
  const selection = { ...nothing, placementIds: new Set(["r1"]) };
  await show({ projection: withTrack, selection });
  await press("Cancel");
  expect(host.textContent).toContain("1 open connection");
  expect(host.textContent).not.toContain("Net VIN");
  // A selection made after the run counts.
  await show({
    projection: withTrack,
    selection: { ...nothing, placementIds: new Set(["r2"]) },
  });
  expect(host.textContent).toContain("Net VIN: 1 open connection");
});

it("does not claim that nothing was routed when the answer to the command is lost", async () => {
  proposeRoute.mockResolvedValue(partly);
  applyRoute.mockRejectedValue(new TypeError("Failed to fetch"));
  await press("Route");
  expect(host.textContent).toContain("look at the board");
  expect(host.textContent).not.toContain("Nothing was routed");
});

it("stops and says so when the user leaves the board", async () => {
  proposeRoute.mockImplementation(untilAborted);
  await press("Route");
  await show({ designId: "b" });
  expect(proposeRoute.mock.calls[0]![2].aborted).toBe(true);
  expect(useToastStore.getState().toasts).toHaveLength(1);
  expect(button("Route")).toBeDefined();
});

it("starts from the context menu for exactly these nets", async () => {
  await act(async () => autoroute.close());
  proposeRoute.mockResolvedValue({ ...partly, routed: 1, failed: [] });
  await act(async () => autoroute.routeNets(new Set(["gnd"])));
  expect(proposeRoute.mock.calls[0]![1]).toEqual({
    netIds: ["gnd"],
    mayRemove: false,
  });
  await show({ projection: withTrack });
  expect(host.textContent).toContain("The connection is routed");
  // These nets are done, so the panel goes on to the rest of the board.
  expect(host.textContent).toContain("1 open connection");
  expect(button("Route")).toBeDefined();
});
