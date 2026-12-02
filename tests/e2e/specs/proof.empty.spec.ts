/**
 * An empty file has nothing to prove: its SHA-256 is the same for every empty file, so the owner's Proofs page and
 * the public check page refuse it on this device, say why, and open no sheet. Nothing reaches QoreChain, so the
 * source of truth is the page itself: no "Prove it existed" dialog, no navigation to a certificate.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const NAME = "mzk-e2e-editor";
const EMPTY = { name: "empty.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(0) };
const SAID = "This file is empty (0 bytes), so there is nothing to prove. Nothing left your device.";
test.use({ actionTimeout: 60_000 });

test("proofs: an empty file is refused before anything can be anchored", async ({ page }, info) => {
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", NAME);
  await restoreInBrowser(page, owner.phrase);
  // The phone keeps Proofs behind the menu; a direct load (then unlock) reaches it the same way on both.
  await gotoUnlocked(page, "/app/proof");
  await page.locator('input[type="file"]').setInputFiles(EMPTY);
  await expect(page.getByRole("alert").filter({ hasText: SAID })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Prove it existed" })).toHaveCount(0);
  await expect(page.getByText("e3b0c44298fc1c149afbf4c8996fb924")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("proofs-empty.png") });

  // A real file afterwards clears the refusal and opens the sheet as before; the test never anchors.
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from(`not empty ${Date.now()}`) });
  const sheet = page.getByRole("dialog", { name: "Prove it existed" });
  await expect(sheet.getByRole("button", { name: "Anchor on QoreChain" })).toBeVisible();
  await expect(page.getByText(SAID)).toHaveCount(0);
});

test("public check page: an empty file is refused instead of looked up", async ({ page }, info) => {
  await page.goto("/proof");
  await page.locator('input[type="file"]').setInputFiles(EMPTY);
  await expect(page.getByRole("alert").filter({ hasText: SAID })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/proof");
  await page.screenshot({ path: info.outputPath("check-empty.png") });
});
