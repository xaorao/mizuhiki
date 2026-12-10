/**
 * Nothing on a phone runs past the right edge (QA round 2): every public page, a shop, a product and its checkout, at
 * 390 px wide. The document width alone cannot catch it, since a page may clip what overflows (tap.ts pastRightEdge).
 */
import { test, expect } from "./fixtures";
import { pastRightEdge } from "./tap";

const SHOP = "mzk-shop-e2e";

test.describe("nothing past the right edge, 390 px wide", () => {
  test.beforeEach(({ page: _ }, info) => {
    test.skip(info.project.name !== "phone", "phone");
  });

  for (const path of ["/", "/judge", "/onchain", "/tour", "/proof", "/open", "/signup", "/login", "/legal/privacy"])
    test(path, async ({ page }) => {
      await page.goto(path, { waitUntil: "networkidle" });
      await page.waitForTimeout(1500);
      expect(await pastRightEdge(page)).toEqual([]);
    });

  test("a shop, one of its products, and its checkout", async ({ page }) => {
    test.setTimeout(180_000);
    await page.goto(`/@${SHOP}`, { waitUntil: "networkidle" });
    const product = page.locator(`a[href^="/@${SHOP}/p/"]`).first();
    await expect(product).toBeVisible({ timeout: 60_000 });
    expect(await pastRightEdge(page), "the shop").toEqual([]);
    await product.click();
    await expect(page.getByRole("button", { name: /I want this/ }).first()).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(1000);
    expect(await pastRightEdge(page), "the product").toEqual([]);
    await page
      .getByRole("button", { name: /I want this/ })
      .first()
      .click();
    await page.waitForURL(/checkout/, { timeout: 60_000 });
    await page.waitForTimeout(2000);
    expect(await pastRightEdge(page), "the checkout").toEqual([]);
  });
});
