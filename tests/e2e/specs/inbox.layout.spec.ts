/**
 * The inbox list's layout with rows of different types and an unread count:
 * - every row's sender name starts at the same x, whatever its type chip says ("Invoice", "Message", "Payment");
 * - with a mouse, the filter chips all show in full (they wrap); none is cut at the column's edge.
 * The rows are real anonymous drops sealed to the owner through the API, as a visitor's browser sends them.
 */
import { Purpose, publicRecipient, sealItem, solvePow, toBase64Url, utf8 } from "@mizuhiki/core";
import { test, expect } from "./fixtures";
import { API, ensureOwner, gotoUnlocked, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
test.use({ actionTimeout: 60_000 });

test("inbox rows line up and the filter chips are never cut", async ({ page }, info) => {
  test.setTimeout(240_000);
  const owner = await ensureOwner("e2e-editor", OWNER);
  const bits = ((await (await fetch(`${API}/drop/config`)).json()) as { powBits: number }).powBits;
  // Two unread drops whose chips are narrower and wider than "Message", so the list has three chip widths.
  for (const [kind, purpose] of [
    ["invoice", Purpose.message],
    ["paynote", Purpose.payNote],
  ] as const) {
    const sealed = sealItem({
      purpose,
      readers: [publicRecipient(owner.seal)],
      plaintext: utf8(JSON.stringify({ v: 1, kind: "message", text: `Layout check ${kind}`, contact: "", files: [] })),
      anonymous: true,
    });
    const r = await fetch(`${API}/drop/${owner.address}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        envelope: toBase64Url(sealed.envelope),
        kind,
        chunks: [],
        pow: solvePow(owner.address, sealed.hash, bits),
      }),
    });
    expect(r.status, await r.text()).toBe(200);
  }

  await restoreInBrowser(page, owner.phrase);
  await gotoUnlocked(page, "/app/inbox");
  const list = page.getByRole("region", { name: "Inbox list" });
  const rows = list.getByRole("listitem");
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  await expect(list.getByRole("button", { name: /^Unread \d+$/ })).toBeVisible();
  const chips = await list.locator("li button > span:nth-child(2)").allInnerTexts();
  expect(new Set(chips.map((c) => c.trim())).size, chips.join(", ")).toBeGreaterThanOrEqual(3);

  // Every sender name starts at the same x.
  const xs = await list
    .locator("li button b")
    .evaluateAll((els) => els.slice(0, 12).map((e) => Math.round(e.getBoundingClientRect().left)));
  expect(xs.length).toBeGreaterThanOrEqual(3);
  expect.soft(new Set(xs).size, `name x positions: ${xs.join(", ")}`).toBe(1);

  // With a mouse, no filter chip runs past the edge of its row.
  if (info.project.name === "desktop") {
    const group = list.getByRole("group", { name: "Filter" });
    const cut = await group.evaluate((g) => {
      const edge = g.getBoundingClientRect().right;
      return [...g.querySelectorAll("button")]
        .filter((b) => b.getBoundingClientRect().right > edge + 0.5)
        .map((b) => b.textContent);
    });
    expect(cut, "filter chips cut at the column edge").toEqual([]);
  }
  await page.screenshot({ path: info.outputPath("inbox.png") });
});
