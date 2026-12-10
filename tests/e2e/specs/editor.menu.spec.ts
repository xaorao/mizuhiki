/**
 * The block "More" menu as a menu button (WAI-ARIA APG): opening puts focus on the first item, the arrow keys, Home and
 * End move through the items, Escape closes and returns focus to the button, Tab closes and moves on. On a phone the
 * menu of the last block opens upwards, clear of the tab bar.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";
import { evidence } from "./evidence";

test.use({ actionTimeout: 60_000 });
const focused = (p: Page) => p.evaluate(() => document.activeElement?.textContent.trim() ?? "");

test("block menu by keyboard: focus moves into it, arrows, Home, End, Escape and Tab", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "keyboard; the phone case is below");
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);
  await expect(page.getByRole("heading", { name: "My page" })).toBeVisible();
  const first = page.locator("ol li[data-block]").first();
  const more = first.getByRole("button", { name: /More for/ });
  const menu = page.getByRole("menu");

  await more.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await page.waitForTimeout(300); // the pop-in animation
  await evidence(page, info, "sw05-open");
  expect(await focused(page)).toBe("Edit settings");
  // The first block cannot move up, so that item is skipped.
  await page.keyboard.press("ArrowDown");
  expect(await focused(page)).toBe("Move down");
  await page.keyboard.press("End");
  expect(await focused(page)).toBe("Delete");
  await page.keyboard.press("ArrowDown");
  expect(await focused(page)).toBe("Edit settings");
  await page.keyboard.press("ArrowUp");
  expect(await focused(page)).toBe("Delete");
  await page.keyboard.press("Home");
  expect(await focused(page)).toBe("Edit settings");

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  await expect(more).toHaveAttribute("aria-expanded", "false");

  // Arrow Up on the button opens at the last item; Tab leaves and closes.
  await page.keyboard.press("ArrowUp");
  expect(await focused(page)).toBe("Delete");
  await page.keyboard.press("Tab");
  await expect(menu).toBeHidden();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);

  // Choosing an item by keyboard: Delete opens the archive question with focus on Archive.
  await more.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(first.getByRole("button", { name: "Archive" })).toBeFocused();
  await evidence(page, info, "sw05-delete");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(more).toBeFocused();
});

test("phone: the last block's menu stays clear of the tab bar and every item can be tapped", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "phone layout");
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);
  await expect(page.getByRole("heading", { name: "My page" })).toBeVisible();
  const last = page.locator("ol li[data-block]").last();
  await last.getByRole("button", { name: /More for/ }).click();
  const menu = page.getByRole("menu");
  // Above or below, whichever has room: the page now leaves space under its last block for the Preview button, so
  // the menu may fit below (QA round 2). What matters is that all of it is above the tab bar.
  await expect(menu).toHaveAttribute("data-placement", /^(above|below)$/);
  await page.waitForTimeout(300); // the pop-in animation
  await evidence(page, info, "sw05-phone-last");
  const tabbar = await page.getByRole("navigation", { name: "Owner sections" }).boundingBox();
  const box = await menu.boundingBox();
  expect(box && tabbar && box.y + box.height).toBeLessThanOrEqual(tabbar?.y ?? 0);
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect(last.getByRole("button", { name: "Archive" })).toBeVisible();
});
