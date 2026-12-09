/**
 * Pay with QOR (Win plan W2.2) on testnet: a payer who holds only test QOR settles a fUSD amount by swapping and paying
 * in one transaction, from the real screens, each payer in their own browser context (desktop and phone).
 * Source of truth: the committed transaction (its two messages, the memo, the payee's exact fUSD), the pool's own
 * `amm_swap` event for what the swap cost, the payer's balances, and the payments the indexer copied for the payee.
 */
import { test, expect } from "./fixtures";
import {
  CONTRACTS,
  DENOMS,
  NETWORK,
  balanceOf,
  fromBaseUnits,
  getTx,
  maxInFor,
  msgSend,
  sendTx,
  swapFillOf,
  type TxResponse,
} from "@mizuhiki/chain";
import { parseMemo } from "@mizuhiki/core";
import { ensurePersona } from "@mizuhiki/testnet";
import { API, ensureOwner, publishCard, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
const DUE = 20_000n; // 0.02 fUSD: about 8 test QOR at the pool's price, so a run stays cheap
const REST = NETWORK.rest;

async function quoteIn(units: bigint): Promise<bigint> {
  const q = new URLSearchParams({ pool_id: "2", denom_out: DENOMS.fUSD.denom, amount_out: units.toString() });
  const j = (await (await fetch(`${REST}/qorechain/amm/v1/quote/exact_out?${q.toString()}`)).json()) as {
    amount_in: string;
  };
  return BigInt(j.amount_in);
}
/** The committed transaction's memo and messages, as the chain's REST returns them. */
function bodyOf(tx: TxResponse | undefined): { memo: string; messages: Record<string, unknown>[] } {
  return (tx as unknown as { tx: { body: { memo: string; messages: Record<string, unknown>[] } } }).tx.body;
}
const txOf = (text: string): string => (text.match(/([0-9A-F]{8} ?){8}/i)?.[0] ?? "").replace(/ /g, "");

/** A payer holding only QOR: any fUSD it was left holding goes to the payee first. */
async function qorOnlyPayer(label: string, payeeAddress: string) {
  const payer = await ensurePersona(label, { minQor: 60n });
  const left = await balanceOf(payer.address, DENOMS.fUSD.denom);
  if (left > 0n) await sendTx(payer, [msgSend(payer.address, payeeAddress, DENOMS.fUSD.denom, left)], "mzk:test-clear");
  await publishCard(payer);
  return payer;
}

test("pay with QOR from a pay link: the review shows rate, limit and fee; one transaction swaps and pays", async ({
  browser,
}, info) => {
  test.setTimeout(420_000);
  const owner = await ensureOwner("e2e-editor", OWNER);
  const payer = await qorOnlyPayer(`pay-swap-${info.project.name}`, owner.address);
  const before = {
    payerQor: await balanceOf(payer.address, DENOMS.QOR.denom),
    payerFusd: await balanceOf(payer.address, DENOMS.fUSD.denom),
    payeeFusd: await balanceOf(owner.address, DENOMS.fUSD.denom),
  };
  expect(before.payerFusd).toBe(0n);

  const ctx = await browser.newContext();
  const v = await ctx.newPage();
  await restoreInBrowser(v, payer.phrase);
  await v.goto(`/@${OWNER}/pay/0.02`);
  const sheet = v.getByRole("dialog", { name: "Pay Kinari" });
  await expect(sheet.getByLabel("Amount")).toHaveValue("0.02");
  await sheet.getByRole("button", { name: /Continue · 0\.02 fUSD/ }).click();

  // The method list: the swap sits beside the wallet, with the words that say what it does.
  const swapCard = sheet.getByRole("radio", { name: /Pay with QOR/ });
  await expect(swapCard).toBeVisible();
  await v.screenshot({ path: info.outputPath("methods.png") });
  await swapCard.click();
  await expect(sheet.getByLabel("Device passphrase")).toBeFocused();
  await expect(sheet.getByText("this continues once it unlocks", { exact: false })).toBeVisible();
  await sheet.getByLabel("Device passphrase").fill("lantern river maple tea");
  await sheet.getByRole("button", { name: "Unlock my wallet" }).click();

  // The review, before anything is signed.
  const review = v.getByRole("dialog", { name: "Review" });
  await expect(review.getByText("You buy")).toBeVisible({ timeout: 60_000 });
  await expect(review.getByText("0.02 fUSD").first()).toBeVisible();
  const text = await review.innerText();
  const rate = /1 fUSD = (\d+\.\d{4}) QOR/.exec(text)?.[1] ?? "";
  const about = /about (\d+(?:\.\d+)?) QOR/.exec(text)?.[1] ?? "";
  const atMost = /At most\s+(\d+(?:\.\d+)?) QOR/.exec(text)?.[1] ?? "";
  expect(rate, "a rate in QOR per fUSD").not.toBe("");
  expect(about, "what it should cost").not.toBe("");
  expect(atMost, "the most it can cost").not.toBe("");
  const aboutUnits = BigInt(Math.round(Number(about) * 1e6));
  // the limit is the quote plus 1%, and the rate is the quote per dollar
  expect(BigInt(Math.round(Number(atMost) * 1e6))).toBe(maxInFor(aboutUnits));
  expect(Math.abs(Number(rate) - Number(about) / 0.02)).toBeLessThan(0.0002);
  // and the quote is the chain's own (the pool may have moved a little since: within 5%)
  const chainNow = await quoteIn(DUE);
  expect(Math.abs(Number(chainNow) - Number(aboutUnits)) / Number(chainNow)).toBeLessThan(0.05);
  await expect(
    review.getByText("The whole payment stops, with nothing sent, if the price goes past this."),
  ).toBeVisible();
  await expect(review.getByText(/^0\.\d+ QOR$/).first()).toBeVisible(); // the network fee
  await expect(review.getByText(owner.address)).toBeVisible();
  await v.screenshot({ path: info.outputPath("review.png") });

  await review.getByRole("button", { name: "Swap and pay 0.02 fUSD" }).click();
  const done = v.getByRole("dialog", { name: "Paid Kinari" });
  await expect(done.getByText("Paid Kinari 0.02 fUSD.")).toBeVisible({ timeout: 180_000 });
  await expect(done.getByText(/^[\d.]+ QOR → 0\.02 fUSD$/)).toBeVisible();
  await v.screenshot({ path: info.outputPath("paid.png") });
  const txHash = txOf(await done.innerText());
  expect(txHash).toMatch(/^[0-9A-F]{64}$/i);

  // Source of truth: the transaction on QoreChain.
  const tx = await getTx(txHash);
  expect(tx?.code).toBe(0);
  const { memo, messages } = bodyOf(tx);
  expect(messages.map((m) => m["@type"])).toEqual([
    "/qorechain.amm.v1.MsgSwapExactOut",
    "/cosmos.bank.v1beta1.MsgSend",
  ]);
  expect(messages[1]).toMatchObject({
    from_address: payer.address,
    to_address: owner.address,
    amount: [{ denom: DENOMS.fUSD.denom, amount: DUE.toString() }],
  });
  expect(messages[0]).toMatchObject({ sender: payer.address, pool_id: "2", denom_in: "uqor" });
  expect(parseMemo(memo)?.kind).toBe("pay");
  const fill = tx ? swapFillOf(tx, payer.address) : null;
  expect(fill?.amountOut).toBe(DUE);
  expect(fill?.amountIn ?? 0n).toBeLessThanOrEqual(BigInt((messages[0] as { max_in: string }).max_in));
  // the receipt says what the pool did, to the unit
  await expect(done.getByText(`${fromBaseUnits(fill?.amountIn ?? 0n, 6)} QOR → 0.02 fUSD`)).toBeVisible();

  // Balances: the payee holds exactly what was due more; the payer paid QOR only, and holds no fUSD.
  expect(await balanceOf(owner.address, DENOMS.fUSD.denom)).toBe(before.payeeFusd + DUE);
  expect(await balanceOf(payer.address, DENOMS.fUSD.denom)).toBe(0n);
  const spent = before.payerQor - (await balanceOf(payer.address, DENOMS.QOR.denom));
  expect(spent).toBe((fill?.amountIn ?? 0n) + (BigInt(tx?.gas_wanted ?? "0") + 9n) / 10n);

  // The indexer copies the payment to the payee exactly as it does a plain send.
  const ref = parseMemo(memo)?.ref ?? "";
  await expect
    .poll(
      async () => {
        const r = (await (await fetch(`${API}/pay/${owner.address}/${ref}`)).json()) as {
          payments: { txHash: string; denom: string; amount: string; from: string }[];
        };
        return r.payments.map((p) => `${p.txHash}|${p.denom}|${p.amount}|${p.from}`);
      },
      { timeout: 150_000, intervals: [3000] },
    )
    .toEqual([`${txHash.toUpperCase()}|${DENOMS.fUSD.denom}|${DUE.toString()}|${payer.address}`]);
  await ctx.close();
});

test("pay with QOR on an invoice: the invoice is marked paid from the chain exactly as for any other payment", async ({
  browser,
}, info) => {
  test.setTimeout(480_000);
  const owner = await ensureOwner("e2e-editor", OWNER);
  const payer = await qorOnlyPayer(`pay-swap-${info.project.name}`, owner.address);
  const payeeBefore = await balanceOf(owner.address, DENOMS.fUSD.denom);

  // ---- the owner writes a 0.02 fUSD invoice for "anyone with the link" and sends it
  const octx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const o = await octx.newPage();
  await restoreInBrowser(o, owner.phrase);
  await o.getByRole("link", { name: "Invoices" }).first().click();
  await o.waitForURL("**/app/invoices");
  await o.getByRole("link", { name: "New invoice" }).first().click();
  await expect(o.getByRole("heading", { name: /^Invoice #\d{4}$/ })).toBeVisible();
  await o.getByRole("button", { name: "Anyone with the link" }).click();
  await o.getByLabel("Item 1 name").fill("Sticker sheet");
  await o.getByLabel("Price (fUSD)").first().fill("0.02");
  await expect(o.getByText("Draft saved, sealed")).toBeVisible({ timeout: 30_000 });
  await o.getByRole("button", { name: "Send", exact: true }).click();
  const share = o.getByRole("dialog", { name: /Invoice #\d{4} is ready/ });
  await expect(share.getByText("Anyone with this link can read this invoice.", { exact: false })).toBeVisible({
    timeout: 60_000,
  });
  const link = (await share.innerText()).match(/https?:\/\/[^\s]+\/i\/[a-z0-9]+#k=[A-Za-z0-9_-]+&n=\d+/)?.[0] ?? "";
  expect(link).not.toBe("");
  const id = new URL(link).pathname.split("/").pop() ?? "";
  // the link names the configured site origin; this run's web server is on its own port
  const here = new URL(link);
  const path = `${here.pathname}${here.hash}`;

  // ---- the payer opens the link and pays with QOR
  const vctx = await browser.newContext();
  const v = await vctx.newPage();
  await restoreInBrowser(v, payer.phrase);
  await v.goto(path);
  await v.getByRole("button", { name: /^Pay #\d{4}$/ }).click();
  const sheet = v.getByRole("dialog", { name: /Pay invoice #\d{4}/ });
  await sheet.getByRole("radio", { name: /Pay with QOR/ }).click();
  await sheet.getByLabel("Device passphrase").fill("lantern river maple tea");
  await sheet.getByRole("button", { name: "Unlock my wallet" }).click();
  const review = v.getByRole("dialog", { name: "Review" });
  await expect(review.getByText("You buy")).toBeVisible({ timeout: 60_000 });
  await expect(review.getByText("At most")).toBeVisible();
  await v.screenshot({ path: info.outputPath("invoice-review.png") });
  await review.getByRole("button", { name: "Swap and pay 0.02 fUSD" }).click();
  const paid = v.getByRole("dialog", { name: "Paid Kinari" });
  await expect(paid.getByText("Paid Kinari 0.02 fUSD.")).toBeVisible({ timeout: 180_000 });
  const txHash = txOf(await paid.innerText());
  const tx = await getTx(txHash);
  expect(tx?.code).toBe(0);
  const { memo, messages } = bodyOf(tx);
  expect(parseMemo(memo)).toEqual({ kind: "inv", ref: id });
  expect(messages.map((m) => m["@type"])).toEqual([
    "/qorechain.amm.v1.MsgSwapExactOut",
    "/cosmos.bank.v1beta1.MsgSend",
  ]);
  expect(await balanceOf(owner.address, DENOMS.fUSD.denom)).toBe(payeeBefore + DUE);
  await paid.getByRole("button", { name: "Done" }).click();
  await expect(v.getByText("Paid on QoreChain")).toBeVisible();

  // ---- the server read the same transaction from the chain: a fresh load of the link says Paid, and the owner's list too
  await expect
    .poll(
      async () => {
        const r = (await (await fetch(`${API}/invoices/${id}`)).json()) as { payments: { txHash: string }[] };
        return r.payments.map((p) => p.txHash.toUpperCase());
      },
      { timeout: 150_000, intervals: [3000] },
    )
    .toEqual([txHash.toUpperCase()]);
  await v.goto(path);
  await expect(v.getByText("Paid on QoreChain")).toBeVisible({ timeout: 30_000 });
  await expect(v.getByRole("button", { name: /^Pay #\d{4}$/ })).toHaveCount(0);
  await v.screenshot({ path: info.outputPath("invoice-paid.png") });
  await o.reload();
  await o.getByLabel("Device passphrase").fill("lantern river maple tea");
  await o.getByRole("button", { name: "Unlock" }).click();
  await expect(
    o
      .getByRole("row", { name: /Sticker sheet|Anyone/ })
      .first()
      .getByText("Paid", { exact: true }),
  ).toBeVisible({
    timeout: 150_000,
  });
  await octx.close();
  await vctx.close();
});

test("pay with QOR at a shop checkout: the order is marked paid from the swap-and-pay transaction", async ({
  browser,
}, info) => {
  test.setTimeout(600_000);
  const SELLER = "mzk-shop-e2e";
  const seller = await ensureOwner("shop-e2e-seller", SELLER);
  const payer = await qorOnlyPayer(`pay-swap-${info.project.name}`, seller.address);
  const payeeBefore = await balanceOf(seller.address, DENOMS.fUSD.denom);
  const title = `Pay with QOR ${Date.now().toString(36)}`;

  // ---- the seller publishes a 0.02 fUSD product (a file, sealed) and puts it on the page
  const sctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const S = await sctx.newPage();
  await restoreInBrowser(S, seller.phrase);
  await S.getByRole("link", { name: "Shop" }).filter({ visible: true }).first().click();
  await S.getByRole("link", { name: "New product" }).first().click();
  await S.getByLabel("Name").fill(title);
  await S.getByRole("radio", { name: /Digital file/ }).click();
  await S.getByRole("group", { name: "Token" }).getByRole("button", { name: "fUSD" }).click();
  await S.getByLabel("Price").fill("0.02");
  await S.getByRole("button", { name: "Next: Customise" }).click();
  await S.waitForURL(/\/app\/shop\/pr[0-9a-f]+/, { timeout: 60_000 });
  await S.getByRole("tab", { name: "Content" }).click();
  await S.getByLabel("Text").first().fill("Thank you for buying.");
  await S.locator("input[type=file]")
    .last()
    .setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("a sealed note") });
  await expect(S.getByText("note.txt").first()).toBeVisible({ timeout: 60_000 });
  await S.getByRole("button", { name: /^Publish/ })
    .first()
    .click();
  await expect(S.getByText("Your product is live.")).toBeVisible({ timeout: 120_000 });
  await S.getByRole("tab", { name: "Share" }).click();
  await S.getByRole("button", { name: "Add button" }).click();
  await expect(S.getByText(/Added|on your page/i).first()).toBeVisible({ timeout: 120_000 });

  // ---- the buyer holds only QOR: the checkout offers the swap, quotes it, and pays
  const bctx = await browser.newContext();
  const B = await bctx.newPage();
  await restoreInBrowser(B, payer.phrase);
  await B.goto(`/@${SELLER}`);
  await B.getByRole("link", { name: new RegExp(title) })
    .first()
    .click();
  await B.waitForURL(new RegExp(`/@${SELLER}/p/`));
  await B.getByRole("button", { name: /I want this/ })
    .first()
    .click();
  await B.waitForURL(new RegExp(`/@${SELLER}/checkout`));
  await B.getByRole("radio", { name: /My Mizuhiki account/ }).click();
  const unlock = B.getByLabel("Device passphrase");
  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill("lantern river maple tea");
    await B.getByRole("button", { name: "Unlock" }).click();
  }
  // fUSD due, and no fUSD held: the plain wallet payment says so and offers the swap
  await B.getByRole("radio", { name: /Pay with my Mizuhiki wallet/ }).click();
  await expect(B.getByText(/Your Mizuhiki wallet has 0 fUSD/)).toBeVisible({ timeout: 60_000 });
  await B.getByRole("button", { name: "Pay with QOR instead" }).click();
  await expect(B.getByText("You buy")).toBeVisible({ timeout: 60_000 });
  await expect(B.getByText("At most")).toBeVisible();
  await expect(B.getByRole("button", { name: "Swap and pay 0.02 fUSD" })).toBeEnabled();
  await B.screenshot({ path: info.outputPath("checkout.png"), fullPage: true });
  await B.getByRole("button", { name: "Swap and pay 0.02 fUSD" }).click();
  await B.waitForURL(/\/library\/[A-Za-z0-9_-]{22}/, { timeout: 180_000 });
  const ref = /library\/([A-Za-z0-9_-]{22})/.exec(B.url())?.[1] ?? "";

  // Source of truth: the order record, and its payment on QoreChain.
  await expect
    .poll(async () => ((await (await fetch(`${API}/orders/${ref}`)).json()) as { status: string }).status, {
      timeout: 150_000,
      intervals: [2000],
    })
    .toMatch(/^(paid|delivered)$/);
  const order = (await (await fetch(`${API}/orders/${ref}`)).json()) as { depositTx: string; dueNow: string };
  expect(order.dueNow).toBe(DUE.toString());
  const tx = await getTx(order.depositTx);
  expect(tx?.code).toBe(0);
  const { memo, messages } = bodyOf(tx);
  expect(memo).toBe(`mzk:ord:${ref}`);
  // A product held by the escrow (the default for new products, W7.4) is paid by converting the fUSD and depositing
  // it with the contract in the same transaction; a direct one by a send.
  const kinds = messages.map((m) => m["@type"]);
  const escrowed = kinds.includes("/qorechain.crossvm.v1.MsgCrossVMCall");
  expect(kinds).toEqual([
    "/qorechain.amm.v1.MsgSwapExactOut",
    ...(escrowed ? ["/cosmos.evm.erc20.v1.MsgConvertCoin", "/qorechain.crossvm.v1.MsgCrossVMCall"] : []),
    ...(escrowed ? [] : ["/cosmos.bank.v1beta1.MsgSend"]),
  ]);
  if (escrowed) {
    // Held by the escrow: the fUSD goes to the contract, not yet to the seller.
    expect(messages[1]).toMatchObject({
      sender: payer.address,
      receiver: CONTRACTS.shopEscrow.toLowerCase(),
      coin: { amount: DUE.toString() },
    });
    expect(await balanceOf(seller.address, DENOMS.fUSD.denom)).toBe(payeeBefore);
  } else {
    expect(messages[1]).toMatchObject({ from_address: payer.address, to_address: seller.address });
    expect(await balanceOf(seller.address, DENOMS.fUSD.denom)).toBe(payeeBefore + DUE);
  }
  await sctx.close();
  await bctx.close();
});
