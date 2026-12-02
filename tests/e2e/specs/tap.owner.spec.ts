/**
 * Tap targets on a phone, in the owner app and the public pages a signed-in person uses (brand README: 44 px or
 * larger). Every visible link, button, chip, tab, switch and field on each owner page has a tap area of at least 44 by
 * 44 pixels at 390 wide. The measure is tap.ts: the element's own box, or the hit area it answers for, with links
 * inside a sentence excepted.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";
import { describeTargets, smallTargets } from "./tap";

test.use({ actionTimeout: 60_000 });

/** Who looks at which pages: the pages that list things need an account that has some. */
const WHO: { label: string; name: string; pages: string[] }[] = [
  {
    label: "e2e-editor",
    name: "mzk-e2e-editor",
    pages: [
      "/app",
      "/app/design",
      "/app/insights",
      "/app/inbox",
      "/app/forms",
      "/app/requests",
      "/app/rooms",
      "/app/invoices",
      "/app/invoices/new",
      "/app/proof",
      "/app/passes",
      "/app/spare-key",
      "/app/settings",
      "/library",
    ],
  },
  {
    label: "shop-e2e-seller",
    name: "mzk-shop-e2e",
    pages: ["/app/shop", "/app/shop?tab=sales", "/app/shop?tab=discounts", "/app/shop/new"],
  },
  { label: "e2e-cap-owner", name: "mzk-e2e-capown", pages: ["/app/capsules"] },
];

test("owner app on a phone: nothing under 44 px", async ({ browser }, info) => {
  test.skip(info.project.name !== "phone", "phone");
  test.setTimeout(600_000);
  const found: Record<string, string[]> = {};
  for (const who of WHO) {
    const owner = await ensureOwner(who.label, who.name);
    // Each person on their own phone: a fresh browser context, as another device.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    await restoreInBrowser(page, owner.phrase);
    for (const path of who.pages) {
      if (path.startsWith("/app")) await gotoUnlocked(page, path);
      else await page.goto(path);
      await page.waitForLoadState("networkidle").catch(() => undefined);
      await page.waitForTimeout(1500);
      const small = describeTargets(await smallTargets(page));
      if (small.length) found[`${who.name} ${path}`] = small;
    }
    await ctx.close();
  }
  expect(found).toEqual({});
});
