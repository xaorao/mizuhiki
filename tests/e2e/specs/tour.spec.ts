/**
 * The product tour, as a visitor who cannot watch the video: reached from the landing page, every chapter is listed
 * and each screen has loaded, the payments link to their transactions, nothing scrolls sideways, and the page passes
 * an accessibility scan. On a phone the screens stack in one column. The chapters added for the later features (the
 * knot, replies, seal from anywhere, paying with QOR, /judge) are there, and each says what it shows.
 */
import AxeBuilder from "@axe-core/playwright";
import { test, expect } from "./fixtures";

/** The chapters, in order. A new chapter is added here on purpose: the contents list and the count below follow it. */
const CHAPTERS = [
  "One page, checked before it is shown",
  "Send something private",
  "The same knot on every screen",
  "Answer someone who sent anonymously",
  "Seal to @aria from any website, or the command line",
  "Get paid, with a note only you can read",
  "Pay with only QOR, or from Keplr or Leap",
  "Sell a file, sealed to each buyer",
  "Invoice a client",
  "Forms and file requests",
  "Rooms, passes and capsules",
  "Prove a document existed",
  "Signing up, and the owner's app",
  "Read it from QoreChain yourself",
  "Check it yourself, with no account",
];

test("tour: every chapter, every screen loaded, payments linked to the chain", async ({ page }, info) => {
  test.setTimeout(240_000);
  await page.goto("/");
  await page.getByRole("link", { name: /Or every feature, screen by screen/ }).click();
  await page.waitForURL("**/tour");
  await expect(page.getByRole("heading", { level: 1, name: "Every feature, screen by screen" })).toBeVisible();

  const chapters = page.getByRole("navigation", { name: "Chapters" }).getByRole("link");
  await expect(chapters).toHaveCount(CHAPTERS.length);
  await expect(chapters).toContainText(CHAPTERS);
  for (const [i, title] of CHAPTERS.entries())
    await expect(page.getByRole("heading", { level: 2, name: title, exact: true })).toHaveText(
      new RegExp(`${String(i + 1).padStart(2, "0")}${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
  const figures = page.locator("main figure");
  const count = await figures.count();
  expect(count).toBeGreaterThanOrEqual(70);
  await expect(page.getByText(`${count} screens of Mizuhiki doing real work`, { exact: false })).toBeVisible();
  // The proof chapter shows the live attack suite on the deployed contracts, not only the contracts' own cards.
  await expect(page.locator("main figcaption b", { hasText: "Our contracts, attacked on chain" })).toHaveCount(1);
  // The later features are shown, each by the screen that proves it.
  for (const title of [
    "On Aria's copy",
    "Aria answers from her inbox",
    "A plain web page",
    "The command line",
    "Rate, limit and fee before signing",
    "Paid, with the swap shown",
    "One-time setup",
    "2. Make our server lie",
    "3. Be the thief",
    "4. Change one byte",
  ])
    await expect(page.locator("main figcaption b", { hasText: title })).toHaveCount(1);
  // Where a screen stands in for something that is not Mizuhiki's own, its caption says so.
  await expect(page.locator("main figcaption", { hasText: "drawn for this tour" })).toHaveCount(1);
  await expect(page.locator("main figcaption", { hasText: "test stand-in" })).toHaveCount(1);

  // Every screen really loaded (lazy images are scrolled into view first).
  for (let i = 0; i < count; i++) await figures.nth(i).scrollIntoViewIfNeeded();
  // A hosted copy resizes each image on first request, so wait for every one rather than reading them once.
  await expect
    .poll(
      () =>
        page
          .locator("main figure img")
          .evaluateAll(
            (imgs) =>
              imgs.filter((i) => !(i as HTMLImageElement).complete || (i as HTMLImageElement).naturalWidth === 0)
                .length,
          ),
      { timeout: 90_000 },
    )
    .toBe(0);

  // The settled payments point at their transactions on the explorer: the payment, the swap and pay, the order, the
  // invoice and the sign-up's key registration, each opening on the test network.
  const proofs = page.locator("main figcaption a[href*='/tx/']");
  expect(await proofs.count()).toBeGreaterThanOrEqual(5);
  for (const href of await proofs.evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href)))
    expect(href).toMatch(/\/tx\/[0-9A-F]{64}\?network=testnet$/);

  const [sw, iw] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(sw).toBeLessThanOrEqual(iw);
  if (info.project.name === "desktop") {
    const a11y = await new AxeBuilder({ page }).analyze();
    expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: info.outputPath("tour.png") });
});
