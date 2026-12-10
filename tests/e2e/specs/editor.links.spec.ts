/**
 * Link blocks with addresses beyond plain https: an internationalised host is titled in its own script, and an email
 * link (mailto:) can be added, switched on, published and opened from the public page.
 */
import { test, expect } from "./fixtures";
import { API, ensureOwner, restoreInBrowser } from "./owner";
import { evidence } from "./evidence";

test.use({ actionTimeout: 60_000 });
const NAME = "mzk-e2e-editor";

test("pasted links: a Japanese domain gets a Japanese title, an email address becomes an email link", async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", NAME);
  await restoreInBrowser(page, owner.phrase);
  await expect(page.getByRole("heading", { name: "My page" })).toBeVisible();
  const blocks = page.locator("ol li[data-block]");

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  const sheet = page.getByRole("dialog", { name: "Add" });
  await sheet.getByLabel("Paste a link or search").fill("https://日本語.example/パス?q=<b>x</b>");
  await evidence(page, info, "ed03-paste");
  await sheet.getByRole("button", { name: /Add a link to 日本語\.example/ }).click();
  await evidence(page, info, "ed03-added");
  await expect(blocks.first().getByLabel("Title", { exact: true })).toHaveValue("日本語");
  if (info.project.name === "desktop")
    await expect(page.locator("aside").getByText("日本語", { exact: true })).toBeVisible();
  await expect(page.getByText(/Xn--/)).toHaveCount(0);

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await sheet.getByLabel("Paste a link or search").fill("qa@example.org");
  await evidence(page, info, "ed07-paste-email");
  await sheet.getByRole("button", { name: /Add an email link to qa@example\.org/ }).click();
  await expect(blocks.first().getByLabel("Title", { exact: true })).toHaveValue("Email me");
  await expect(blocks.first().getByRole("switch")).toHaveAttribute("aria-checked", "true");
});

test("email link: typed as mailto:, switched on, published, and the public page opens the mail app", async ({
  page,
  context,
}, info) => {
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", NAME);
  await restoreInBrowser(page, owner.phrase);
  await expect(page.getByRole("heading", { name: "My page" })).toBeVisible();
  const blocks = page.locator("ol li[data-block]");

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("dialog", { name: "Add" }).getByRole("button", { name: "Link", exact: true }).first().click();
  const card = blocks.first();
  await card.getByLabel("Title", { exact: true }).fill("Write to me");
  const field = card.getByLabel("Link", { exact: true });
  await field.fill("mailto:");
  await expect(
    card.getByText("Add the email address after mailto:, like mailto:you@example.com").first(),
  ).toBeVisible();
  await expect(card.getByRole("switch")).toBeDisabled();
  await field.fill("qa@example.org");
  await expect(card.getByText("For an email address, start it with mailto:").first()).toBeVisible();
  await field.fill("mailto:qa@example.org?subject=Hello");
  await evidence(page, info, "ed07-typed");
  await expect(card.getByRole("switch")).toBeEnabled();
  // Finishing its setup switches the block on by itself (QA round 2): it no longer stays silently off.
  await expect(card.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  await evidence(page, info, "ed07-editor");

  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText(/Published to/)).toBeVisible();
  const res = (await (await fetch(`${API}/pages/${NAME}`)).json()) as {
    record: { body: { blocks: { title: string; url?: string; on: boolean }[] } };
  };
  const pub = res.record.body.blocks.find((b) => b.title === "Write to me");
  expect(pub).toMatchObject({ url: "mailto:qa@example.org?subject=Hello", on: true });

  const visitor = await context.browser()?.newContext({ viewport: page.viewportSize() });
  if (!visitor) throw new Error("no browser");
  const v = await visitor.newPage();
  const errors: string[] = [];
  v.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  v.on("pageerror", (e) => errors.push(e.message));
  await v.goto(`/@${NAME}`);
  const a = v.getByRole("link", { name: /Write to me/ });
  await expect(a).toHaveAttribute("href", "mailto:qa@example.org?subject=Hello");
  // An email link hands over to the mail app in place: no blank tab.
  await expect(a).not.toHaveAttribute("target", "_blank");
  await a.scrollIntoViewIfNeeded();
  await evidence(v, info, "ed07-public");
  expect(errors, "visitor console errors").toEqual([]);
  await visitor.close();
});
