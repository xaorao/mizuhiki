/**
 * The relay (ARCHITECTURE 8j), as an owner meets it when it cannot send. Mizuhiki's relay normally sends every
 * contract action; here its answer is replaced with "today's limit is reached", the way it would arrive. The owner is
 * asked before anything is sent from their own account: "Not now" sends nothing at all, "Send it myself" sends that one
 * step as a hybrid-signed native transaction from the owner's account, with no window opened (ARCHITECTURE 8s). Source
 * of truth: AnchorBook, the transaction read on both nodes, the account's window and balance, read from QoreChain.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import { DENOMS, anchorTx, balanceOf, readAnchor, readCrossVmTx, readWindow } from "@mizuhiki/chain";
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

const NAME = "mzk-e2e-relay";
// The replaced answer is a refusal on purpose; the browser's "Failed to load resource" line for it is expected.
test.use({ allowFailedUrls: /\/relay$/ });

const CAPPED = {
  status: 429,
  contentType: "application/json",
  body: JSON.stringify({
    error: {
      code: "ACCOUNT_CAP",
      message: "You have reached today's limit of 100 relayed actions. Nothing was sent.",
      dataState: "nothing-changed",
    },
  }),
};
async function capRelay(page: Page) {
  await page.route(/\/relay$/, (route) =>
    route.request().method() === "POST" ? route.fulfill(CAPPED) : route.continue(),
  );
}
async function pickFile(page: Page, doc: Buffer, name: string) {
  await page.goto("/app/proof");
  // A full page load locks the account again: unlock when asked, then wait for the page itself.
  const pass = page.getByLabel("Device passphrase");
  const heading = page.getByRole("heading", { name: "Proofs", level: 1 });
  await expect(pass.or(heading)).toBeVisible({ timeout: 60_000 });
  if (await pass.isVisible()) {
    await pass.fill("lantern river maple tea");
    await page.getByRole("button", { name: "Unlock" }).click();
  }
  await expect(heading).toBeVisible({ timeout: 60_000 });
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: "application/pdf", buffer: doc });
}

test("relay: when it cannot send, the owner is asked; no sends nothing, yes sends one step and leaves no window", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "on-chain flow runs once; the phone checks the question below");
  test.setTimeout(420_000);
  const owner = await ensureOwner("e2e-relay-owner", NAME);
  await restoreInBrowser(page, owner.phrase);
  // A window left on this account (the test fixtures send from their own) is closed by the app once it unlocks;
  // wait for the chain to show it, so the balance below is this test's alone.
  await expect
    .poll(
      async () => {
        const w = await readWindow(owner.address);
        return !w.live || w.remainingTxs === 0n;
      },
      { timeout: 120_000 },
    )
    .toBe(true);
  await page.waitForTimeout(3000); // the closing transaction's fee has settled
  await capRelay(page);
  const doc = Buffer.concat([Buffer.from(`Relay fallback ${Date.now()}\n`), randomBytes(1024)]);
  const hash = createHash("sha256").update(doc).digest("hex");
  const before = await balanceOf(owner.address, DENOMS.QOR.denom);

  // ---- "Not now": nothing is sent
  await pickFile(page, doc, "fallback.pdf");
  const sheet = page.getByRole("dialog", { name: "Prove it existed" });
  await sheet.getByRole("button", { name: "Anchor on QoreChain" }).click();
  const ask = page.getByRole("dialog", { name: "Send this step yourself?" });
  await expect(ask).toBeVisible({ timeout: 60_000 });
  await expect(ask.getByText("You have reached today's limit of 100 relayed actions. Nothing was sent.")).toBeVisible();
  await expect(ask.getByText(/sends this one step from your account, signed with both your keys/)).toBeVisible();
  await expect(ask.getByText(/up to about 0\.2 test QOR/)).toBeVisible();
  await expect(
    ask.getByText(/Nothing is opened on your account: a stolen classical key alone still cannot send anything/),
  ).toBeVisible();
  await ask.screenshot({ path: info.outputPath("01-question.png") });
  await ask.getByRole("button", { name: "Not now" }).click();
  await expect(ask).toBeHidden();
  await expect(sheet.getByText(/today's limit of 100 relayed actions/)).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: info.outputPath("02-declined.png") });
  expect(await readAnchor(hash)).toBeNull();
  expect(await balanceOf(owner.address, DENOMS.QOR.denom)).toBe(before);
  const w1 = await readWindow(owner.address);
  expect(!w1.live || w1.remainingTxs === 0n).toBe(true);

  // ---- "Send it myself": one step from the owner's own account
  await sheet.getByRole("button", { name: "Back" }).click();
  await sheet.getByRole("button", { name: "Anchor on QoreChain" }).click();
  await expect(ask).toBeVisible({ timeout: 60_000 });
  await ask.getByRole("button", { name: "Send it myself" }).click();
  await expect(sheet.getByText("Anchored. It is on QoreChain now.")).toBeVisible({ timeout: 240_000 });
  await page.screenshot({ path: info.outputPath("03-sent-myself.png") });
  const a = await readAnchor(hash);
  expect(a?.byAddress).toBe(owner.address);
  if (!a) throw new Error("no anchor");
  const tx = await anchorTx(a);
  if (!tx) throw new Error("no anchor transaction");
  // Sent from the owner's own account as a hybrid-signed native transaction carrying the call: no window opened.
  const sent = await readCrossVmTx(tx);
  expect(sent).toMatchObject({ code: 0, sender: owner.address, hybridLayers: 1 });
  const w2 = await readWindow(owner.address);
  expect(!w2.live || w2.remainingTxs === 0n).toBe(true);
  const paid = before - (await balanceOf(owner.address, DENOMS.QOR.denom));
  expect(paid).toBeGreaterThan(0n);
  expect(paid).toBeLessThan(200_000n); // "up to about 0.2 test QOR", as the question says
});

test("relay: the question fits a phone, and Not now sends nothing", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "the desktop test above covers the chain");
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-relay-owner", NAME);
  await restoreInBrowser(page, owner.phrase);
  await capRelay(page);
  const doc = Buffer.concat([Buffer.from(`Relay phone ${Date.now()}\n`), randomBytes(512)]);
  await pickFile(page, doc, "phone.pdf");
  await page
    .getByRole("dialog", { name: "Prove it existed" })
    .getByRole("button", { name: "Anchor on QoreChain" })
    .click();
  const ask = page.getByRole("dialog", { name: "Send this step yourself?" });
  await expect(ask).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: info.outputPath("question-phone.png") });
  const [sw, iw] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(sw).toBeLessThanOrEqual(iw);
  await ask.getByRole("button", { name: "Not now" }).click();
  await expect(ask).toBeHidden();
  expect(await readAnchor(createHash("sha256").update(doc).digest("hex"))).toBeNull();
});
