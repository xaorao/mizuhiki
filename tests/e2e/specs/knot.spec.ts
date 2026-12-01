/**
 * W2.3 The knot is the key. A knot is drawn from a fingerprint, so the same bytes must draw the same knot on every
 * screen that shows them:
 *  - the sender's seal receipt and the owner's opened item (the envelope's SHA-256), in two separate browsers;
 *  - the foot of a public page, from the owner's ML-DSA-87 key read from QoreChain by the visitor's browser, and the
 *    key cards on /onchain, which show the same fingerprint as digits;
 *  - and the design page, where one changed byte draws another knot and reduced motion stops the tying.
 * Each knot carries `data-knot`, a hash of its description. The expected value is computed here from the same
 * bytes with the core library, and the key fingerprints from a QoreChain read made by this test, not by the page.
 * Source of truth: the envelope hash the API stored, the keys QoreChain holds, the bytes the screens print.
 */
import { knotFromHex, knotHash } from "@mizuhiki/core";
import { nameKeys } from "@mizuhiki/chain";
import { test, expect } from "./fixtures";
import { apiToken, ensureOwner, restoreInBrowser, API } from "./owner";

const OWNER = "mzk-e2e-editor";
const knotOf = (hex: string) => knotHash(knotFromHex(hex));

test("the sender's receipt and the owner's opened item show the same knot", async ({ browser }, info) => {
  test.setTimeout(300_000);
  const phone = info.project.name === "phone";
  const owner = await ensureOwner("e2e-editor", OWNER);
  const text = `A note with a knot. ${Date.now()}`;

  // ---- the visitor sends it anonymously and reads the receipt
  // Each party in a browser of its own, the phone project in a phone-sized one.
  const view = phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {};
  const vctx = await browser.newContext(view);
  const v = await vctx.newPage();
  await v.goto(`/@${OWNER}/message`);
  const sheet = v.getByRole("dialog", { name: "Send Kinari something private" });
  await sheet.getByLabel("Message").fill(text);
  await sheet.getByRole("button", { name: "Next" }).click();
  await sheet.getByRole("button", { name: "Seal and send" }).click();
  const done = v.getByRole("dialog", { name: "Sealed for Kinari" });
  await expect(done.getByText("Anonymous")).toBeVisible({ timeout: 120_000 });
  const sentHash = ((await done.innerText()).match(/([0-9a-f]{8} ?){8}/)?.[0] ?? "").replace(/ /g, "");
  expect(sentHash).toMatch(/^[0-9a-f]{64}$/);
  const receiptKnot = done.locator("svg[data-knot]");
  await expect(receiptKnot).toHaveCount(1);
  const sentKnot = await receiptKnot.getAttribute("data-knot");
  expect(sentKnot).toBe(knotOf(sentHash));
  // Named for a screen reader, with the first digits of what it was drawn from.
  expect(await receiptKnot.getAttribute("aria-label")).toMatch(
    new RegExp(
      `^Knot of this sealed item: .+ knot.*Fingerprint ${sentHash.slice(0, 4)} ${sentHash.slice(4, 8)} and more\\.$`,
      "i",
    ),
  );
  // The knot ties itself on the receipt: wait for the animation to end, then take the picture.
  await expect
    .poll(() =>
      receiptKnot.evaluate((el) => el.getAnimations({ subtree: true }).every((a) => a.playState === "finished")),
    )
    .toBe(true);
  await done.screenshot({ path: info.outputPath(`knot-receipt-${info.project.name}.png`) });

  // Source of truth: the API stored exactly that envelope, in the owner's index, under the same id.
  const token = await apiToken(owner);
  const idx = (await (await fetch(`${API}/owner/inbox`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
    rows: { id: string; envelope: string | null }[];
  };
  expect(idx.rows.find((r) => r.id === sentHash)?.envelope).toBe(sentHash);

  // ---- the owner opens it on their own device: same bytes, same knot
  const octx = await browser.newContext(view);
  const o = await octx.newPage();
  await restoreInBrowser(o, owner.phrase);
  await o.getByRole("link", { name: /Inbox/ }).first().click();
  await o.waitForURL("**/app/inbox");
  const list = o.getByRole("region", { name: "Inbox list" });
  await list
    .getByRole("button", { name: /Anonymous.*Sealed · tap to open/ })
    .first()
    .click();
  const detail = o.getByRole("region", { name: "Opened item" });
  await expect(detail.getByText(text)).toBeVisible({ timeout: 30_000 });
  const openedKnot = detail.locator("svg[data-knot]");
  await expect(openedKnot).toHaveCount(1);
  expect(await openedKnot.getAttribute("data-knot")).toBe(sentKnot);
  expect(await openedKnot.getAttribute("aria-label")).toContain("Knot of this sealed item");
  // The digits beside it are the receipt's digits.
  await expect(detail.getByText(sentHash.replace(/(.{8})/g, "$1 ").trim())).toBeVisible();
  await o.screenshot({ path: info.outputPath(`knot-opened-${info.project.name}.png`) });

  await vctx.close();
  await octx.close();
});

test("a public page shows its owner's key knot, drawn in the visitor's browser from what QoreChain holds", async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  // QoreChain's own answer, read by this test.
  const keys = await nameKeys("aria");
  expect(keys.signing.fingerprint).toMatch(/^[0-9A-F]{16}$/);
  const expected = knotOf(keys.signing.fingerprint ?? "");

  await page.goto("/@aria");
  await expect(page.getByText(/checked on QoreChain just now/)).toBeVisible({ timeout: 60_000 });
  const line = page.locator('svg[data-knot][aria-label^="Knot of @aria\'s signing key"]');
  await expect(line).toHaveCount(1);
  await line.scrollIntoViewIfNeeded();
  expect(await line.getAttribute("data-knot")).toBe(expected);
  // The digits on the page are the fingerprint /onchain prints: 16 hex digits in four groups.
  const digits = keys.signing.fingerprint?.replace(/(.{4})/g, "$1 ").trim() ?? "";
  await expect(page.getByText(digits)).toBeVisible();
  await page.screenshot({ path: info.outputPath(`knot-public-foot-${info.project.name}.png`), fullPage: true });

  // The same key's knot on the proof page, beside the same digits.
  await page.goto("/onchain");
  const signing = page.locator('svg[data-knot][aria-label^="Knot of @aria\'s signing key"]');
  await expect(signing).toHaveCount(1, { timeout: 60_000 });
  expect(await signing.getAttribute("data-knot")).toBe(expected);
  await expect(page.getByText(keys.signing.fingerprint ?? "")).toBeVisible();
  const sealing = page.locator('svg[data-knot][aria-label^="Knot of @aria\'s sealing key"]');
  await expect(sealing).toHaveCount(1);
  expect(await sealing.getAttribute("data-knot")).toBe(knotOf(keys.sealing.fingerprint ?? ""));
  await expect(page.getByText(keys.sealing.fingerprint ?? "")).toBeVisible();
  await signing.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`knot-onchain-${info.project.name}.png`) });
});

