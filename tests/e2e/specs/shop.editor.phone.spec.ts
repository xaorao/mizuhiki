/**
 * The product editor fits a phone: its header, tabs and panels are never wider than the screen, on all four tabs,
 * even when the tab row is wider than the phone (a wider font, a longer translation): the row then scrolls inside
 * itself and the page does not.
 */
import { test, expect } from "./fixtures";
import { personaPhrase } from "@mizuhiki/testnet";
import { ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const TABS = ["Product", "Content", "Receipt", "Share"] as const;

test("shop product editor: no sideways scroll on a phone, on every tab, and when the tab row is wider than the phone", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "makes its own phone and desktop contexts");
  test.setTimeout(300_000);
  await ensureOwner("shop-e2e-seller", "mzk-shop-e2e");
  const title = `QA Field recordings ${Date.now().toString(36)}`;

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const p = await phone.newPage();
  await restoreInBrowser(p, personaPhrase("shop-e2e-seller"));
  await gotoUnlocked(p, "/app/shop/new");
  await p.getByLabel("Name").fill(title);
  await p.getByRole("radio", { name: /Digital file/ }).click();
  await p.getByRole("group", { name: "Token" }).getByRole("button", { name: "QOR" }).click();
  await p.getByLabel("Price").fill("0.02");
  await p.getByRole("button", { name: "Next: Customise" }).click();
  await p.waitForURL(/\/app\/shop\/pr[0-9a-f]+/, { timeout: 60_000 });
  const editorUrl = new URL(p.url()).pathname;
  await expect(p.getByRole("tab", { name: "Content" })).toBeVisible();

  const wide = async () =>
    p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  for (const tab of TABS) {
    await p.getByRole("tab", { name: tab }).click();
    expect(await wide(), `${tab} tab at 390 px`).toBeLessThanOrEqual(0);
  }
  await p.getByRole("tab", { name: "Product" }).click();
  await p.screenshot({ path: info.outputPath("phone-product.png"), fullPage: true });

  // The tab row made wider than the phone: it must scroll inside itself, not widen the page.
  await p.addStyleTag({ content: '[class*="tabsRow"] button { padding-inline: 24px !important; }' });
  for (const tab of TABS) {
    await p.getByRole("tab", { name: tab }).click();
    expect(await wide(), `${tab} tab at 390 px with wide tabs`).toBeLessThanOrEqual(0);
  }
  await p.getByRole("tab", { name: "Product" }).click();
  await p.screenshot({ path: info.outputPath("phone-product-wide-tabs.png"), fullPage: false });
  const row = p.locator('[class*="tabsRow"] > *').first();
  expect(await row.evaluate((e) => e.scrollWidth > e.clientWidth), "the tab row scrolls inside itself").toBe(true);

  // The same editor on a desktop, for the record.
  const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const d = await desk.newPage();
  await restoreInBrowser(d, personaPhrase("shop-e2e-seller"));
  await gotoUnlocked(d, editorUrl);
  await expect(d.getByRole("tab", { name: "Content" })).toBeVisible();
  expect(
    await d.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
  await d.screenshot({ path: info.outputPath("desktop-product.png") });
  await phone.close();
  await desk.close();
});
