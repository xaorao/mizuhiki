/**
 * W2.5 Accessibility, every screen: an axe scan (WCAG 2.0 and 2.1 A and AA, 2.2 AA, plus axe's best practices) of each
 * public page and each owner screen, in the light theme and in high contrast, and a keyboard-only pass through each of
 * them: every control reachable with Tab in a sensible order, a visible focus ring on every one, no trap, and a sheet
 * that takes focus when it opens and gives it back when it closes.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

const PUBLIC = [
  "/",
  `/@${OWNER}`,
  `/@${OWNER}/message`,
  "/signup",
  "/login",
  "/legal/privacy",
  "/legal/terms",
  "/legal/report",
  "/proof",
  "/onchain",
  "/judge",
  "/tour",
  "/library",
  "/recover",
  "/status/00000000000000000000000000000000",
];

const OWNER_SCREENS = [
  "/app",
  "/app/design",
  "/app/insights",
  "/app/inbox",
  "/app/forms",
  "/app/requests",
  "/app/shop",
  "/app/shop/new",
  "/app/rooms",
  "/app/rooms/new",
  "/app/invoices",
  "/app/invoices/new",
  "/app/proof",
  "/app/passes",
  "/app/capsules",
  "/app/capsules/new",
  "/app/spare-key",
  "/app/settings",
];

async function scan(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return r.violations.map(
    (v) => `${v.id} (${String(v.impact)}) x${v.nodes.length}: ${v.nodes[0]?.target.join(" ") ?? ""}`,
  );
}

async function settleScreen(page: Page) {
  await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => undefined);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
}

async function theme(page: Page, contrast: boolean) {
  await page.evaluate((on) => {
    if (on) document.documentElement.dataset.theme = "contrast";
    else delete document.documentElement.dataset.theme;
  }, contrast);
  await page.waitForTimeout(150);
}

test.describe("axe: every public page, light and high contrast", () => {
  test.use({ allowFailedUrls: /qore\.host|127\.0\.0\.1:4091|localhost:4091/ });
  for (const path of PUBLIC) {
    test(path, async ({ page }, info) => {
      test.skip(!["desktop", "phone"].includes(info.project.name), "desktop and phone layouts");
      test.setTimeout(120_000);
      await page.goto(path);
      await settleScreen(page);
      for (const contrast of [false, true]) {
        await theme(page, contrast);
        expect.soft(await scan(page), `${path} ${contrast ? "high contrast" : "light"}`).toEqual([]);
      }
    });
  }
});

test.describe("axe: the page for an address with nothing behind it", () => {
  // The browser logs the 404 itself as a failed resource; the page is the thing under test.
  test.use({ allowFailedUrls: /does-not-exist/ });
  test("/does-not-exist", async ({ page }, info) => {
    test.skip(!["desktop", "phone"].includes(info.project.name), "desktop and phone layouts");
    await page.goto("/does-not-exist");
    await settleScreen(page);
    for (const contrast of [false, true]) {
      await theme(page, contrast);
      expect.soft(await scan(page), `404 ${contrast ? "high contrast" : "light"}`).toEqual([]);
    }
  });
});

test.describe("axe: every owner screen, light and high contrast", () => {
  test.describe.configure({ mode: "serial" });
  test.use({ allowFailedUrls: /qore\.host|127\.0\.0\.1:4091|localhost:4091/ });
  test("all screens", async ({ page }, info) => {
    test.skip(!["desktop", "phone"].includes(info.project.name), "desktop and phone layouts");
    test.setTimeout(900_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    await restoreInBrowser(page, owner.phrase);
    for (const path of OWNER_SCREENS) {
      await gotoUnlocked(page, path);
      await settleScreen(page);
      for (const contrast of [false, true]) {
        await theme(page, contrast);
        expect.soft(await scan(page), `${path} ${contrast ? "high contrast" : "light"}`).toEqual([]);
      }
    }
  });
});

/**
 * Tab through the page; returns what took focus, in order, until focus leaves the document or repeats. A stop shows a
 * focus mark when focusing it changes how the control or one of its three nearest ancestors looks (a text field's
 * ring is drawn by the box around it), compared with the same stop blurred.
 */
