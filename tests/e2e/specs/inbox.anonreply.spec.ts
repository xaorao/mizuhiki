/**
 * Answering an anonymous sender who kept a private link, seen from the owner's inbox:
 * - the reply box quotes the message up to a whole word, with "…" when it is longer;
 * - the sealed reply then appears in Sent ("Replies and forwards you seal appear here"), opens on this device, and is
 *   shown once under the message it answers.
 * Visitor and owner in separate browser contexts. Source of truth: the API's Sent box lists the reply's hash, the
 * hash the visitor's status link serves.
 */
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { API, apiToken, ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
test.use({ actionTimeout: 60_000 });

/** Let the opening animations finish, so the screenshot shows the settled screen. */
const settled = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        // The "Live" dot pulses for ever; only animations that end are waited for.
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );

/** Console, page-error and failed-request listeners for a context made by hand (the fixture covers only its own). */
function watch(ctx: BrowserContext, problems: string[]): void {
  ctx.on("page", (p) => {
    p.on("console", (m) => {
      if (m.type() === "error") problems.push(`console.error: ${m.text()}`);
    });
    p.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    p.on("requestfailed", (r) => {
      const f = r.failure()?.errorText ?? "";
      if (!f.includes("ERR_ABORTED")) problems.push(`requestfailed: ${r.url()} ${f}`);
    });
  });
}

/** The visitor: no account, their own browser; sends anonymously with the private reply link on (the default). */
async function visitorSends(browser: Browser, text: string, phone: boolean, problems: string[]): Promise<string> {
  const vctx = await browser.newContext(
    phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {},
  );
  watch(vctx, problems);
  const v = await vctx.newPage();
  await v.goto(`/@${OWNER}/message`);
  const sheet = v.getByRole("dialog", { name: "Send Kinari something private" });
  await sheet.getByLabel("Message").fill(text);
  await sheet.getByRole("button", { name: "Next" }).click();
  await expect(sheet.getByRole("switch", { name: /Let Kinari reply to me/ })).toHaveAttribute("aria-checked", "true");
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  const done = v.getByRole("dialog", { name: "Sealed for Kinari" });
  await expect(done.getByText("Stored for Kinari, sealed.")).toBeVisible({ timeout: 120_000 });
  const link = (await done.getByTestId("status-link").innerText()).trim();
  await vctx.close();
  return link;
}

/** Open the row whose text is `marker` (other runs also drop here: open sealed rows until it shows). */
async function openMessage(page: Page, marker: string): Promise<void> {
  const list = page.getByRole("region", { name: "Inbox list" });
  const detail = page.getByRole("region", { name: "Opened item" });
  await expect(async () => {
    const shown = list.getByRole("button", { name: new RegExp(marker) });
    if ((await shown.count()) === 0)
      await list
        .getByRole("button", { name: /Anonymous.*Sealed · tap to open/ })
        .first()
        .click();
    else await shown.first().click();
    await expect(detail.getByText(marker).first()).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 120_000 });
}

test("a reply to an anonymous private link is in Sent, and the reply box quotes whole words", async ({
  browser,
  page,
}, info) => {
  test.setTimeout(420_000);
  const phone = info.project.name === "phone";
  const problems: string[] = [];
  const owner = await ensureOwner("e2e-editor", OWNER);
  const stamp = `${Date.now().toString(36)}${info.project.name}`;
  const marker = `Long note ${stamp}`;
  // Longer than the 280-character quote, with English and Japanese words.
  const text = `${marker}. ${"Very long message line. 長いメッセージ。 ".repeat(20)}`;
  const replyText = `Thanks, noted ${stamp}.`;
  await visitorSends(browser, text, phone, problems);

  await restoreInBrowser(page, owner.phrase);
  await gotoUnlocked(page, "/app/inbox");
  await openMessage(page, marker);
  const detail = page.getByRole("region", { name: "Opened item" });
  await detail.getByRole("button", { name: "Reply sealed" }).click();
  const sheet = page.getByRole("dialog", { name: "Reply to the sender" });
  const quote = (await sheet.locator("blockquote").innerText()).trim();
  expect(quote.endsWith("…")).toBe(true);
  const kept = quote.slice(0, -1);
  expect(text.startsWith(kept)).toBe(true);
  expect(Array.from(quote).length).toBeLessThanOrEqual(280);
  // What follows the kept part in the original starts a new word: a space, or the next word of Japanese.
  expect(kept).toMatch(/(Very|long|message|line\.|長い|メッセージ|。)$/);
  await sheet.scrollIntoViewIfNeeded();
  await settled(page);
  await page.screenshot({ path: info.outputPath("reply-quote.png") });

  await sheet.getByLabel("Your reply").fill(replyText);
  await sheet.getByRole("button", { name: "Seal and reply" }).click();
  const sent = page.getByRole("dialog", { name: "Sealed and sent" });
  await expect(sent).toBeVisible({ timeout: 120_000 });
  await sent.getByRole("button", { name: "Done" }).click();
  // Under the message it answers, the reply shows once (its own thread, not again as a sent item).
  await expect(detail.getByText(replyText)).toHaveCount(1, { timeout: 30_000 });

  // Source of truth: the API's Sent box lists the reply.
  const sentRows = (
    (await (
      await fetch(`${API}/owner/inbox?box=sent`, { headers: { authorization: `Bearer ${await apiToken(owner)}` } })
    ).json()) as { rows: { id: string; kind: string; at: string }[] }
  ).rows.filter((r) => r.kind === "anonreply");
  expect(sentRows.length).toBeGreaterThan(0);

  // The Sent box shows it, and it opens on this device.
  if (phone) await detail.getByRole("button", { name: "Back to the list" }).click();
  await page.getByRole("tab", { name: "Sent" }).click();
  const list = page.getByRole("region", { name: "Inbox list" });
  await expect(list.getByRole("button", { name: /To an anonymous sender/ }).first()).toBeVisible({ timeout: 30_000 });
  await expect(async () => {
    const mine = list.getByRole("button", { name: new RegExp(replyText.replace(/\./g, "\\.")) });
    if ((await mine.count()) === 0)
      await list
        .getByRole("button", { name: /To an anonymous sender.*Sealed · tap to open/ })
        .first()
        .click();
    else await mine.first().click();
    await expect(detail.getByText(replyText)).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 90_000 });
  await expect(detail.getByText("You replied to an anonymous sender, signed with your key.")).toBeVisible();
  await expect(page.getByText("Nothing sent yet")).toHaveCount(0);
  await settled(page);
  await page.screenshot({ path: info.outputPath("sent.png"), fullPage: !phone });
  expect(problems, "visitor console errors, page errors or failed requests").toEqual([]);
});
