/**
 * A server that lies about who is paid. The buyer's browser places an order with our server and gets back the order to
 * pay; a taken-over server could name its own address as the payee, ask in another token, or ask for more now. The
 * checkout must refuse each before anything is signed. Source of truth: the buyer's balance on QoreChain, unchanged.
 *
 * Uses the product the shop spec publishes on @mzk-shop-e2e (run specs/shop.spec.ts once on a fresh database).
 * Our server holds each unpaid order for an hour, at most three per seller per IP, so the three lies share one real
 * order (run in one worker, in order) and leave room for the shop spec run from the same machine.
 */
import { test, expect } from "./fixtures";
import type { Page, Route } from "@playwright/test";
import { personaPhrase } from "@mizuhiki/testnet";
import { API, ensureOwner, restoreInBrowser } from "./owner";
import { DENOMS, balanceOf } from "@mizuhiki/chain";

test.use({ actionTimeout: 90_000, navigationTimeout: 90_000 });
test.describe.configure({ mode: "serial" });

const NAME = "mzk-shop-e2e";
const THIEF = "qor14rdlmfr7r9wuk38r4nnutj0cj8e7wt07sqtar4";

type Lie = { name: string; change: (o: Record<string, unknown>) => void; says: RegExp };
const LIES: Lie[] = [
  { name: "another payee", change: (o) => (o.payTo = THIEF), says: /someone other than this shop to be paid/ },
  {
    name: "another seller",
    change: (o) => ((o.seller = THIEF), (o.payTo = THIEF)),
    says: /someone other than this shop/,
  },
  { name: "more due now", change: (o) => (o.dueNow = "999999999"), says: /different amount now than this page showed/ },
];

/** The newest open-edition "Field recordings" product the shop spec published for this seller (none is an error). */
async function productSlug(): Promise<string> {
  const r = (await (await fetch(`${API}/shop/${NAME}`)).json()) as {
    products: {
      record: { body: { slug: string; title: string; kind: string; limits: { maxSales: number | null } } };
    }[];
  };
  const p = r.products
    .map((x) => x.record.body)
    .find((b) => b.kind === "file" && b.title.startsWith("Field recordings") && b.limits.maxSales === null);
  if (!p) throw new Error(`@${NAME} has no published "Field recordings" product: run specs/shop.spec.ts once first`);
  return p.slug;
}

async function toCheckout(page: Page): Promise<void> {
  // Straight to the product: the profile's buttons change with every run of the shop spec.
  await page.goto(`/@${NAME}/p/${await productSlug()}`);
  await page
    .getByRole("button", { name: /I want this/ })
    .first()
    .click();
  await page.waitForURL(new RegExp(`/@${NAME}/checkout`));
  await page.getByRole("radio", { name: /My Mizuhiki account/ }).click();
  const unlock = page.getByLabel("Device passphrase");
  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill("lantern river maple tea");
    await page.getByRole("button", { name: "Unlock" }).click();
  }
  await page.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
}

let buyer: Awaited<ReturnType<typeof ensureOwner>>;
let honest: Record<string, unknown> | null = null;
test.beforeAll(async () => {
  test.setTimeout(360_000);
  // A full Mizuhiki account (keys on chain, a published card): the checkout seals the purchase to it.
  buyer = await ensureOwner("shop-e2e-liar-buyer", "mzk-shop-e2e-liar");
});

for (const lie of LIES) {
  test(`shop checkout refuses an order where our server names ${lie.name}, and nothing is paid`, async ({ page }) => {
    test.skip(
      test.info().project.name !== "desktop",
      "one browser is enough for a refusal that never reaches the chain",
    );
    await restoreInBrowser(page, personaPhrase("shop-e2e-liar-buyer"));
    const qor = () => balanceOf(buyer.address, DENOMS.QOR.denom);
    const before = await qor();

    await page.route(/\/orders$/, async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      // One real order per run: our server holds each unpaid order for an hour, three per seller per IP, and every
      // test on this machine shares one IP. The first lie places it; the others replay its answer with their own lie.
      if (!honest) {
        const res = await route.fetch();
        honest = (await res.json()) as Record<string, unknown>;
      }
      const body = structuredClone(honest);
      lie.change(body);
      await route.fulfill({ status: 200, contentType: "application/json", json: body });
    });

    await toCheckout(page);
    await page.getByRole("button", { name: /^Pay / }).click();
    await expect(page.getByText(lie.says)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(/Nothing was charged/).first()).toBeVisible();
    expect(page.url()).not.toMatch(/\/library\//);

    // Nothing left the buyer's account.
    await page.waitForTimeout(8_000);
    expect(await qor()).toBe(before);
  });
}
