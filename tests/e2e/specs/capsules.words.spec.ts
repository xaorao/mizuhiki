/**
 * The owner's "Check it is really @guardian" sheet, opened for guardian after guardian: it shows only the words of the
 * guardian being checked, from the first frame, never the previous guardian's.
 *
 * Owner and two guardians in their own browser contexts. Source of truth: each guardian's own screen, which shows
 * the same six words worked out on their side from the same on-chain key and card. Only reads QoreChain; arming is
 * not part of it.
 */
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-capown";
const G1 = "mzk-e2e-capgrd";
const G2 = "mzk-e2e-visitor";
const RECIP = "mzk-e2e-caprcp";
const PASS = "lantern river maple tea";
// A stuck step fails within a minute, not after the whole test.
test.use({ actionTimeout: 60_000 });

async function party(
  browser: Browser,
  viewport = { width: 1440, height: 900 },
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport });
  return { ctx, page: await ctx.newPage() };
}

const wordsIn = async (page: Page, list: string) => {
  const l = page.getByRole("list", { name: list });
  await expect(l.getByRole("listitem")).toHaveCount(6, { timeout: 30_000 });
  return (await l.getByRole("listitem").allInnerTexts()).join(" ");
};

/** Record every list of safety words that is put on the page, with the text it had when it appeared. */
async function recordWordLists(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __wordLists: string[] };
    w.__wordLists = [];
    const SEL = 'ul[aria-label="Safety words"]';
    // The six words of a list, as the person reads them: one per list item, in order.
    const wordsOf = (l: Element) => [...l.querySelectorAll("li")].map((li) => li.textContent).join(" ");
    const take = (n: Node) => {
      if (!(n instanceof Element)) return;
      for (const l of n.matches(SEL) ? [n] : [...n.querySelectorAll(SEL)]) w.__wordLists.push(wordsOf(l));
    };
    new MutationObserver((records) => {
      for (const r of records) {
        // A list put on the page, or a list whose words changed in place: both are something a person could read.
        r.addedNodes.forEach(take);
        const el = r.target instanceof Element ? r.target : r.target.parentElement;
        const l = el?.closest(SEL);
        if (l) w.__wordLists.push(wordsOf(l));
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
}
const seenLists = (page: Page) => page.evaluate(() => (window as unknown as { __wordLists: string[] }).__wordLists);
const forgetLists = (page: Page) =>
  page.evaluate(() => {
    (window as unknown as { __wordLists: string[] }).__wordLists = [];
  });

test("capsule guardians: the safety words sheet only ever shows the guardian being checked", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "three-party flow runs once");
  test.setTimeout(600_000);
  const owner = await ensureOwner("e2e-cap-owner", OWNER);
  const g1 = await ensureOwner("e2e-cap-guard", G1);
  const g2 = await ensureOwner("e2e-visitor", G2);
  await ensureOwner("e2e-cap-recip", RECIP);

  const { page: o } = await party(browser);
  const { page: a } = await party(browser);
  const { page: b } = await party(browser);
  await restoreInBrowser(o, owner.phrase);
  await restoreInBrowser(a, g1.phrase);
  await restoreInBrowser(b, g2.phrase);

  // A capsule with two guardians who both accepted.
  const label = `Words ${Date.now().toString(36)}`;
  await o.getByRole("link", { name: "Capsules" }).filter({ visible: true }).first().click();
  await o.waitForURL("**/app/capsules");
  await o.getByRole("link", { name: "New capsule" }).first().click();
  await o.getByLabel("Name of the capsule").fill(label);
  await o.waitForURL(/\/app\/capsules\/[0-9a-f]{64}$/, { timeout: 30_000 });
  await o.getByLabel("Their @name or address").fill(`@${RECIP}`);
  await o.getByRole("button", { name: "Add", exact: true }).click();
  await expect(o.getByText(`@${RECIP}`, { exact: true })).toBeVisible({ timeout: 30_000 });
  await o.getByLabel(`A message for @${RECIP} (optional)`).fill("Two guardians, one sheet.");
  await o.getByRole("button", { name: "Next", exact: true }).click();
  await o.getByRole("button", { name: "For family after a wait" }).click();
  await o.getByRole("button", { name: "Next", exact: true }).click();
  for (const who of [G1, G2]) {
    await o.getByLabel("Guardian's @name or address").fill(`@${who}`);
    await o.getByRole("button", { name: "Invite" }).click();
    await expect(o.getByText(`Invited @${who}.`, { exact: false })).toBeVisible({ timeout: 60_000 });
  }
  const own: Record<string, string> = {};
  for (const [who, page] of [
    [G1, a],
    [G2, b],
  ] as const) {
    await page.goto("/app/capsules?tab=guard");
    await page.getByLabel("Device passphrase").fill(PASS);
    await page.getByRole("button", { name: "Unlock" }).click();
    await page.getByRole("listitem").filter({ hasText: label }).getByRole("button", { name: "Accept" }).click();
    own[who] = await wordsIn(page, "Your safety words");
  }
  expect(own[G1], "the two guardians have different words").not.toBe(own[G2]);

  // The owner checks them in turn, closing the sheet each time: the order that left the first guardian's words behind.
  await recordWordLists(o);
  // The rows list the guardians in the order they were invited; each has its own "Check words" button.
  const checkButton = (who: string) => o.getByRole("button", { name: "Check words" }).nth(who === G1 ? 0 : 1);
  for (const who of [G1, G2, G1, G2, G2]) {
    await forgetLists(o);
    await checkButton(who).click();
    await expect(o.getByRole("dialog", { name: /Check it is really/ })).toBeVisible();
    expect(await wordsIn(o, "Safety words")).toBe(own[who]);
    const other = who === G1 ? G2 : G1;
    const seen = await seenLists(o);
    expect(seen, `every list shown while checking @${who} is @${who}'s own`).not.toContain(own[other]);
    expect(seen.length).toBeGreaterThan(0);
    if (who === G2 && info.project.name === "desktop")
      await o.screenshot({ path: info.outputPath(`words-${who}.png`) });
    await o.getByRole("button", { name: "They don’t match" }).click();
    await expect(o.getByRole("dialog", { name: /Check it is really/ })).toBeHidden();
  }
});
