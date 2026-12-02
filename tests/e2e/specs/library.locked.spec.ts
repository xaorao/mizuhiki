/**
 * A locked account's Library says only that it is locked: the unlock box, and not "You haven't bought anything"
 * (which it cannot know until the account's purchases can be read). After unlocking, the real state shows.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

const PASS = "lantern river maple tea";

test("library: a locked account sees the unlock box and no 'nothing bought' claim until it unlocks", async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  const buyer = await ensureOwner("e2e-visitor", "mzk-e2e-visitor");
  await restoreInBrowser(page, buyer.phrase);
  // A full load locks the account (the keys live only in memory).
  await page.goto("/library");
  const unlock = page.getByLabel("Unlock to see your account's purchases");
  await expect(unlock).toBeVisible({ timeout: 30_000 });
  // Give the page the time it takes to decide what to say about purchases; then it must still say nothing false.
  await page.waitForTimeout(2500);
  await expect(page.getByText("You haven't bought anything")).toHaveCount(0);
  await expect(page.getByText("Once you do, it shows up here")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("library-locked.png"), fullPage: true });

  await unlock.fill(PASS);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Account", { exact: false }).first()).toBeVisible({ timeout: 30_000 });
  await expect(unlock).toHaveCount(0);
  // Unlocked, the real state: this account has bought nothing on this API.
  await expect(page.getByText("You haven't bought anything")).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: info.outputPath("library-unlocked.png"), fullPage: true });
});
