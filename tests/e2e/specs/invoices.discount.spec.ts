/**
 * A discount larger than the subtotal is refused where it is typed, with the subtotal named, and no total is shown
 * for it: never "Discount -999 fUSD" beside "Total 0 fUSD".
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 60_000 });

async function newInvoice(o: Page): Promise<void> {
  if (test.info().project.name === "phone") {
    await o.getByRole("navigation", { name: "Owner sections" }).last().getByRole("button", { name: "More" }).click();
    await o.getByRole("dialog", { name: "Everything" }).getByRole("link", { name: "Invoices" }).click();
  } else await o.getByRole("link", { name: "Invoices" }).first().click();
  await o.waitForURL("**/app/invoices");
  await o.getByRole("link", { name: "New invoice" }).first().click();
}

test("a discount above the subtotal is refused at the field, with no made-up total", async ({ page }, info) => {
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);
  await newInvoice(page);
  await page.getByLabel("Item 1 name").fill("Brand design");
  await page.getByLabel("Price (fUSD)").first().fill("4");
  await page.getByLabel("Discount", { exact: true }).fill("999");

  const discount = page.getByLabel("Discount", { exact: true });
  await expect(discount).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("More than the subtotal (4 fUSD). Lower it to send.")).toBeVisible();
  await expect(page.getByText("0 fUSD", { exact: true })).toHaveCount(0);
  await discount.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: info.outputPath("over.png") });

  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("The discount is more than the subtotal (4 fUSD). Lower it to send.")).toBeVisible();
  await expect(page.getByText("The total must be above zero.")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: /is ready/ })).toHaveCount(0);

  // Within the subtotal it is an ordinary discount again.
  await discount.fill("1");
  await expect(discount).not.toHaveAttribute("aria-invalid", "true");
  await expect(page.getByLabel("Total 3 fUSD")).toBeVisible();
});
