/**
 * Settings > Claim another name checks the name while it is typed and shows the exact name it would claim before
 * anything is sent: "has space" is shown as @hasspace with a note saying why, a reserved or short name is refused at
 * once, and a slow answer about a name the person already changed never replaces the answer for the current one.
 * Nothing here is claimed: the two chain transactions are never started (the button is checked, not pressed).
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 60_000 });

async function openClaim(page: Page) {
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);
  if (test.info().project.name === "phone") {
    await page.getByRole("navigation", { name: "Owner sections" }).last().getByRole("button", { name: "More" }).click();
    await page.getByRole("dialog", { name: "Everything" }).getByRole("link", { name: "Settings" }).click();
  } else await page.getByRole("link", { name: "Settings" }).filter({ visible: true }).first().click();
  await page.waitForURL("**/app/settings");
  await page.getByRole("button", { name: "Claim another name" }).click();
  return page.getByRole("dialog", { name: "Claim another name" });
}

test("the claim field shows the exact name it would claim, and checks it live", async ({ page }, info) => {
  test.setTimeout(300_000);
  const d = await openClaim(page);
  const field = d.getByLabel("New name");
  const submit = d.locator("button[type=submit]");

  await field.fill("has space");
  await expect(field).toHaveValue("hasspace");
  await expect(d.getByText(/Shown as @hasspace/)).toBeVisible();
  // QoreChain says nobody holds it: the exact name is named, Claim opens up, and nothing has been sent.
  await expect(d.getByText("@hasspace is available")).toBeVisible({ timeout: 30_000 });
  await expect(submit).toBeEnabled();
  await page.screenshot({ path: info.outputPath("has-space.png") });

  // Typed key by key, the space is left out as it is pressed, and the note stays while the person types on.
  await field.fill("");
  await field.pressSequentially("my name");
  await expect(field).toHaveValue("myname");
  await expect(d.getByText(/Shown as @myname/)).toBeVisible();

  await field.fill("UPPER");
  await expect(field).toHaveValue("upper");
  await expect(d.getByText(/Shown as @upper/)).toBeVisible();
  await expect(d.getByText("@upper is available")).toBeVisible({ timeout: 30_000 });

  await field.fill("admin");
  await expect(d.getByText("That name is reserved")).toBeVisible();
  // A name typed afresh, exactly as it will be claimed, carries no note.
  await expect(d.getByText(/Shown as/)).toHaveCount(0);
  await expect(submit).toBeDisabled();

  await field.fill("x");
  await expect(d.getByText("Usernames must be 3 characters or longer")).toBeVisible();
  await expect(submit).toBeDisabled();

  await field.fill("aria");
  await expect(d.getByText("That's taken.")).toBeVisible({ timeout: 30_000 });
  await expect(submit).toBeDisabled();
  await page.screenshot({ path: info.outputPath("taken.png") });
});

test("a slow answer about an earlier name never replaces the answer for the name typed now", async ({ page }, info) => {
  test.setTimeout(300_000);
  const d = await openClaim(page);
  // QoreChain answers slowly from here on.
  await page.route(/qore\.host|qore\.network|qorechain/, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue().catch(() => undefined);
  });
  const field = d.getByLabel("New name");
  await field.fill("aria");
  await field.press("Enter");
  await page.waitForTimeout(600);
  await field.fill("admin");
  await field.press("Enter");
  await expect(d.getByText("That name is reserved")).toBeVisible();
  // Long enough for every slow answer about "aria" to arrive.
  await page.waitForTimeout(25_000);
  await expect(d.getByText("That name is reserved")).toBeVisible();
  await expect(d.getByText(/taken/)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("slow.png") });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