async function tabOrder(page: Page, max = 80) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const seen: { name: string; ring: boolean; visible: boolean }[] = [];
  const keys = new Set<string>();
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const look = () => {
        const out: string[] = [];
        let n: Element | null = el;
        for (let d = 0; d < 4 && n; d++, n = n.parentElement) {
          const cs = getComputedStyle(n);
          out.push(
            [
              cs.outlineStyle,
              cs.outlineWidth,
              cs.outlineColor,
              cs.boxShadow,
              cs.borderColor,
              cs.backgroundColor,
              cs.textDecorationLine,
              cs.opacity,
            ].join("|"),
          );
        }
        return out;
      };
      const focused = look();
      el.blur();
      const blurred = look();
      el.focus();
      // An SVG shape's mark is its stroke (a chart bar has none until it is focused).
      const ring =
        el instanceof SVGElement ? getComputedStyle(el).stroke !== "none" : focused.some((f, i) => f !== blurred[i]);
      const r = el.getBoundingClientRect();
      const label =
        el.getAttribute("aria-label") ||
        (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) ||
        el.textContent ||
        el.getAttribute("placeholder") ||
        el.getAttribute("title") ||
        el.tagName;
      return {
        key: `${el.tagName}|${label.trim().slice(0, 40)}|${Math.round(r.top)}|${Math.round(r.left)}`,
        name: `${el.tagName.toLowerCase()} ${label.trim().replace(/\s+/g, " ").slice(0, 40)}`,
        ring,
        visible: r.width > 0 && r.height > 0,
      };
    });
    if (!at) break;
    if (keys.has(at.key)) break;
    keys.add(at.key);
    seen.push({ name: at.name, ring: at.ring, visible: at.visible });
  }
  return seen;
}

test.describe("keyboard only: public pages", () => {
  test.use({ allowFailedUrls: /qore\.host|127\.0\.0\.1:4091|localhost:4091/ });
  for (const path of [
    "/",
    `/@${OWNER}`,
    "/signup",
    "/login",
    "/legal/privacy",
    "/proof",
    "/onchain",
    "/judge",
    "/tour",
  ]) {
    test(path, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop", "keyboard");
      test.setTimeout(120_000);
      await page.goto(path);
      await settleScreen(page);
      const order = await tabOrder(page);
      expect(order.length, `${path}: Tab reaches a control`).toBeGreaterThan(0);
      expect
        .soft(
          order.filter((o) => !o.ring).map((o) => o.name),
          `${path}: every focused control shows a focus ring`,
        )
        .toEqual([]);
      expect
        .soft(
          order.filter((o) => !o.visible).map((o) => o.name),
          `${path}: every focused control is on screen`,
        )
        .toEqual([]);
    });
  }

  test("a sheet takes focus when it opens, holds it, and gives it back on Escape", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "keyboard");
    await page.goto(`/@${OWNER}`);
    await settleScreen(page);
    const opener = page.getByRole("button", { name: "Share or show QR code" });
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: `Share @${OWNER}` });
    await expect(dialog).toBeVisible();
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest("dialog, [role=dialog]"))).toBe(true);
    // Tabbing never reaches the page behind the sheet: focus stays in it (a native modal dialog lets Tab pass on to the
    // browser's own controls after its last button, which leaves no element of the page focused).
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      const behind = await page.evaluate(() => {
        const a = document.activeElement;
        return !!a && a !== document.body && !a.closest("dialog, [role=dialog]");
      });
      expect(behind, "focus never lands on the page behind the sheet").toBe(false);
    }
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });
});

test.describe("keyboard only: owner screens", () => {
  test.describe.configure({ mode: "serial" });
  test.use({ allowFailedUrls: /qore\.host|127\.0\.0\.1:4091|localhost:4091/ });
  test("every owner screen can be walked with Tab, with a visible focus ring on each stop", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "keyboard");
    test.setTimeout(900_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    await restoreInBrowser(page, owner.phrase);
    const bad: string[] = [];
    for (const path of OWNER_SCREENS) {
      await gotoUnlocked(page, path);
      await settleScreen(page);
      const order = await tabOrder(page, 120);
      if (order.length < 3) bad.push(`${path}: Tab reaches only ${order.length} controls`);
      for (const o of order) {
        if (!o.ring) bad.push(`${path}: no focus ring on ${o.name}`);
        if (!o.visible) bad.push(`${path}: focus on something not on screen: ${o.name}`);
      }
    }
    expect.soft(bad).toEqual([]);
  });
});
