/**
 * The owner sidebar on a desktop window of any height: every section can be reached, and none sits under the setup
 * checklist card. On a laptop-height window (900 and under) all fourteen sections show without scrolling; on a shorter
 * one the list scrolls inside itself and every section can still be reached and clicked.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 30_000 });

test("owner sidebar: every section reachable and never under the checklist card, at 900, 800 and 720 px high", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "desktop");
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await restoreInBrowser(page, owner.phrase);
  const nav = page.getByRole("navigation", { name: "Owner sections" }).first();
  await expect(nav.getByText("Setup checklist")).toBeVisible();
  const names = [
    "Blocks",
    "Design",
    "Insights",
    "Inbox",
    "Forms",
    "File requests",
    "Shop",
    "Rooms",
    "Invoices",
    "Proofs",
    "Passes",
    "Capsules",
    "Spare key",
    "Settings",
  ];
  for (const h of [900, 800, 720]) {
    await page.setViewportSize({ width: 1440, height: h });
    await page.waitForTimeout(300);
    const list = await nav
      .locator("div")
      .filter({ has: page.getByRole("link", { name: "Settings" }) })
      .first()
      .evaluate((e) => {
        // The scrolling section list: the nearest ancestor of the Settings link that scrolls.
        let el: HTMLElement | null = e as HTMLElement;
        for (let i = 0; i < 4 && el; i++, el = el.parentElement)
          if (getComputedStyle(el).overflowY === "auto") return { hidden: el.scrollHeight - el.clientHeight };
        return { hidden: -1 };
      });
    if (h === 900) expect(list.hidden, "at 900 px high nothing needs scrolling").toBeLessThanOrEqual(0);
    for (const name of names) {
      const link = nav.getByRole("link", { name: new RegExp(`^${name}`) }).first();
      await link.scrollIntoViewIfNeeded();
      // Playwright's trial click fails if another element (the checklist card) would take the click.
      await link.click({ trial: true });
    }
    await page.screenshot({ path: info.outputPath(`sidebar-${h}.png`) });
  }
  await ctx.close();
});
