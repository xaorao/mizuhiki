/**
 * The shop escrow end to end on testnet (ARCHITECTURE 8s, W7.4), each party in its own browser context: a seller
 * makes a product held by the escrow with a guaranteed refund; an account buyer pays with the Mizuhiki wallet; the
 * payment is in the contract, not with the seller; the seller's open dashboard seals the copy and records the
 * delivery on the contract; the buyer takes the payment back alone from the receipt, and the order follows the
 * contract. Source of truth: the escrow entry read from both QoreChain nodes, the seller's balance, the order record.
 */
import { test, expect } from "./fixtures";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { DENOMS, balanceOf, readEscrowEntry } from "@mizuhiki/chain";
import { personaPhrase } from "@mizuhiki/testnet";
import { API, ensureOwner, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 90_000, navigationTimeout: 90_000 });

const NAME = "mzk-escrow-e2e";
const BUYER = "mzk-escrow-e2e-buyer";

async function party(browser: Browser, problems: string[], tag: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`[${tag}] console.error: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  page.on("requestfailed", (r) => {
    const f = r.failure()?.errorText ?? "";
    if (!f.includes("ERR_ABORTED")) problems.push(`[${tag}] requestfailed: ${r.url()} ${f}`);
  });
  return { ctx, page };
}
const nav = (page: Page, label: string) =>
  page.getByRole("link", { name: label }).filter({ visible: true }).first().click();

interface OrderJson {
  status: string;
  escrow: { entryId: string; status: string; counts: boolean }[];
}
const order = async (ref: string) => (await (await fetch(`${API}/orders/${ref}`)).json()) as OrderJson;

test("escrow: the payment is held by the contract, delivered on chain, and taken back by the buyer alone", async ({
  browser,
  problems,
}, info) => {
  test.skip(info.project.name !== "desktop", "multi-party run; the phone layout is captured inside it");
  test.setTimeout(1_200_000);
  const seller = await ensureOwner("escrow-e2e-seller", NAME);
  await ensureOwner("escrow-e2e-buyer", BUYER);
  const title = `Held loops ${Date.now().toString(36)}`;

  // ---- the seller: a product held by the escrow, delivered within 2 days, refund guaranteed for 7
  const S = await party(browser, problems, "seller");
  await restoreInBrowser(S.page, personaPhrase("escrow-e2e-seller"));
  await nav(S.page, "Shop");
  await S.page.getByRole("link", { name: "New product" }).first().click();
  await S.page.getByLabel("Name").fill(title);
  await S.page.getByRole("radio", { name: /Digital file/ }).click();
  await S.page.getByRole("group", { name: "Token" }).getByRole("button", { name: "QOR" }).click();
  await S.page.getByLabel("Price").fill("0.02");
  await S.page.getByRole("button", { name: "Next: Customise" }).click();
  await S.page.waitForURL(/\/app\/shop\/pr[0-9a-f]+/, { timeout: 60_000 });
  // New products hold the payment in the escrow by default.
  await expect(S.page.getByRole("switch", { name: "Hold the payment until you deliver" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await S.page.getByLabel("Deliver within this many days").fill("2");
  await S.page.getByRole("switch", { name: "Offer refunds for this product" }).click();
  await S.page.getByLabel("Refund period in days").fill("7");
  await S.page.getByRole("switch", { name: /Guaranteed: the buyer can take it back alone/ }).click();
  await expect(S.page.getByText(/The contract enforces it/)).toBeVisible();
  await S.page.screenshot({ path: info.outputPath("1-editor-escrow.png"), animations: "disabled" });
  await S.page.getByRole("tab", { name: "Content" }).click();
  await S.page.getByLabel("Text").first().fill("Held loops, delivered through the escrow.");
  await S.page
    .getByRole("button", { name: /^Publish/ })
    .first()
    .click();
  await expect(S.page.getByText("Your product is live.")).toBeVisible({ timeout: 120_000 });
  await S.page.getByRole("tab", { name: "Share" }).click();
  await S.page.getByRole("button", { name: "Add button" }).click();
  await expect(S.page.getByText(/Added|on your page/i).first()).toBeVisible({ timeout: 120_000 });
  // The seller keeps Sales open: their device seals paid orders and records each delivery on the contract.
  await nav(S.page, "Shop");
  await S.page.getByRole("tab", { name: /Sales/ }).click();

  // ---- the buyer: the product page says the payment is held; pays with the Mizuhiki wallet
  const B = await party(browser, problems, "buyer");
  await restoreInBrowser(B.page, personaPhrase("escrow-e2e-buyer"));
  await B.page.goto(`/@${NAME}`);
  await B.page
    .getByRole("link", { name: new RegExp(title) })
    .first()
    .click();
  await B.page.waitForURL(new RegExp(`/@${NAME}/p/`));
  await expect(B.page.getByTestId("escrow-promise")).toContainText("held by a contract until it is delivered");
  await expect(B.page.getByText(/Guaranteed by the contract/)).toBeVisible();
  await B.page.screenshot({ path: info.outputPath("2-product-escrow.png"), animations: "disabled" });
  await B.page
    .getByRole("button", { name: /I want this/ })
    .first()
    .click();
  await B.page.waitForURL(new RegExp(`/@${NAME}/checkout`));
  await expect(B.page.getByTestId("escrow-checkout")).toContainText("Held by a contract until delivered");
  const unlock = B.page.getByLabel("Device passphrase");
  await B.page.getByRole("radio", { name: /My Mizuhiki account/ }).click();
  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill("lantern river maple tea");
    await B.page.getByRole("button", { name: "Unlock" }).click();
  }
  await B.page.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
  const sellerBefore = await balanceOf(seller.address, DENOMS.QOR.denom);
  await B.page.getByRole("button", { name: /^Pay 0\.02 QOR/ }).click();
  await B.page.waitForURL(/\/library\/[A-Za-z0-9_-]{22}/, { timeout: 180_000 });
  const ref = /library\/([A-Za-z0-9_-]{22})/.exec(B.page.url())?.[1] ?? "";

  // Source of truth: the payment is held by the contract and counts for this order; the seller has not got it.
  await expect.poll(async () => (await order(ref)).escrow[0]?.status ?? "none", { timeout: 120_000 }).not.toBe("none");
  const entryId = (await order(ref)).escrow[0]?.entryId as `0x${string}`;
  expect((await order(ref)).escrow[0]?.counts).toBe(true);
  expect(await balanceOf(seller.address, DENOMS.QOR.denom)).toBe(sellerBefore);

  // The seller's open dashboard seals it and records the delivery on the contract.
  await expect
    .poll(async () => (await readEscrowEntry(entryId)).status, { timeout: 300_000, intervals: [3000] })
    .toBe("delivered");
  // The delivery is recorded on the contract first, then handed over: the order follows a moment later.
  await expect.poll(async () => (await order(ref)).status, { timeout: 120_000, intervals: [2000] }).toBe("delivered");
  await expect(S.page.getByTestId("sale-escrow").first()).toBeVisible({ timeout: 120_000 });
  await S.page.screenshot({ path: info.outputPath("3-sales-escrow.png"), animations: "disabled" });

  // ---- the receipt reads the entry from the chain and offers the guaranteed refund
  await B.page.getByRole("link", { name: "Receipt" }).first().click();
  await B.page.waitForURL(/\/library\/[A-Za-z0-9_-]{22}\/receipt/);
  const box = B.page.getByTestId("escrow-entry").first();
  await expect(box).toHaveAttribute("data-status", "delivered", { timeout: 90_000 });
  await expect(box).toContainText("until then you can take it back, no questions asked");
  await B.page.screenshot({ path: info.outputPath("4-receipt-held.png"), animations: "disabled", fullPage: true });
  await box.getByRole("button", { name: "Get my money back" }).click();
  await expect(box).toHaveAttribute("data-status", "refunded", { timeout: 180_000 });
  await expect(box).toContainText("sent back to you");
  await B.page.screenshot({ path: info.outputPath("5-receipt-refunded.png"), animations: "disabled", fullPage: true });

  // Source of truth: the contract gave it all back, the seller never got it, and the order follows the contract.
  const after = await readEscrowEntry(entryId);
  expect(after.status).toBe("refunded");
  expect(after.refunded).toBe(20_000n);
  expect(await balanceOf(seller.address, DENOMS.QOR.denom)).toBeLessThanOrEqual(sellerBefore);
  await expect.poll(async () => (await order(ref)).status, { timeout: 240_000, intervals: [5000] }).toBe("refunded");

  // The receipt on a phone.
  await B.page.setViewportSize({ width: 390, height: 844 });
  await B.page.reload();
  await expect(B.page.getByTestId("escrow-entry").first()).toHaveAttribute("data-status", "refunded", {
    timeout: 90_000,
  });
  await B.page.screenshot({ path: info.outputPath("6-receipt-phone.png"), animations: "disabled", fullPage: true });
  const [sw, iw] = await B.page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(sw).toBeLessThanOrEqual(iw);
});
