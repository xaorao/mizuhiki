/**
 * An empty "Add a recovery contact" field asks for a recovery contact, in its own words, not for "the pass" (the copy
 * it used to borrow from passes). Nothing is sent: the invite is refused before anyone is looked up.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 60_000 });

test("an empty recovery contact asks for a recovery contact", async ({ page }, info) => {
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);
  if (info.project.name === "phone") {
    await page.getByRole("navigation", { name: "Owner sections" }).last().getByRole("button", { name: "More" }).click();
    await page.getByRole("dialog", { name: "Everything" }).getByRole("link", { name: "Spare key" }).click();
  } else await page.getByRole("link", { name: "Spare key" }).filter({ visible: true }).first().click();
  await page.getByRole("button", { name: "Add a contact" }).click();
  const add = page.getByRole("dialog", { name: "Add a recovery contact" });
  await add.getByRole("button", { name: "Send invite" }).click();
  await expect(add.getByText("Say who your recovery contact is.")).toBeVisible();
  await expect(add.getByText(/pass/)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("empty.png") });

  await add.getByLabel("Their @name or address").fill("hi there");
  await add.getByRole("button", { name: "Send invite" }).click();
  await expect(add.getByText("Use an @name or a qor1… address.")).toBeVisible();
});
