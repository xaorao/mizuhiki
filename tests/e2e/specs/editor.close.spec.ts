/**
 * An edit made just before the tab closes is not lost: the draft is saved 800 ms after the last change, and at once
 * (sealed, as one keepalive request) when the page is hidden or closed. While a change is not stored yet the editor
 * says so ("Saving…") instead of showing nothing.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";
import { evidence } from "./evidence";

test.use({ actionTimeout: 60_000 });
const NAME = "mzk-e2e-editor";
const titles = (p: Page) => p.locator("ol li[data-block]").getByLabel("Title", { exact: true });

async function editThenClose(page: Page, info: Parameters<typeof evidence>[1], title: string, shot: string) {
  await expect(page.getByRole("heading", { name: "My page" })).toBeVisible();
  await expect(page.getByText("Published", { exact: true })).toBeVisible();
  await titles(page).first().fill(title);
  // Well inside the 800 ms autosave delay.
  await page.waitForTimeout(150);
  await evidence(page, info, shot);
  await expect(page.getByText("Saving…")).toBeVisible();
}

test("closing the tab 150 ms after an edit keeps the edit", async ({ page, context }, info) => {
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", NAME);
  await restoreInBrowser(page, owner.phrase);
  const title = `Kept on close ${Date.now().toString(36)}`;
  await editThenClose(page, info, title, "ed18-pending");
  await page.close();

  const again = await context.newPage();
  await gotoUnlocked(again, "/app");
  await expect(titles(again).first()).toHaveValue(title);
  await expect(again.getByText("Draft · not published yet")).toBeVisible();
  await evidence(again, info, "ed18-reopened");
});
