/**
 * An invoice page that is already open follows the invoice: when QoreChain confirms a payment, or the sender
 * cancels, a reader who is looking at the page sees it without reloading and loses the Pay button.
 *
 * The owner sends a real invoice through the app. The cancellation is the real API answering. The payment is the
 * one thing this spec stands in for: this API's own indexer is not running, so the page's read of the invoice is
 * answered with the confirmed payment a running indexer would list (same shape the API serves). The page does the
 * rest for real: it asks again by itself and reacts.
 */
import type { BrowserContext, Page } from "@playwright/test";
import { DENOMS } from "@mizuhiki/chain";
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";

/** Send a 0.5 fUSD invoice from the owner's browser and return the link it made. */
async function sendInvoice(o: Page, what: string): Promise<string> {
  await o.getByRole("link", { name: "Invoices" }).first().click();
  await o.waitForURL("**/app/invoices");
  await o.getByRole("link", { name: "New invoice" }).first().click();
  await o.getByLabel("Who it is for (optional, shown on the invoice)").fill("Live reader");
  await o.getByLabel("Item 1 name").fill(what);
  await o.getByLabel("Price (fUSD)").first().fill("0.5");
  await o.getByRole("button", { name: "Send", exact: true }).click();
  const share = o.getByRole("dialog", { name: /Invoice #\d{4} is ready/ });
  const link = (await share.innerText({ timeout: 60_000 })).match(
    /https?:\/\/[^\s]+\/i\/[a-z0-9]+#k=[A-Za-z0-9_-]+&n=\d+/,
  )?.[0];
  expect(link, "the share window names the link").toBeTruthy();
  await share.getByRole("button", { name: "Done" }).click();
  // The page that was sent, wherever this run serves the app from.
  const u = new URL(link ?? "");
  return `${u.pathname}${u.hash}`;
}

/** Count (and optionally alter) the page's reads of one invoice. */
async function watchInvoiceReads(ctx: BrowserContext, id: string, state: { reads: number; paid: boolean }) {
  await ctx.route(new RegExp(`/invoices/${id}$`), async (route) => {
    state.reads += 1;
    const res = await route.fetch();
    if (!state.paid || route.request().method() !== "GET") return route.fulfill({ response: res });
    const served = (await res.json()) as { owner: string; payments: unknown[] };
    served.payments = [
      {
        txHash: "9F2A6C1D4B7E80A35C9D12E4F6A8B0C2D4E6F80A1B3C5D7E9F1A3B5C7D9E1F30",
        from: "qor1payerofthisinvoice0000000000000000000",
        denom: DENOMS.fUSD.denom,
        amount: "500000",
        at: new Date().toISOString(),
      },
    ];
    return route.fulfill({ response: res, json: served });
  });
}

test("an open invoice page turns Paid by itself and loses its Pay button", async ({ browser }, info) => {
  test.skip(info.project.name !== "desktop", "two-party flow runs once; the phone look is in the next test");
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", OWNER);
  const octx = await browser.newContext();
  const o = await octx.newPage();
  await restoreInBrowser(o, owner.phrase);
  const link = await sendInvoice(o, "Live follow, paid");
  const id = link.split("#")[0]?.split("/").pop() ?? "";

  const rctx = await browser.newContext();
  const state = { reads: 0, paid: false };
  await watchInvoiceReads(rctx, id, state);
  const r = await rctx.newPage();
  await r.goto(link);
  await expect(r.getByRole("button", { name: /^Pay #\d{4}$/ })).toBeVisible({ timeout: 60_000 });
  await expect(r.getByRole("article").getByText("Due", { exact: true }).first()).toBeVisible();
  const readsWhenOpened = state.reads;
  await r.screenshot({ path: info.outputPath("reader-due.png"), fullPage: true });

  // Nothing changed: the page keeps asking, quietly, and keeps showing Due.
  await expect.poll(() => state.reads, { timeout: 30_000 }).toBeGreaterThan(readsWhenOpened);
  await expect(r.getByRole("button", { name: /^Pay #\d{4}$/ })).toBeVisible();

  // The payment is confirmed. The reader does nothing.
  state.paid = true;
  await expect(r.getByText("Paid on QoreChain")).toBeVisible({ timeout: 30_000 });
  await expect(r.getByRole("button", { name: /^Pay #\d{4}$/ })).toHaveCount(0);
  await expect(r.getByRole("link", { name: /^9F2A6C1D4B7E80A35/ })).toHaveAttribute("href", /explorer|tx|9F2A6C1D/i);
  await r.screenshot({ path: info.outputPath("reader-paid.png"), fullPage: true });

  // Paid is final: the page stops asking.
  const readsWhenPaid = state.reads;
  await r.waitForTimeout(20_000);
  expect(state.reads).toBe(readsWhenPaid);
  await octx.close();
  await rctx.close();
});

test("an open invoice page follows a cancellation, and sleeps while the tab is hidden", async ({ browser }, info) => {
  test.skip(info.project.name !== "desktop", "two-party flow runs once");
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", OWNER);
  const octx = await browser.newContext();
  const o = await octx.newPage();
  await restoreInBrowser(o, owner.phrase);
  const link = await sendInvoice(o, "Live follow, cancelled");
  const id = link.split("#")[0]?.split("/").pop() ?? "";

  const rctx = await browser.newContext();
  const state = { reads: 0, paid: false };
  await watchInvoiceReads(rctx, id, state);
  const r = await rctx.newPage();
  await r.goto(link);
  await expect(r.getByRole("button", { name: /^Pay #\d{4}$/ })).toBeVisible({ timeout: 60_000 });

  // A hidden tab asks for nothing; showing it again asks at once.
  const setVisibility = (v: "hidden" | "visible") =>
    r.evaluate((vis) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
      document.dispatchEvent(new Event("visibilitychange"));
    }, v);
  await setVisibility("hidden");
  const readsWhenHidden = state.reads;
  await r.waitForTimeout(20_000);
  expect(state.reads, "no reads while the page is hidden").toBe(readsWhenHidden);

  // The sender cancels it while the reader's tab is hidden, then the reader comes back.
  await o
    .getByRole("button", { name: /Live reader/ })
    .first()
    .click();
  await o
    .getByRole("dialog", { name: /Invoice #\d{4}/ })
    .getByRole("button", { name: "Cancel invoice" })
    .click();
  await expect(
    o
      .getByRole("row", { name: /Live reader/ })
      .first()
      .getByText("Cancelled"),
  ).toBeVisible({
    timeout: 30_000,
  });
  await setVisibility("visible");
  await expect(r.getByText("This invoice was cancelled")).toBeVisible({ timeout: 15_000 });
  expect(state.reads).toBeGreaterThan(readsWhenHidden);
  await expect(r.getByRole("button", { name: /^Pay #\d{4}$/ })).toHaveCount(0);
  await octx.close();
  await rctx.close();
});

test("the invoice page on a phone, Due and then Paid", async ({ browser }, info) => {
  test.skip(info.project.name !== "phone", "the phone look");
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", OWNER);
  const octx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const o = await octx.newPage();
  await restoreInBrowser(o, owner.phrase);
  const link = await sendInvoice(o, "Live follow on a phone");
  const id = link.split("#")[0]?.split("/").pop() ?? "";
  const rctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const state = { reads: 0, paid: false };
  await watchInvoiceReads(rctx, id, state);
  const r = await rctx.newPage();
  await r.goto(link);
  await expect(r.getByRole("button", { name: /^Pay #\d{4}$/ })).toBeVisible({ timeout: 60_000 });
  await r.screenshot({ path: info.outputPath("phone-due.png"), fullPage: true });
  state.paid = true;
  await expect(r.getByText("Paid on QoreChain")).toBeVisible({ timeout: 30_000 });
  await r.screenshot({ path: info.outputPath("phone-paid.png"), fullPage: true });
  expect(await r.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await octx.close();
  await rctx.close();
});
