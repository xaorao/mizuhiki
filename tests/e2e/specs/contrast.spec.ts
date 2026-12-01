/**
 * High-contrast mode (spec 4.8). A visitor whose device asks for more contrast gets it before the first paint,
 * with no flash and no CSP error; an owner can turn it on or off in Settings, the choice survives a reload, and
 * "Follow this device" goes back to the device setting. Source of truth: the root element's data-theme and the
 * computed colours (white ground, black ink).
 */
import { test, expect } from "./fixtures";
import { ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const NAME = "mzk-e2e-editor";
const theme = (p: import("@playwright/test").Page) => p.evaluate(() => document.documentElement.dataset.theme ?? null);
const colours = (p: import("@playwright/test").Page) =>
  p.evaluate(() => {
    const cs = getComputedStyle(document.body);
    return { bg: cs.backgroundColor, ink: cs.color };
  });

test("high contrast follows the device before the first paint, on public pages", async ({ browser }, info) => {
  const ctx = await browser.newContext({ ...(info.project.use as object), contrast: "more" });
  const p = await ctx.newPage();
  const errors: string[] = [];
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  p.on("pageerror", (e) => errors.push(e.message));
  // Read the attribute as soon as the HTML is parsed: before React or any stylesheet-driven paint.
  await p.goto("/", { waitUntil: "commit" });
  await p.waitForFunction(() => document.readyState !== "loading" || !!document.body);
  await expect.poll(() => theme(p)).toBe("contrast");
  await p.waitForLoadState("networkidle");
  expect(await theme(p)).toBe("contrast");
  expect(await colours(p)).toEqual({ bg: "rgb(255, 255, 255)", ink: "rgb(0, 0, 0)" });
  await p.screenshot({ path: info.outputPath("landing-contrast.png") });
  for (const path of [`/@${NAME}`, "/proof", "/login"]) {
    await p.goto(path, { waitUntil: "networkidle" });
    expect(await theme(p), path).toBe("contrast");
    await p.screenshot({
      path: info.outputPath(`${path.replace(/[^a-z@-]/g, "") || "root"}-contrast.png`),
      fullPage: true,
    });
  }
  expect(errors).toEqual([]);
  await ctx.close();

  // A device that does not ask for it gets the normal theme.
  const plain = await browser.newContext({ ...(info.project.use as object), contrast: "no-preference" });
  const q = await plain.newPage();
  await q.goto("/", { waitUntil: "networkidle" });
  expect(await theme(q)).toBeNull();
  await plain.close();
});

test("high contrast for a visitor: a switch in the footer of every public page, kept across pages and reloads", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  await ensureOwner("e2e-editor", NAME);
  const ctx = await browser.newContext({ ...(info.project.use as object), contrast: "no-preference" });
  const p = await ctx.newPage();
  const errors: string[] = [];
  // /judge reads the demo pages @aria and @rohan.law, which exist only where the demo data was seeded.
  p.on(
    "console",
    (m) => m.type() === "error" && !/\/pages\/(aria|rohan\.law)$/.test(m.location().url) && errors.push(m.text()),
  );
  p.on("pageerror", (e) => errors.push(e.message));
  const sw = () => p.getByRole("switch", { name: "High contrast" });
  const stored = () => p.evaluate(() => localStorage.getItem("mz-contrast"));
  const pages = ["/", `/@${NAME}`, "/judge", "/onchain", "/tour", "/proof", "/legal/privacy", "/legal/terms"];

  // Off to begin with on every public page, and the switch is there to find at the foot of each.
  for (const path of pages) {
    await p.goto(path);
    await expect(sw(), path).toBeVisible({ timeout: 60_000 });
    await sw().scrollIntoViewIfNeeded();
    await expect(sw(), path).toHaveAttribute("aria-checked", "false");
    expect(await theme(p), path).toBeNull();
  }

  // On the landing page: switch it on. The page changes at once, the choice is kept on this device, and the same
  // setting as Settings > Display (mz-contrast) is what is written.
  await p.goto("/");
  await sw().scrollIntoViewIfNeeded();
  await p.screenshot({ path: info.outputPath("footer-switch-off.png") });
  await sw().click();
  await expect(sw()).toHaveAttribute("aria-checked", "true");
  expect(await theme(p)).toBe("contrast");
  expect(await stored()).toBe("on");
  expect(await colours(p)).toEqual({ bg: "rgb(255, 255, 255)", ink: "rgb(0, 0, 0)" });
  await p.screenshot({ path: info.outputPath("footer-switch-on.png") });

  // It follows the visitor to every other public page, and survives a reload there, with no flash of the other theme.
  for (const path of pages.slice(1)) {
    await p.goto(path);
    expect(await theme(p), path).toBe("contrast");
    await expect(sw(), path).toBeVisible({ timeout: 60_000 });
    await expect(sw(), path).toHaveAttribute("aria-checked", "true");
  }
  await p.reload({ waitUntil: "commit" });
  await expect.poll(() => theme(p)).toBe("contrast");
  await p.screenshot({ path: info.outputPath("footer-legal-contrast.png"), fullPage: true });

  // By keyboard: focus it, Space turns it off, and that too is kept.
  await sw().focus();
  await p.keyboard.press("Space");
  await expect(sw()).toHaveAttribute("aria-checked", "false");
  expect(await theme(p)).toBeNull();
  expect(await stored()).toBe("off");
  await p.goto("/proof");
  expect(await theme(p)).toBeNull();
  await expect(sw()).toHaveAttribute("aria-checked", "false");
  expect(errors).toEqual([]);
  await ctx.close();

  // A device that asks for more contrast starts with the switch on, and a visitor can turn it off.
  const asked = await browser.newContext({ ...(info.project.use as object), contrast: "more" });
  const q = await asked.newPage();
  await q.goto("/legal/privacy");
  const swq = q.getByRole("switch", { name: "High contrast" });
  await expect(swq).toHaveAttribute("aria-checked", "true");
  await swq.click();
  await expect(swq).toHaveAttribute("aria-checked", "false");
  expect(await theme(q)).toBeNull();
  await asked.close();
});

