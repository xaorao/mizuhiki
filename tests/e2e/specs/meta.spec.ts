/**
 * Page titles and link previews. The root layout wraps each page's title in the brand ("%s · Mizuhiki"), so no page may
 * name the brand itself: "Check it yourself · Mizuhiki · Mizuhiki" read as a mistake in the tab and in the preview.
 * Source of truth: the rendered <title>, og:title and twitter:title.
 */
import { test, expect } from "./fixtures";
import { ensureOwner } from "./owner";

// Missing pages and items answer 404 (QA round 2), and the browser logs that answer as "Failed to load resource": the
// addresses these tests visit on purpose are forgiven for that line only (fixtures.ts).
test.use({ allowFailedUrls: /\/@nobody-here-zz$/ });

const NAME = "mzk-e2e-editor";

const TITLES: [string, string][] = [
  ["/", "Mizuhiki · one link for everything private"],
  ["/judge", "Check it yourself · Mizuhiki"],
  ["/onchain", "Proof on QoreChain · Mizuhiki"],
  ["/tour", "Every feature, screen by screen · Mizuhiki"],
  ["/proof", "Check a document · Mizuhiki"],
  ["/signup", "Claim your page · Mizuhiki"],
  ["/login", "Log in · Mizuhiki"],
  ["/legal/privacy", "Privacy · Mizuhiki"],
  ["/legal/terms", "Terms of use · Mizuhiki"],
  ["/legal/report", "Report a page · Mizuhiki"],
];

const brandCount = (s: string) => (s.match(/mizuhiki/gi) ?? []).length;

async function titles(page: import("@playwright/test").Page) {
  return {
    title: await page.title(),
    og: await page.locator('meta[property="og:title"]').getAttribute("content"),
    twitter: await page.locator('meta[name="twitter:title"]').getAttribute("content"),
  };
}

test("every public page names the brand once in its title, its preview title and its card title", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "the same on a phone");
  for (const [path, expected] of TITLES) {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    const t = await titles(page);
    expect(t.title, path).toBe(expected);
    for (const [kind, text] of Object.entries(t)) {
      expect(text, `${path} ${kind}`).toBeTruthy();
      expect(text, `${path} ${kind}`).not.toContain("Mizuhiki · Mizuhiki");
      expect(brandCount(text ?? ""), `${path} ${kind}`).toBeLessThanOrEqual(1);
    }
  }
});

test("a public page and a missing one: one brand in the title", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "the same on a phone");
  await ensureOwner("e2e-editor", NAME);
  await page.goto(`/@${NAME}`, { waitUntil: "domcontentloaded" });
  const t = await titles(page);
  expect(t.title).toBe("Kinari Studio (@mzk-e2e-editor) · Mizuhiki");
  expect(brandCount(t.title)).toBe(1);
  expect(t.og ?? "").not.toContain("Mizuhiki · Mizuhiki");
  await page.goto("/@nobody-here-zz", { waitUntil: "domcontentloaded" });
  expect((await titles(page)).title).toBe("Page not available · Mizuhiki");
});
