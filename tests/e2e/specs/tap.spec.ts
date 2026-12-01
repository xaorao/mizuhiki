/**
 * Tap targets on a phone (brand README, accessibility: 44px or larger). Every visible link, button, field, switch and
 * summary on the public pages, and in the sheets of a public page, has a tap area of at least 44 by 44 pixels at 390
 * wide. The measure is tap.ts: the element's box or the hit area it answers for, and links inside a sentence excepted.
 */
import { test, expect } from "./fixtures";
import { ensureOwner } from "./owner";
import { describeTargets, smallTargets } from "./tap";

const NAME = "mzk-e2e-editor";

// /judge reads the demo pages @aria and @rohan.law, which exist only where the demo data was seeded; where they do not,
// it says so and the 404s are expected. What is measured here is the size of what is on screen.
test.use({ allowFailedUrls: /\/pages\/(aria|rohan\.law)$/ });

test.describe("tap targets, 390 px wide", () => {
  test.beforeEach(({ page: _ }, info) => {
    test.skip(info.project.name !== "phone", "phone");
  });

  for (const [path, settle] of [
    ["/", 1500],
    ["/judge", 4000],
    ["/onchain", 6000],
    ["/tour", 1500],
    ["/proof", 1000],
    ["/legal/privacy", 500],
    ["/legal/terms", 500],
    ["/legal/report", 500],
    ["/signup", 1000],
    ["/login", 1000],
  ] as const)
    test(`${path}: nothing under 44 px`, async ({ page }) => {
      await page.goto(path, { waitUntil: "networkidle" });
      await page.waitForTimeout(settle);
      expect(describeTargets(await smallTargets(page))).toEqual([]);
    });

  test("the landing menu, once opened, has nothing under 44 px", async ({ page }) => {
    await page.goto("/", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Open menu" }).click();
    await expect(page.getByRole("navigation", { name: "Menu" })).toBeVisible();
    expect(describeTargets(await smallTargets(page))).toEqual([]);
  });

  test("a public page, and each of its sheets: nothing under 44 px", async ({ page }) => {
    test.setTimeout(240_000);
    await ensureOwner("e2e-editor", NAME);
    await page.goto(`/@${NAME}`);
    await expect(page.getByText(/checked on QoreChain/)).toBeVisible({ timeout: 90_000 });
    expect(describeTargets(await smallTargets(page)), "the page").toEqual([]);

    const sheets: [string, string | RegExp, string][] = [
      ["Message", "Message", "Send Kinari something private"],
      ["Share or show QR code", "Share or show QR code", "Share @mzk-e2e-editor"],
      ["What sealed means", /Anything you send is sealed to Kinari/, "What sealed means here"],
      ["Report this page", "Report this page", "Report this page"],
    ];
    for (const [label, button, dialog] of sheets) {
      await page.getByRole("button", { name: button, exact: typeof button === "string" }).click();
      await expect(page.getByRole("dialog", { name: dialog })).toBeVisible();
      expect(describeTargets(await smallTargets(page)), `the ${label} sheet`).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: dialog })).toBeHidden();
    }
    await page.goto(`/@${NAME}/pay`);
    await expect(page.getByRole("dialog", { name: "Pay Kinari" })).toBeVisible();
    expect(describeTargets(await smallTargets(page)), "the pay sheet").toEqual([]);
  });
});
