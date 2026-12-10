/**
 * Design screen: a file that is not an image leaves only the reason and a way on (no empty crop circle); the avatar
 * initials come from letters; leaving with unsaved changes asks first (Save and leave, Leave without saving, Stay),
 * and leaving by the browser's back button keeps the changes for this tab.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";
import { evidence } from "./evidence";

test.use({ actionTimeout: 60_000 });

async function openDesign(page: Page) {
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);
  await gotoUnlocked(page, "/app/design");
  await expect(page.getByRole("heading", { name: "Design", exact: true })).toBeVisible();
  await hideDevBadge(page);
}
// The Next.js dev-tools badge (dev server only) sits over the phone tab bar's first tab.
const hideDevBadge = (page: Page) => page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
const blocksLink = (page: Page) => page.getByRole("link", { name: "Blocks", exact: true });
/** Design from the side bar (desktop) or the More sheet (phone), the way an owner gets there. */
async function toDesign(page: Page) {
  const direct = page.getByRole("link", { name: "Design", exact: true });
  if (await direct.isVisible()) await direct.click();
  else {
    await page.getByRole("navigation", { name: "Owner sections" }).getByRole("button", { name: "More" }).click();
    await page.getByRole("dialog", { name: "Everything" }).getByRole("link", { name: "Design", exact: true }).click();
  }
  await expect(page.getByRole("heading", { name: "Design", exact: true })).toBeVisible();
}

test("a file that is not an image: the reason and Choose another photo, nothing else", async ({ page }, info) => {
  test.setTimeout(240_000);
  await openDesign(page);
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "notes.txt",
      mimeType: "image/png",
      buffer: Buffer.from("this is not an image"),
    });
  const error = page.getByRole("alert").filter({ hasText: "This file is not an image we can read" });
  await expect(error).toBeVisible();
  await error.scrollIntoViewIfNeeded();
  await evidence(page, info, "ds04-not-an-image");
  await expect(page.getByText("Zoom", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Use this photo" })).toHaveCount(0);
  await expect(page.getByLabel("Drag to place your photo")).toHaveCount(0);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose another photo" }).click();
  await chooser;
  await expect(error).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Change profile photo" })).toBeVisible();
});

test("initials come from letters: Kinari <b>Studio</b> shows KS", async ({ page }, info) => {
  test.setTimeout(240_000);
  await openDesign(page);
  await page.getByLabel("Display name").fill("Kinari <b>Studio</b> 🌸 木綿");
  const preview = page.locator("aside");
  if (info.project.name === "desktop") {
    await expect(preview.getByText("KS", { exact: true })).toBeVisible();
    await expect(preview.getByText("K<", { exact: true })).toHaveCount(0);
    await evidence(page, info, "ds07-initials");
  }
  await page.getByRole("button", { name: "Discard" }).click();
});

test("leaving with unsaved changes asks; Stay, Leave without saving and Save and leave do what they say", async ({
  page,
}, info) => {
  test.setTimeout(300_000);
  await openDesign(page);
  const matcha = page.getByRole("radio", { name: "Matcha" });

  await matcha.click();
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await blocksLink(page).click();
  const ask = page.getByRole("dialog", { name: "Save your design first?" });
  await expect(ask).toBeVisible();
  await evidence(page, info, "ds06-ask");
  await ask.getByRole("button", { name: "Stay" }).click();
  await expect(ask).toBeHidden();
  await expect(page).toHaveURL(/\/app\/design$/);
  await expect(matcha).toHaveAttribute("aria-checked", "true");

  await blocksLink(page).click();
  await ask.getByRole("button", { name: "Leave without saving" }).click();
  await expect(page.getByRole("heading", { name: "My page", level: 1 })).toBeVisible();
  await toDesign(page);
  await expect(page.getByText(/^(Saved · not published yet|Published)$/)).toBeVisible();
  await expect(matcha).toHaveAttribute("aria-checked", "false");

  await matcha.click();
  await blocksLink(page).click();
  await ask.getByRole("button", { name: "Save and leave" }).click();
  await expect(page.getByRole("heading", { name: "My page", level: 1 })).toBeVisible();
  await expect(page.getByText("Design saved. Publish when you are ready.")).toBeVisible();
  await toDesign(page);
  await expect(page.getByText(/^(Saved · not published yet|Published)$/)).toBeVisible();
  await expect(matcha).toHaveAttribute("aria-checked", "true");
  await evidence(page, info, "ds06-saved");
});

test("leaving by the back button keeps the unsaved changes for this tab and says so", async ({ page }, info) => {
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);
  await expect(page.getByRole("heading", { name: "My page", level: 1 })).toBeVisible();
  await hideDevBadge(page);
  await toDesign(page);
  const fuji = page.getByRole("radio", { name: "Fuji" });
  await fuji.click();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "My page", level: 1 })).toBeVisible();
  await page.goForward();
  await expect(page.getByText("Your unsaved design changes are still here.")).toBeVisible();
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await expect(fuji).toHaveAttribute("aria-checked", "true");
  await evidence(page, info, "ds06-kept");
});
