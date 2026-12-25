import { expect, test, type Page } from "@playwright/test";
import type { RouteProposal } from "../../src/modules/designer/backend/routing/route-proposal";
import { board, mapCanvas, openBoard, send } from "./support/two-part-board";

/* The local autorouter as a person uses it: one button, one undo step. */

const panel = (page: Page) => page.getByTestId("pcb-route-panel");
const openPanel = (page: Page) =>
  page.getByRole("button", { name: "Autoroute", exact: true }).click();

test("routes the board from the toolbar, and one undo brings the airwires back", async ({
  page,
}) => {
  const { id } = await openBoard(page);
  const before = await board(page, id);
  expect(before.ratsnest.length).toBeGreaterThan(0);

  await openPanel(page);
  await expect(panel(page)).toContainText(/open connection/);
  await panel(page).getByRole("button", { name: "Route", exact: true }).click();
  await expect(panel(page)).toContainText(/connections? (is )?routed/, {
    timeout: 60_000,
  });
  await expect(
    panel(page).getByRole("list", { name: "Not routed" }),
  ).toHaveCount(0);

  const routed = await board(page, id);
  expect(routed.ratsnest).toEqual([]);
  expect(routed.traces.length).toBeGreaterThan(before.traces.length);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(panel(page)).toContainText(/open connection/);
  const undone = await board(page, id);
  expect(undone.ratsnest).toHaveLength(before.ratsnest.length);
  expect(undone.traces.map((trace) => trace.id)).toEqual(
    before.traces.map((trace) => trace.id),
  );
});

test("an airwire's menu routes its net", async ({ page }) => {
  const { id, at } = await openBoard(page);
  const [airwire] = (await board(page, id)).ratsnest;
  const { x, y } = at({
    x: airwire!.fromMm.x * 0.6 + airwire!.toMm.x * 0.4,
    y: airwire!.fromMm.y * 0.6 + airwire!.toMm.y * 0.4,
  });
  await page.mouse.click(x, y, { button: "right" });
  await page.getByRole("menuitem", { name: "Route this net (GND)" }).click();
  await expect(panel(page)).toContainText(/connections? (is )?routed/, {
    timeout: 60_000,
  });
  expect((await board(page, id)).ratsnest).toEqual([]);
});

test("names what stays open and shows the place", async ({ page }) => {
  const scene = await openBoard(page);
  await send(page, scene.id, {
    type: "pcb_add_keepout",
    layers: ["F.Cu", "B.Cu"],
    pointsMm: [
      { x: 2, y: -100 },
      { x: 4, y: -100 },
      { x: 4, y: 100 },
      { x: 2, y: 100 },
    ],
    restrictions: {
      tracks: true,
      vias: true,
      pads: false,
      copperPour: false,
      footprints: false,
    },
  });
  await openPanel(page);
  const answer = page.waitForResponse("**/pcb/route-proposal");
  await panel(page).getByRole("button", { name: "Route", exact: true }).click();
  const failures = panel(page).getByRole("list", { name: "Not routed" });
  await expect(failures).toContainText("GND", { timeout: 60_000 });
  await expect(failures).toContainText("keepout");

  const { data } = (await (await answer).json()) as { data: RouteProposal };
  await failures.getByRole("button").first().click();
  const place = (await mapCanvas(page, scene.canvas)).at(
    data.failed[0]!.stuckAt,
  );
  const free = (await scene.canvas.boundingBox())!;
  const hidden = (await panel(page).boundingBox())!;
  // In the middle of what the panel leaves free.
  expect(Math.abs(place.x - (free.x + hidden.x) / 2)).toBeLessThan(20);
  expect(Math.abs(place.y - (free.y + free.height / 2))).toBeLessThan(20);
});

test("a board that changed meanwhile gets no tracks", async ({ page }) => {
  const { id } = await openBoard(page);
  const before = await board(page, id);
  await page.route("**/pcb/route-proposal", async (route) => {
    const response = await route.fetch();
    await send(page, id, {
      type: "pcb_add_free_hole",
      centerMm: { x: 0, y: -10 },
      drillMm: 3.2,
    });
    await route.fulfill({ response });
  });
  await openPanel(page);
  await panel(page).getByRole("button", { name: "Route", exact: true }).click();
  await expect(panel(page)).toContainText(
    "The board changed while it was being routed",
    { timeout: 60_000 },
  );
  expect((await board(page, id)).traces).toEqual(before.traces);

  await page.unroute("**/pcb/route-proposal");
  await panel(page)
    .getByRole("button", { name: "Route again", exact: true })
    .click();
  await expect(panel(page)).toContainText(/connections? (is )?routed/, {
    timeout: 60_000,
  });
});
