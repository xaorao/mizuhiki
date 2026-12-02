/**
 * One account on two devices, one page draft. The second device to save no longer overwrites the first:
 * - changes that do not touch the same thing are combined, and the person is told;
 * - changes to the same thing stop the save and ask, with a way to take the newer draft and a way to keep this
 *   device's changes; nothing is lost without being said.
 * Source of truth: what a device that opens the draft fresh (a reload) shows, which is what the server holds.
 */
import type { Browser, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 60_000 });

const NAME = "mzk-e2e-two-tabs";
const device = async (browser: Browser, phrase: string): Promise<Page> => {
  const p = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await restoreInBrowser(p, phrase);
  await expect(p.getByRole("main").getByRole("heading", { name: "My page" })).toBeVisible();
  return p;
};
const addLink = async (p: Page, host: string) => {
  await p.getByRole("button", { name: "Add", exact: true }).first().click();
  const sheet = p.getByRole("dialog", { name: "Add" });
  await sheet.getByLabel("Paste a link or search").fill(`${host}/work`);
  await sheet.getByRole("button", { name: new RegExp(`Add a link to ${host.replace(".", "\\.")}`) }).click();
};
const saved = (p: Page) => expect(p.getByText("Changes saved")).toBeVisible({ timeout: 30_000 });
const reload = async (p: Page) => {
  await gotoUnlocked(p, "/app");
  await expect(p.getByRole("main").getByRole("heading", { name: "My page" })).toBeVisible();
};
const titleBox = (p: Page) => p.getByRole("textbox", { name: "Title" }).first();

test("two devices: blocks added on each are combined, not overwritten", async ({ browser }, info) => {
  test.skip(info.project.name !== "desktop", "two devices run once");
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-two-tabs", NAME);
  const A = await device(browser, owner.phrase);
  const B = await device(browser, owner.phrase);

  await addLink(A, "alpha.example");
  await saved(A);
  // B opened its copy before A's change; it adds its own block.
  await addLink(B, "beta.example");
  await expect(B.getByText("Both sets of changes are now together here; nothing was lost.")).toBeVisible({
    timeout: 30_000,
  });
  await B.screenshot({ path: info.outputPath("B-combined.png") });
  // B shows both blocks at once.
  await expect(B.getByText("Alpha", { exact: true }).first()).toBeVisible();
  await expect(B.getByText("Beta", { exact: true }).first()).toBeVisible();

  // And so does every device that opens the draft afresh, A included.
  await reload(A);
  await expect(A.getByText("Alpha", { exact: true }).first()).toBeVisible();
  await expect(A.getByText("Beta", { exact: true }).first()).toBeVisible();
});

test("two devices: the same block changed on both stops the save and asks; both ways out keep what was chosen", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "two devices run once");
  test.setTimeout(400_000);
  const owner = await ensureOwner("e2e-two-tabs", NAME);
  const A = await device(browser, owner.phrase);
  const B = await device(browser, owner.phrase);

  // First clash: B takes the newer draft.
  await titleBox(A).fill("Title from A");
  await saved(A);
  await titleBox(B).fill("Title from B");
  const alert = B.getByRole("alert").filter({ hasText: "This page changed on another device." });
  await expect(alert).toBeVisible({ timeout: 30_000 });
  await expect(alert.getByText("was changed on both devices")).toBeVisible();
  await expect(B.getByText("Saving paused")).toBeVisible();
  await B.screenshot({ path: info.outputPath("B-conflict.png") });
  await alert.getByRole("button", { name: "Load the newer draft" }).click();
  await expect(alert).toHaveCount(0);
  await expect(titleBox(B)).toHaveValue("Title from A");

  // Second clash: B keeps its own changes.
  await titleBox(A).fill("Second title from A");
  await saved(A);
  await titleBox(B).fill("Second title from B");
  await expect(alert).toBeVisible({ timeout: 30_000 });
  await alert.getByRole("button", { name: "Keep my changes" }).click();
  await expect(alert).toHaveCount(0);
  await expect(B.getByText("Changes saved")).toBeVisible({ timeout: 30_000 });
  await expect(titleBox(B)).toHaveValue("Second title from B");

  // What the server holds now: B's version, for A and for any device that opens the draft.
  await reload(A);
  await expect(titleBox(A)).toHaveValue("Second title from B");
  await A.screenshot({ path: info.outputPath("A-after.png") });
});
