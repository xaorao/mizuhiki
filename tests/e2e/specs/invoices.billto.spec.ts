/**
 * "Bill to" carries only what the chosen kind says. A @name looked up and then abandoned for "An address" must not
 * reappear in the share window ("Send to @nobody…"), and an address typed and then abandoned for "A Mizuhiki @name"
 * must not stand in for the missing @name.
 */
import type { Page } from "@playwright/test";
import { ensurePersona } from "@mizuhiki/testnet";
import { test, expect } from "./fixtures";
import { ensureOwner, publishCard, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 60_000 });

const billTo = (o: Page, kind: string) =>
  o.getByRole("group", { name: "Bill to" }).getByRole("button", { name: kind, exact: true }).click();

async function newInvoice(o: Page): Promise<void> {
  if (test.info().project.name === "phone") {
    // Phones reach Invoices through More.
    await o.getByRole("navigation", { name: "Owner sections" }).last().getByRole("button", { name: "More" }).click();
    await o.getByRole("dialog", { name: "Everything" }).getByRole("link", { name: "Invoices" }).click();
  } else await o.getByRole("link", { name: "Invoices" }).first().click();
  await o.waitForURL("**/app/invoices");
  await o.getByRole("link", { name: "New invoice" }).first().click();
  await o.getByLabel("Item 1 name").fill("Bill-to switch");
  await o.getByLabel("Price (fUSD)").first().fill("0.5");
}

test("a @name abandoned for an address is gone from the invoice and the share window", async ({ page }, info) => {
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  const payer = await ensurePersona("e2e-visitor", { name: "mzk-e2e-visitor" });
  await publishCard(payer);
  await restoreInBrowser(page, owner.phrase);
  await newInvoice(page);

  await billTo(page, "A Mizuhiki @name");
  await page.getByLabel("Their @name").fill("nobody-zz-999");
  await page.getByLabel("Their @name").blur();
  await expect(page.getByText("Nobody has @nobody-zz-999 yet. Send it as a link instead.")).toBeVisible();

  await billTo(page, "An address");
  await page.getByLabel("Their QoreChain address").fill(payer.address);
  // Back to @name for a moment: the field starts empty, not with the abandoned name.
  await billTo(page, "A Mizuhiki @name");
  await expect(page.getByLabel("Their @name")).toHaveValue("");
  await expect(page.getByText(/nobody-zz-999/)).toHaveCount(0);
  await billTo(page, "An address");
  await page.getByLabel("Their QoreChain address").fill(payer.address);

  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.getByText(payer.address)).toBeVisible();
  await expect(page.getByText(/nobody-zz-999/)).toHaveCount(0);
  await page.getByRole("button", { name: "Edit" }).click();

  await page.getByRole("button", { name: "Send", exact: true }).click();
  const share = page.getByRole("dialog", { name: /Invoice #\d{4} is ready/ });
  await expect(share.getByRole("button", { name: "Send to their Mizuhiki inbox" })).toBeVisible({ timeout: 60_000 });
  await expect(share.getByText(/nobody-zz-999/)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("share.png") });
  await share.getByRole("button", { name: "Done" }).click();

  // The list names the payer by the address, never by the abandoned @name.
  await page.waitForURL("**/app/invoices");
  await expect(page.getByText(/nobody-zz-999/)).toHaveCount(0);
});

test("an address abandoned for a @name does not stand in for the missing @name", async ({ page }) => {
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  const payer = await ensurePersona("e2e-visitor", { name: "mzk-e2e-visitor" });
  await publishCard(payer);
  await restoreInBrowser(page, owner.phrase);
  await newInvoice(page);

  await billTo(page, "An address");
  await page.getByLabel("Their QoreChain address").fill(payer.address);
  await billTo(page, "A Mizuhiki @name");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Pick a Mizuhiki @name to bill, or send it as a link.")).toBeVisible();
  await expect(page.getByRole("dialog", { name: /is ready/ })).toHaveCount(0);
});
