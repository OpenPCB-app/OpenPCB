import { expect, test, type APIRequestContext } from "@playwright/test";
import type {
  DesignerCommand,
  DesignerDispatchResult,
} from "../../src/sdks/designer";
import { commandResult, openDesign, waitForCommand } from "./support/net-identity-browser";

const API = "/api/modules/designer";

async function createDesign(request: APIRequestContext, name: string): Promise<string> {
  const response = await request.post(`${API}/designs`, { data: { name } });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { data: { design: { id: string } } }).data.design.id;
}

/** A write from outside the page, as an MCP client makes it. */
async function outsideEdit(
  request: APIRequestContext,
  designId: string,
  baseRevision: number,
  command: DesignerCommand,
): Promise<void> {
  const response = await request.post(`${API}/designs/${designId}/commands`, {
    data: {
      commandId: crypto.randomUUID(), sessionId: "e2e-outside", aggregateId: designId,
      baseRevision, issuedAt: Date.now(), command,
    },
  });
  const { data } = (await response.json()) as { data: { result: DesignerDispatchResult } };
  expect(data.result.ok, JSON.stringify(data.result)).toBe(true);
}

test("the open editor follows edits and deletion made outside it", async ({ page, request }) => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const name = `Live ${suffix}`;
  const id = await createDesign(request, name);
  const label = (text: string, x: number): DesignerCommand =>
    ({ type: "upsert_label", text, positionNm: { x, y: 0 } });
  await outsideEdit(request, id, 0, label("BEFORE", 0));
  await openDesign(page, name);
  await page.getByRole("group", { name: "Outline view" })
    .getByRole("button", { name: "Labels", exact: true }).click();
  const row = (text: string) =>
    page.getByRole("button").filter({ has: page.locator(`span[title="${text}"]`) });
  await expect(row("BEFORE")).toBeVisible();

  await outsideEdit(request, id, 1, label("OUTSIDE", 20_000_000));
  await expect(row("OUTSIDE")).toBeVisible();

  await row("OUTSIDE").click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Rename/ }).click();
  const input = page.getByRole("textbox", { name: "Rename", exact: true });
  await input.fill("MINE");
  const acknowledged = waitForCommand(page, (command) => command.type === "upsert_label");
  await input.press("Enter");
  expect(await commandResult(await acknowledged)).toMatchObject({ ok: true, revision: 3 });

  await page.getByRole("tab", { name: "PCB", exact: true }).click();
  await expect(page.locator("canvas").first()).toBeVisible();
  const board = page.waitForResponse((response) => response.url().endsWith(`${id}/projection/pcb`));
  await outsideEdit(request, id, 3, { type: "pcb_add_free_hole", centerMm: { x: 3, y: 4 }, drillMm: 1 });
  const { data } = (await (await board).json()) as { data: { projection: { revision: number; freeHoles: unknown[] } } };
  expect(data.projection).toMatchObject({ revision: 4, freeHoles: [expect.anything()] });

  expect((await request.delete(`${API}/designs/${id}`)).status()).toBe(204);
  await expect(page.getByText(`${name} was deleted elsewhere`)).toBeVisible();
  await expect(page.getByRole("heading", { name: "No design open" })).toBeVisible();
});
