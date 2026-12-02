/**
 * Forms that are not published yet, as the owner sees them:
 * - a new multiple-choice question shows "Choice 1", "Choice 2" only as placeholders, and Publish refuses while a
 *   choice is still empty (nothing is signed or sent), naming the question;
 * - the list of forms shows the draft's own title, opened on this device from the sealed draft, not "Untitled draft".
 * Source of truth: GET /owner/forms says the form has no published record (the refusal sent nothing), and the
 * sealed draft the list opens is the one the editor saved.
 */
import { test, expect } from "./fixtures";
import { API, apiToken, ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const NAME = "mzk-e2e-editor";
test.use({ actionTimeout: 60_000 });

test("an unpublished form keeps its title in the list, and untouched choices cannot be published", async ({
  page,
}, info) => {
  test.setTimeout(300_000);
  const owner = await ensureOwner("e2e-editor", NAME);
  const title = `Draft intake ${Date.now().toString(36)}`;
  await restoreInBrowser(page, owner.phrase);
  await gotoUnlocked(page, "/app/forms");
  await page.getByRole("button", { name: "New form" }).first().click();
  await page.getByRole("button", { name: /Start from scratch/ }).click();
  await page.waitForURL(/\/app\/forms\/f[a-z0-9]+/);
  const formId = new URL(page.url()).pathname.split("/").pop() ?? "";

  await page.getByLabel("Form title").fill(title);
  const insert = page.getByLabel("Type / to insert blocks");
  await insert.click();
  await insert.pressSequentially("/multiple");
  await insert.press("Enter");
  await page.getByLabel("Question 1 title").fill("What is your budget?");
  // The examples are placeholders, not answers.
  await expect(page.getByLabel("Choice 1", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Choice 1", { exact: true })).toHaveAttribute("placeholder", "Choice 1");
  await expect(page.getByLabel("Choice 2", { exact: true })).toHaveValue("");
  await expect(page.getByText("Draft saved, sealed")).toBeVisible({ timeout: 30_000 });

  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(
    page.getByRole("alert").getByText("Question 1 has an empty choice. Type it, or remove it."),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("publish-refused.png") });
  const mine = async () =>
    (
      (await (
        await fetch(`${API}/owner/forms`, { headers: { authorization: `Bearer ${await apiToken(owner)}` } })
      ).json()) as { forms: { id: string; published: unknown; draftEnvelope: string | null }[] }
    ).forms.find((f) => f.id === formId);
  const row = await mine();
  expect(row?.published).toBeNull();
  expect(row?.draftEnvelope).toBeTruthy();

  // Back to the list (a fresh load, so the title can only come from the sealed draft): listed by its own title.
  await gotoUnlocked(page, "/app/forms");
  const item = page.getByRole("link", { name: new RegExp(title) });
  await expect(item).toBeVisible({ timeout: 30_000 });
  await expect(item.getByText("Draft", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("list.png"), fullPage: true });
});
