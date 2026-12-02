/**
 * The When step says at once when an opening time has passed or is too soon (it used to wait for the last step),
 * and the plan read back before any guardian is confirmed speaks of them in agreeing words.
 * Only a draft is made, and it is deleted at the end: nothing is set on QoreChain.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 60_000 });

test("step 2 refuses a time in the past where it is picked", async ({ page }, info) => {
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-cap-owner", "mzk-e2e-capown");
  await restoreInBrowser(page, owner.phrase);
  if (info.project.name === "phone") {
    await page.getByRole("navigation", { name: "Owner sections" }).last().getByRole("button", { name: "More" }).click();
    await page.getByRole("dialog", { name: "Everything" }).getByRole("link", { name: "Capsules" }).click();
  } else await page.getByRole("link", { name: "Capsules" }).filter({ visible: true }).first().click();
  await page.waitForURL("**/app/capsules");
  await page.getByRole("link", { name: "New capsule" }).first().click();
  await page.getByLabel("Name of the capsule").fill("Past date check");
  await page.waitForURL(/\/app\/capsules\/[0-9a-f]{64}$/, { timeout: 30_000 });

  await page.getByRole("button", { name: /^(2 )?When / }).click();
  await page.getByRole("button", { name: "At a set time" }).click();
  const opens = page.getByLabel("Opens on");
  await opens.fill("2020-01-01T09:00");
  await expect(page.getByText("That time has passed. Choose a time at least five minutes from now.")).toBeVisible();
  await expect(opens).toHaveAttribute("aria-invalid", "true");
  await opens.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: info.outputPath("step2-past.png") });

  // Two minutes ahead is still too soon; a day ahead is fine.
  const local = (ms: number) => {
    const d = new Date(Date.now() + ms);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  };
  await opens.fill(local(2 * 60_000));
  await expect(page.getByText("Choose a time at least five minutes from now.", { exact: true })).toBeVisible();
  await opens.fill(local(86_400_000));
  await expect(opens).not.toHaveAttribute("aria-invalid", "true");

  // The plan, read back with no guardian confirmed yet.
  await page.getByRole("button", { name: /^4\s*Confirm your plan/ }).click();
  await expect(page.getByText("Your guardians hold the key pieces and hand them over at that time.")).toBeVisible();
  await expect(page.getByText(/guardians holds/)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("step4.png") });

  await page.getByRole("button", { name: "Delete draft" }).click();
  await page.getByRole("dialog", { name: "Delete this draft?" }).getByRole("button", { name: "Delete" }).click();
  await page.waitForURL("**/app/capsules");
});