test("high contrast in Settings: on, kept after a reload, off, and back to the device", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", NAME);
  const ctx = await browser.newContext({ ...(info.project.use as object), contrast: "more" });
  const p = await ctx.newPage();
  await restoreInBrowser(p, owner.phrase);
  await gotoUnlocked(p, "/app/settings");
  const control = p.getByRole("group", { name: "High contrast" });
  await expect(control).toBeVisible();
  // Follows the device by default, and the device asks for more contrast.
  await expect(control.getByRole("button", { name: "Follow this device" })).toHaveAttribute("aria-pressed", "true");
  expect(await theme(p)).toBe("contrast");

  await control.getByRole("button", { name: "Off" }).click();
  expect(await theme(p)).toBeNull();
  await p.screenshot({ path: info.outputPath("settings-off.png") });
  await gotoUnlocked(p, "/app/settings");
  expect(await theme(p)).toBeNull();
  await expect(p.getByRole("button", { name: "Off" })).toHaveAttribute("aria-pressed", "true");

  await p.getByRole("button", { name: "On" }).click();
  expect(await theme(p)).toBe("contrast");
  await p.locator("#display").scrollIntoViewIfNeeded();
  await p.screenshot({ path: info.outputPath("settings-on.png") });
  await gotoUnlocked(p, "/app/inbox");
  expect(await theme(p)).toBe("contrast");
  await p.screenshot({ path: info.outputPath("inbox-contrast.png"), fullPage: true });

  // Back to the device: still on, because this device asks for more contrast.
  await gotoUnlocked(p, "/app/settings");
  await p.getByRole("button", { name: "Follow this device" }).click();
  expect(await theme(p)).toBe("contrast");
  await p.emulateMedia({ contrast: "no-preference" });
  await expect.poll(() => theme(p)).toBeNull();
  await ctx.close();
});
