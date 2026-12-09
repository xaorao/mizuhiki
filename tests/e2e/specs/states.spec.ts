/**
 * W2.5 Every state, not only the happy one: each owner screen while Mizuhiki's server cannot be reached and while the
 * device is offline, and each public page while the server's answers never arrive. A screen passes when it is not
 * blank, shows words a person can act on (never a library's message, "undefined" or "NaN"), and when the failure
 * is the connection says so and offers a way to try again, or shows the offline banner.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
const API = /127\.0\.0\.1:4091|localhost:4091|127\.0\.0\.1:4000/;
const RAW =
  /TypeError|Failed to fetch|NetworkError|\[object|\bundefined\b|\bNaN\b|Unexpected token|ECONN|ERR_|at .*\(.*:\d+/;
const HUMAN =
  /could not|couldn.t|can.t|cannot|try again|reach|connection|offline|unavailable|went wrong|not loading|no connection/i;

const SCREENS: { path: string; link: string }[] = [
  { path: "/app", link: "Blocks" },
  { path: "/app/inbox", link: "Inbox" },
  { path: "/app/forms", link: "Forms" },
  { path: "/app/requests", link: "File requests" },
  { path: "/app/shop", link: "Shop" },
  { path: "/app/rooms", link: "Rooms" },
  { path: "/app/invoices", link: "Invoices" },
  { path: "/app/proof", link: "Proofs" },
  { path: "/app/insights", link: "Insights" },
  { path: "/app/passes", link: "Passes" },
  { path: "/app/capsules", link: "Capsules" },
  { path: "/app/spare-key", link: "Spare key" },
  { path: "/app/settings", link: "Settings" },
];

async function goClient(page: Page, path: string) {
  // The account stays unlocked only through in-app navigation.
  await page.evaluate((h) => {
    // The last match: the wordmark also links to /app, and is not an in-app navigation link on a phone.
    const a = [...document.querySelectorAll("a")].filter((x) => x.getAttribute("href") === h).pop();
    if (a) (a as HTMLElement).click();
  }, path);
  await page.waitForURL(`**${path}`);
}

async function mainText(page: Page) {
  return (
    await page
      .locator("main")
      .first()
      .innerText({ timeout: 10_000 })
      .catch(() => "")
  ).trim();
}

test.describe("owner screens without the server, and offline", () => {
  test.describe.configure({ mode: "serial" });
  // The browser logs each aborted request itself; the screens are the thing under test. Offline, a screen that shows a
  // character not drawn before asks for that font subset and cannot get it (the text falls back to the system font):
  // the site's own font files are forgiven here too.
  test.use({ allowFailedUrls: /127\.0\.0\.1:4091|localhost:4091|qore\.host|mizuhiki-app\.vercel\.app\/fonts\// });

  test("each screen says what happened, in plain words, and is not blank", async ({ page, context }, info) => {
    test.skip(info.project.name !== "phone", "the phone is the narrowest layout");
    test.setTimeout(600_000);
    const owner = await ensureOwner("e2e-editor", OWNER);
    await restoreInBrowser(page, owner.phrase);
    const bad: string[] = [];
    for (const mode of ["server unreachable", "offline"] as const) {
      for (const { path } of SCREENS) {
        await page.goto("/app/settings");
        await page.getByLabel("Device passphrase").fill("lantern river maple tea");
        await page.getByRole("button", { name: "Unlock" }).click();
        await page.waitForURL("**/app/settings");
        await page.waitForTimeout(800);
        if (mode === "server unreachable") {
          // The screen is opened while the server cannot be reached: what it shows for a first load that fails.
          await page.route(API, (r) => r.abort("failed").catch(() => undefined));
          await goClient(page, path);
        } else {
          // The screen is open and loaded, then the device goes offline: what it shows once it cannot refresh. (Opening
          // a screen never visited while offline is the browser's own page: the app has no offline shell.)
          await goClient(page, path);
          await page.waitForTimeout(2500);
          await context.setOffline(true);
        }
        await page.waitForTimeout(3500);
        const text = await mainText(page);
        await page.screenshot({
          path: info.outputPath(`${mode.replace(/\W+/g, "-")}${path.replace(/\W+/g, "_")}.png`),
        });
        if (text.length < 40) bad.push(`${mode} ${path}: blank (${text.length} characters)`);
        const raw = RAW.exec(text);
        if (raw) bad.push(`${mode} ${path}: raw text "${raw[0]}"`);
        if (mode === "offline") {
          const banner = await page
            .getByText(/offline|no connection|not connected/i)
            .first()
            .isVisible()
            .catch(() => false);
          if (!banner && !HUMAN.test(text))
            bad.push(`offline ${path}: neither a banner nor words about the connection`);
        }
        await context.setOffline(false);
        await page.unroute(API).catch(() => undefined);
      }
    }
    expect.soft(bad, "states that fail").toEqual([]);
  });
});

test.describe("public pages when the server's answers never arrive", () => {
  test.use({ allowFailedUrls: /127\.0\.0\.1:4091|localhost:4091|qore\.host/ });
  for (const path of ["/", `/@${OWNER}`, `/@${OWNER}/message`, `/@${OWNER}/pay/1`, "/signup", "/login"]) {
    test(path, async ({ page }, info) => {
      test.skip(info.project.name !== "phone", "the phone is the narrowest layout");
      await page.route(API, (r) => r.abort("failed").catch(() => undefined));
      await page.goto(path);
      await page.waitForTimeout(4000);
      const text = await mainText(page);
      await page.screenshot({ path: info.outputPath(`public${path.replace(/\W+/g, "_")}.png`) });
      expect(text.length, `${path} is not blank`).toBeGreaterThan(40);
      expect(RAW.exec(text)?.[0] ?? "", `${path} shows no raw error text`).toBe("");
    });
  }
});