test("the design page: one changed byte draws another knot, and reduced motion stops the tying", async ({
  page,
}, info) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/design#knot");
  const first = page.locator("#knot figure").nth(0).locator("svg[data-knot]");
  const second = page.locator("#knot figure").nth(1).locator("svg[data-knot]");
  await expect(first).toHaveCount(1);
  expect(await first.getAttribute("data-knot")).toBe(knotOf("7F3A91C022BE0D14"));
  expect(await second.getAttribute("data-knot")).toBe(knotOf("7F3A91C022BE0D15"));
  expect(await first.getAttribute("data-knot")).not.toBe(await second.getAttribute("data-knot"));

  // Typing a fingerprint redraws the knot at once; text that is not hex says so and draws nothing.
  const field = page.getByLabel("Fingerprint (hex)");
  await field.fill("00112233445566ff");
  await expect(first).toHaveAttribute("data-knot", knotOf("00112233445566ff"));
  await field.fill("not hex");
  await expect(page.getByText("Type hexadecimal digits, in pairs.")).toBeVisible();
  await field.fill("7F3A91C022BE0D14");

  // Tying: the cords animate unless the person asked for less motion.
  const animation = () =>
    first
      .locator("path")
      .first()
      .evaluate((el) => getComputedStyle(el).animationName);
  expect(await animation()).not.toBe("none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(animation).toBe("none");
  expect(
    await first
      .locator("path")
      .first()
      .evaluate((el) => getComputedStyle(el).strokeDashoffset),
  ).toBe("0px");

  // Every size draws; the high-contrast theme keeps every knot visible.
  await page.locator("#knot").scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`knot-design-${info.project.name}.png`) });
  await page
    .getByRole("checkbox", { name: "High-contrast theme" })
    .or(page.getByRole("switch", { name: "High-contrast theme" }))
    .first()
    .click();
  await expect(page.locator("[data-theme=contrast]").first()).toBeVisible();
  await page.locator("#knot").scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`knot-design-contrast-${info.project.name}.png`) });
  expect(
    await first
      .locator("path")
      .first()
      .evaluate((el) => getComputedStyle(el).stroke),
  ).toBe("rgb(0, 0, 0)");
});
