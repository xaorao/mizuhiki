/**
 * Musubi is decoration: the mascot (its sleepy "z z" included) is hidden from assistive technology everywhere it
 * appears, so screen readers never read it out. Checked on the accessibility tree, not on innerText, which also
 * holds hidden text.
 */
import { test, expect } from "./fixtures";
import { ensureOwner, restoreInBrowser } from "./owner";
import { evidence } from "./evidence";

test.use({ actionTimeout: 60_000 });

test("the sleepy Musubi on Open elsewhere and on an empty state is not in the accessibility tree", async ({
  page,
  context,
}, info) => {
  test.skip(
    info.project.name !== "desktop",
    "the accessibility tree is the same on a phone; the side bar is desktop only",
  );
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", "mzk-e2e-editor");
  await restoreInBrowser(page, owner.phrase);

  const second = await context.newPage();
  await second.goto("/login");
  await expect(second.getByRole("heading", { name: "Open elsewhere" })).toBeVisible();
  // The z marks are there as SVG text (innerText includes them) …
  expect(await second.locator("main").innerText()).toMatch(/\bz\b/);
  // … and absent from what a screen reader gets.
  const tree = await second.locator("body").ariaSnapshot();
  expect(tree).not.toMatch(/\bz\b/);
  expect(tree).toContain("Open elsewhere");
  await evidence(second, info, "sw07-open-elsewhere");
  await second.close();

  // Every Musubi drawn on the owner's pages, sleepy ones on empty states included, is aria-hidden.
  for (const path of ["Proofs", "Inbox", "Forms"]) {
    // The Inbox link carries its unread count in its name ("Inbox1"), so match the start of the name.
    await page
      .getByRole("link", { name: new RegExp(`^${path}`) })
      .first()
      .click();
    await expect(page.getByRole("heading", { name: path, level: 1 })).toBeVisible();
    const faces = page.locator("[data-face]");
    for (const f of await faces.all()) await expect(f).toHaveAttribute("aria-hidden", "true");
    expect(await page.locator("body").ariaSnapshot()).not.toMatch(/\bz\b/);
  }
});
