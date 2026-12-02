/**
 * The pay sheet tells the truth and fits a thumb:
 * - the copy buttons in the manual review and the waiting screen are 44 px targets on a phone;
 * - a review that refuses a payment shows the refusal and no "Working it out…" beside it;
 * - a wrong device passphrase, then the right one, carries on with the wallet that was chosen;
 * - QoreX: the review says that a first payment may also pay for QoreX's key registration, and a QoreX that does not
 *   answer (locked) gets a hint after a few seconds.
 * Reads QoreChain only: nothing is sent.
 */
import { createQorexMock } from "@qorechain/qorex-wallet-mock";
import { test, expect } from "./fixtures";
import { NETWORK } from "@mizuhiki/chain";
import { personaPhrase } from "@mizuhiki/testnet";
import { ensureOwner, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
const PASS = "lantern river maple tea";

async function toMethods(p: import("@playwright/test").Page, amount: string, token?: string) {
  await p.getByRole("button", { name: /Pay Kinari/ }).click();
  const sheet = p.getByRole("dialog", { name: "Pay Kinari" });
  await sheet.getByLabel("Amount").fill(amount);
  if (token) await sheet.getByRole("button", { name: token }).click();
  await sheet.getByRole("button", { name: /^Continue · / }).click();
  return sheet;
}

test("pay sheet on a phone: the copy buttons in the review and the waiting screen are 44 px targets", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "phone", "phone");
  test.setTimeout(240_000);
  await ensureOwner("e2e-editor", OWNER);
  await page.goto(`/@${OWNER}`);
  await expect(page.getByText(/checked on QoreChain/)).toBeVisible({ timeout: 90_000 });
  const sheet = await toMethods(page, "0.1", "QOR (test)");
  await sheet.getByRole("radio", { name: /Copy address and memo/ }).click();
  const review = page.getByRole("dialog", { name: "Review" });
  await expect(review.getByRole("button", { name: /^Copy / }).first()).toBeVisible();
  const small = async (where: typeof review) =>
    where.getByRole("button", { name: /^Copy / }).evaluateAll((els) =>
      els
        .map((e) => {
          const b = e.getBoundingClientRect();
          return { name: e.getAttribute("aria-label"), w: Math.round(b.width), h: Math.round(b.height) };
        })
        .filter((b) => b.w < 44 || b.h < 44),
    );
  expect(await small(review), "review: copy buttons under 44 px").toEqual([]);
  await page.screenshot({ path: info.outputPath("phone-review-manual.png"), fullPage: true });
  await review.getByRole("button", { name: "I've sent it" }).click();
  const waiting = page.getByRole("dialog", { name: "Pay from any wallet" });
  await expect(waiting.getByRole("button", { name: /^Copy / }).first()).toBeVisible();
  expect(await small(waiting), "waiting: copy buttons under 44 px").toEqual([]);
  await page.screenshot({ path: info.outputPath("phone-waiting.png"), fullPage: true });
});

test("pay sheet: a refused review shows the refusal alone, and a wrong passphrase keeps the chosen wallet", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "runs once");
  test.setTimeout(300_000);
  await ensureOwner("e2e-editor", OWNER);
  const payer = await ensureOwner("e2e-visitor", "mzk-e2e-visitor");
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await restoreInBrowser(p, payer.phrase, PASS);
  // A full load locks the wallet, so the passphrase is asked in the sheet.
  await p.goto(`/@${OWNER}`);
  await expect(p.getByText(/checked on QoreChain/)).toBeVisible({ timeout: 90_000 });
  const sheet = await toMethods(p, "99999");
  await sheet.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
  await expect(sheet.getByText("this continues once it unlocks", { exact: false })).toBeVisible();

  // Wrong passphrase: refused, and the wallet is still the one chosen.
  await sheet.getByLabel("Device passphrase").fill("not the passphrase");
  await sheet.getByRole("button", { name: "Unlock my wallet" }).click();
  await expect(sheet.getByText("That passphrase did not unlock this device", { exact: false })).toBeVisible({
    timeout: 30_000,
  });
  await expect(sheet.getByText("this continues once it unlocks", { exact: false })).toBeVisible();

  // The right one: it carries on to the review of that wallet, which refuses a payment far above the balance.
  await sheet.getByLabel("Device passphrase").fill(PASS);
  await sheet.getByRole("button", { name: "Unlock my wallet" }).click();
  const review = p.getByRole("dialog", { name: "Review" });
  await expect(review.getByText("Can't pay this way")).toBeVisible({ timeout: 60_000 });
  await expect(review.getByText(/Your Mizuhiki wallet has .* fUSD/)).toBeVisible();
  // The refusal is the whole answer: no fee left "working it out".
  await expect(review.getByText("Working it out")).toHaveCount(0);
  await expect(review.getByText("Network fee")).toHaveCount(0);
  await p.screenshot({ path: info.outputPath("desktop-refused-review.png") });
  await ctx.close();
});

test("pay sheet with QoreX: the review is honest about the fee, and a QoreX that does not answer gets a hint", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "runs once");
  test.setTimeout(240_000);
  await ensureOwner("e2e-editor", OWNER);
  const mock = createQorexMock({ mnemonic: personaPhrase("e2e-qorex"), rest: NETWORK.rest });
  const ctx = await browser.newContext();
  await ctx.addInitScript({ content: mock.initScript() });
  // A locked QoreX: the page's request is never answered.
  await ctx.addInitScript({
    content: `(() => { const n = window.qorex && window.qorex.native; if (n) n.enable = () => new Promise(() => {}); })();`,
  });
  const p = await ctx.newPage();
  await p.goto(`/@${OWNER}`);
  const sheet = await toMethods(p, "0.1", "QOR (test)");
  await sheet.getByRole("radio", { name: /Pay with QoreX/ }).click();
  const review = p.getByRole("dialog", { name: "Review" });
  await expect(review.getByText("QoreX sets it and shows it when you approve")).toBeVisible();
  await expect(review.getByText("one-time key registration", { exact: false })).toBeVisible();
  await expect(review.getByText("QoreX shows it before you approve")).toHaveCount(0);
  await p.screenshot({ path: info.outputPath("desktop-qorex-review.png") });

  await review.getByRole("button", { name: "Pay 0.1 QOR" }).click();
  const sending = p.getByRole("dialog", { name: "Pay Kinari" });
  await expect(sending.getByText("QoreX is answering")).toBeVisible();
  // Until QoreX answers, the headline is what it is waiting for, not the last step.
  await expect(sending.getByText("Waiting for you in QoreX").first()).toBeVisible();
  await expect(sending.locator("p", { hasText: "Confirmed on QoreChain" })).toHaveCount(0);
  await expect(sending.getByText(/Still waiting for QoreX/)).toBeVisible({ timeout: 20_000 });
  await expect(sending.getByText(/unlock it, then approve the payment there/)).toBeVisible();
  await p.screenshot({ path: info.outputPath("desktop-qorex-waiting.png") });
  await ctx.close();
});
