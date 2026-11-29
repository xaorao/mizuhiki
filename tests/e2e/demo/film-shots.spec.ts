/**
 * Footage for the demo film: one real sealed message, sent from a phone to @aria and opened in her inbox, recorded as
 * video at human pace with the product's own animations. Alongside the video it writes what the film needs to stay
 * honest: when each step happened, where each tap landed, and the exact sealed bytes the browser sent to the server.
 * Run: WEB_URL=<site> pnpm --filter @mizuhiki/e2e exec playwright test -c demo.config.ts film-shots
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { personaPhrase } from "@mizuhiki/testnet";
import { test, expect } from "../specs/fixtures";
import { restoreInBrowser } from "../specs/owner";

const OUT = process.env.FILM_DIR ?? resolve(import.meta.dirname, "../../../var/film");
mkdirSync(OUT, { recursive: true });
const PASS = "lantern river maple tea";
const NOTE = "Final logo files attached. Could the tea-leaf mark go on the tin lid as well?";

type Mark = { t: number; name: string; x?: number; y?: number };
function timeline(page: Page, started: number) {
  const marks: Mark[] = [];
  const mark = (name: string) => marks.push({ t: Date.now() - started, name });
  return {
    marks,
    mark,
    /** Tap or click the middle of a control, noting where and when, as a person would after a short look. */
    async tap(target: ReturnType<Page["locator"]>, name: string, pause = 700) {
      await target.scrollIntoViewIfNeeded();
      await page.waitForTimeout(pause);
      const b = await target.boundingBox();
      if (b) marks.push({ t: Date.now() - started, name, x: b.x + b.width / 2, y: b.y + b.height / 2 });
      await target.click();
    },
  };
}
/**
 * Playwright's video and the browser's screencast are both recorded at CSS-pixel size, too soft for film. This takes
 * full-density screenshots as fast as the page allows while the steps run, each with its timestamp, for the film to
 * play back in real time.
 */
function record(page: Page, name: string, started: number) {
  const dir = `${OUT}/${name}-frames`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const frames: { t: number; file: string }[] = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      const t = Date.now() - started;
      const buf = await page.screenshot({ type: "jpeg", quality: 93, caret: "initial" }).catch(() => null);
      if (!buf) continue;
      const file = `${String(frames.length).padStart(5, "0")}.jpg`;
      writeFileSync(`${dir}/${file}`, buf);
      frames.push({ t, file });
    }
  })();
  return async (marks: Mark[]) => {
    on = false;
    await loop;
    writeFileSync(`${OUT}/${name}.json`, JSON.stringify({ marks, frames }, null, 1));
    await page.context().close();
  };
}

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 120_000 });

test("a visitor seals a message and a file to Aria, on a phone", async ({ browser }) => {
  test.setTimeout(600_000);
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const started = Date.now();
  const page = await ctx.newPage();
  const tl = timeline(page, started);
  const stop = record(page, "visitor", started);
  // Exactly what leaves this browser for the server.
  page.on("request", (r) => {
    if (r.method() !== "POST" || !/\/drop\/qor1/.test(r.url())) return;
    const body = r.postDataJSON() as { envelope?: string } | null;
    if (body?.envelope) {
      writeFileSync(`${OUT}/sent-envelope.b64url`, body.envelope);
      tl.mark("request:drop");
    }
  });
  await page.goto("/@aria");
  await expect(page.getByText(/This page really is @aria's, checked on QoreChain/)).toBeVisible({ timeout: 90_000 });
  tl.mark("page-verified");
  await page.waitForTimeout(1800);
  await tl.tap(page.getByRole("button", { name: "Message" }).first(), "tap:message", 400);
  const sheet = page.getByRole("dialog", { name: "Send Aria something private" });
  await expect(sheet).toBeVisible();
  await page.waitForTimeout(900);
  tl.mark("typing");
  await sheet.getByLabel("Message").pressSequentially(NOTE, { delay: 28 });
  tl.mark("typed");
  await page.waitForTimeout(500);
  await sheet.locator('input[type="file"]').setInputFiles({
    name: "leaf-kettle-logo-final.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n% Leaf & Kettle Tea, logo, final\n"),
  });
  await expect(sheet.getByText("leaf-kettle-logo-final.pdf")).toBeVisible();
  tl.mark("file-attached");
  await tl.tap(sheet.getByRole("button", { name: "Next" }), "tap:next", 1100);
  await sheet
    .getByLabel("Your name or how to reach you (optional)")
    .pressSequentially("Leaf & Kettle Tea", { delay: 30 });
  await tl.tap(sheet.getByRole("button", { name: "Seal and send" }), "tap:seal", 900);
  await expect(page.getByRole("dialog", { name: "Sealed for Aria" })).toBeVisible({ timeout: 180_000 });
  tl.mark("sealed");
  await page.waitForTimeout(3500);
  tl.mark("end");
  await stop(tl.marks);
});

test("Aria opens it in her inbox", async ({ browser }) => {
  test.setTimeout(600_000);
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  const started = Date.now();
  const page = await ctx.newPage();
  const tl = timeline(page, started);
  await restoreInBrowser(page, personaPhrase("demo-aria"));
  const box = page.getByLabel("Device passphrase");
  if (await box.isVisible().catch(() => false)) {
    await box.fill(PASS);
    await page.getByRole("button", { name: /^Unlock/ }).click();
  }
  await page.getByRole("link", { name: "Inbox" }).filter({ visible: true }).first().click();
  await page.waitForURL("**/app/inbox**");
  const stop = record(page, "aria", started);
  await page.getByRole("button", { name: "Messages", exact: true }).click();
  const list = page.getByRole("region", { name: "Inbox list" });
  const first = list.getByRole("button", { name: /Sealed · tap to open/ }).first();
  await expect(first).toBeVisible({ timeout: 60_000 });
  tl.mark("inbox-ready");
  await tl.tap(first, "tap:open", 2200);
  await expect(page.getByRole("region", { name: "Opened item" }).getByText(/tea-leaf mark/)).toBeVisible({
    timeout: 90_000,
  });
  tl.mark("opened");
  await page.waitForTimeout(3500);
  tl.mark("end");
  await stop(tl.marks);
});
