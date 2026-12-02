/**
 * "Add to my page" puts that one button on the live page and nothing else: another change that is still only in the
 * draft (here a block's new title) stays in the draft and off the live page. Source of truth: the page the API
 * serves to visitors, which is the signed record that is live.
 */
import { test, expect } from "./fixtures";
import { API, ensureOwner, restoreInBrowser } from "./owner";

test.use({ actionTimeout: 60_000 });

const OWNER = "mzk-e2e-requests";

interface LiveBlock {
  type: string;
  title: string;
  requestId?: string;
}
const livePage = async (name = OWNER) =>
  (
    (await (await fetch(`${API}/pages/${name}`)).json()) as {
      record: { body: { blocks: LiveBlock[]; displayName: string; version: number } };
    }
  ).record.body;

test("file request: Add to my page publishes only that button; other draft changes stay unpublished", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "desktop");
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-requests-owner", OWNER);
  const before = await livePage();
  const payTitle = before.blocks.find((b) => b.type === "pay")?.title ?? "";
  expect(payTitle).not.toBe("");

  await restoreInBrowser(page, owner.phrase);
  // A change that is not meant to be public yet: a block gets a new title in the draft, and is not published.
  const draftTitle = `Draft title ${Date.now().toString(36)}`;
  await page.getByRole("textbox", { name: "Title" }).first().fill(draftTitle);
  await expect(page.getByText("Draft saved", { exact: false }).or(page.getByText("Changes saved"))).toBeVisible({
    timeout: 30_000,
  });

  await page.getByRole("link", { name: "File requests" }).filter({ visible: true }).first().click();
  await page.waitForURL("**/app/requests");
  await page.getByRole("button", { name: "New request" }).first().click();
  const sheet = page.getByRole("dialog", { name: "New request" });
  const title = `Add to page ${Date.now().toString(36)}`;
  await sheet.getByLabel("Title").fill(title);
  await sheet.getByRole("button", { name: "Create request" }).click();
  const share = page.getByRole("dialog", { name: "Your request is ready" });
  await expect(share.getByText("publishes just that button")).toBeVisible({ timeout: 60_000 });
  await share.getByRole("button", { name: "Add to my page" }).click();
  await expect(page.getByText("Added to your page and published")).toBeVisible({ timeout: 120_000 });
  await page.screenshot({ path: info.outputPath("share-added.png") });

  // What visitors get: the button is there; the unpublished new title is not.
  const after = await livePage();
  expect(after.version).toBeGreaterThan(before.version);
  expect(after.blocks.some((b) => b.type === "fileRequest" && b.title === title)).toBe(true);
  expect(after.blocks.find((b) => b.type === "pay")?.title, "the unpublished title stayed off the live page").toBe(
    payTitle,
  );
  expect(after.blocks.some((b) => b.title === draftTitle)).toBe(false);
  expect(after.blocks.length).toBe(before.blocks.length + 1);

  // The owner's draft still holds the change, and the page says it is not published.
  await share.getByRole("button", { name: "Done" }).click();
  await page.getByRole("link", { name: "Blocks" }).filter({ visible: true }).first().click();
  await expect(page.getByRole("textbox", { name: "Title" }).first()).toHaveValue(draftTitle);
  await expect(page.getByRole("button", { name: "Publish" }).first()).toBeEnabled();
  await page.screenshot({ path: info.outputPath("myPage-after.png") });
});

test("shop product: Add button publishes only that button; other draft changes stay unpublished", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "desktop");
  test.setTimeout(300_000);
  const seller = await ensureOwner("shop-e2e-seller", "mzk-shop-e2e");
  const before = await livePage("mzk-shop-e2e");
  const payTitle = before.blocks.find((b) => b.type === "pay")?.title ?? "";

  await restoreInBrowser(page, seller.phrase);
  const draftTitle = `Draft title ${Date.now().toString(36)}`;
  await page.getByRole("textbox", { name: "Title" }).first().fill(draftTitle);
  await expect(page.getByText("Draft saved", { exact: false }).or(page.getByText("Changes saved"))).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("link", { name: "Shop" }).filter({ visible: true }).first().click();
  await page.waitForURL("**/app/shop");
  // A product that is published, so its Share tab can put it on the page.
  await page.getByRole("link", { name: "New product" }).first().click();
  await page.getByLabel("Name").fill(`Page button ${Date.now().toString(36)}`);
  await page.getByRole("radio", { name: /Digital file/ }).click();
  await page.getByLabel("Price").fill("0.02");
  await page.getByRole("button", { name: "Next: Customise" }).click();
  await page.waitForURL(/\/app\/shop\/pr[0-9a-f]+/, { timeout: 60_000 });
  await page.getByRole("tab", { name: "Content" }).click();
  await page.getByLabel("Text").first().fill("Thank you for buying.");
  await page
    .locator("input[type=file]")
    .last()
    .setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("thanks") });
  await expect(page.getByText("note.txt").first()).toBeVisible({ timeout: 60_000 });
  await page
    .getByRole("button", { name: /^Publish/ })
    .first()
    .click();
  await expect(page.getByText("Your product is live.")).toBeVisible({ timeout: 120_000 });
  await page.getByRole("tab", { name: "Share" }).click();
  await page.getByRole("button", { name: "Add button" }).click();
  await expect(page.getByText("Added to your page and published")).toBeVisible({ timeout: 120_000 });
  await page.screenshot({ path: info.outputPath("shop-share-added.png") });

  const after = await livePage("mzk-shop-e2e");
  expect(after.blocks.some((b) => b.type === "product")).toBe(true);
  expect(after.blocks.find((b) => b.type === "pay")?.title, "the unpublished title stayed off the live page").toBe(
    payTitle,
  );
  expect(after.blocks.some((b) => b.title === draftTitle)).toBe(false);
  expect(after.blocks.length).toBe(before.blocks.length + 1);
});
