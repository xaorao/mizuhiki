/**
 * Archive and Restore: a block comes back from the archive switched on or off as it was, and the archive and the
 * Restore message say which.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";
import { evidence } from "./evidence";

test.use({ actionTimeout: 60_000 });

test("a block archived while on comes back on, and the archive says so", async ({ page }, info) => {
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);
  await expect(page.getByRole("heading", { name: "My page" })).toBeVisible();
  const blocks = page.locator("ol li[data-block]");
  const pay = blocks.filter({ has: page.locator('input[value="Pay Kinari"]') });
  await expect(pay.getByRole("switch")).toHaveAttribute("aria-checked", "true");

  await pay.getByRole("button", { name: /More for/ }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await pay.getByRole("button", { name: "Archive" }).click();
  await expect(blocks).toHaveCount(1);
  await page.getByRole("button", { name: /View archive/ }).click();
  const row = page
    .locator("li")
    .filter({ hasText: "Pay Kinari" })
    .filter({ has: page.getByRole("button", { name: "Restore" }) });
  await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await evidence(page, info, "ed20-archive");
  await expect(row.getByText("Comes back switched on")).toBeVisible();

  await row.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("Pay Kinari is back on your page, switched on")).toBeVisible();
  await expect(blocks).toHaveCount(2);
  const back = blocks.filter({ has: page.locator('input[value="Pay Kinari"]') });
  await expect(back.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  await back.scrollIntoViewIfNeeded();
  await evidence(page, info, "ed20-restored");

  // Switched off, archived, restored: it stays off, and the message says how to show it.
  await expect(page.getByText("Pay Kinari is back on your page, switched on")).toBeHidden({ timeout: 15_000 });
  await back.getByRole("switch").click();
  await back.getByRole("button", { name: /More for/ }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await back.getByRole("button", { name: "Archive" }).click();
  await expect(row.getByText("Comes back switched off")).toBeVisible();
  await row.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("Pay Kinari is back, switched off. Switch it on to show it on your page.")).toBeVisible();
  await expect(blocks.filter({ has: page.locator('input[value="Pay Kinari"]') }).getByRole("switch")).toHaveAttribute(
    "aria-checked",
    "false",
  );
});
