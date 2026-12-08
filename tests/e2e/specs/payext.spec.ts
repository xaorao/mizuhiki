/* eslint-disable @typescript-eslint/require-await -- test doubles of an async wallet API answer without awaiting */
/**
 * Keplr and Leap pay through QoreChain's official wallet adapter (Win plan W2.2), on testnet.
 *
 * The extension is a stand-in injected as `window.keplr` that signs for real with a plain secp256k1 key (the real
 * extensions cannot be driven in a test browser here): it answers `enable`, `experimentalSuggestChain`, `getKey` and
 * `signDirect` the way Keplr does, with a base64 signature. The page, the adapter, the hybrid transaction and
 * QoreChain are the real ones. A visitor with no Mizuhiki account:
 *   - connects, makes a recovery code, registers the post-quantum key (first run), or types the code back (later runs);
 *   - refuses a wrong code; declines in the wallet and pays nothing; then pays 0.02 fUSD holding only QOR, from a pay
 *     link and again from a shop checkout.
 * Source of truth: the committed transactions (messages, memo, hybrid layer), the payee's fUSD and the payer's QOR.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "@playwright/test";
import { fetchCommittedExtensionTypeUrls } from "@qorechain/qoresign/network";
import { test, expect } from "./fixtures";
import {
  CONTRACTS,
  DENOMS,
  balanceOf,
  readDeposit,
  readEscrowEntry,
  chainRest,
  extPqState,
  fromBaseUnits,
  getTx,
  newRecoveryCode,
  swapFillOf,
  timedFetch,
  type TxResponse,
} from "@mizuhiki/chain";
import { parseMemo } from "@mizuhiki/core";
import { ensurePersona, keplrAccount, topUp, type KeplrAccount } from "@mizuhiki/testnet";
import { API, ensureOwner, publishCard, restoreInBrowser } from "./owner";

const OWNER = "mzk-e2e-editor";
const DUE = 20_000n;
const CODES = resolve(dirname(fileURLToPath(import.meta.url)), "../../../var/ext-codes.json");

const recall = (label: string): string | undefined =>
  existsSync(CODES) ? (JSON.parse(readFileSync(CODES, "utf8")) as Record<string, string>)[label] : undefined;
function remember(label: string, code: string) {
  const all = existsSync(CODES) ? (JSON.parse(readFileSync(CODES, "utf8")) as Record<string, string>) : {};
  all[label] = code;
  mkdirSync(dirname(CODES), { recursive: true });
  writeFileSync(CODES, JSON.stringify(all, null, 2), { mode: 0o600 });
}
const bodyOf = (tx: TxResponse | undefined) =>
  (tx as unknown as { tx: { body: { memo: string; messages: Record<string, unknown>[] } } }).tx.body;
const txOf = (text: string): string => (text.match(/([0-9A-F]{8} ?){8}/i)?.[0] ?? "").replace(/ /g, "");
const unhex = (h: string) => Uint8Array.from(h.match(/../g)?.map((x) => parseInt(x, 16)) ?? []);

/** `window.keplr` in this context: signing happens in Node (with the account's key), the page only asks. */
async function installKeplr(ctx: BrowserContext, k: KeplrAccount) {
  await ctx.exposeFunction("__keplrSign", (body: string, auth: string, chainId: string, accountNumber: string) =>
    k.signDoc({ bodyBytes: unhex(body), authInfoBytes: unhex(auth), chainId, accountNumber: BigInt(accountNumber) }),
  );
  await ctx.addInitScript(
    ({ address, pubKeyHex }) => {
      const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
      const pub = Uint8Array.from((pubKeyHex.match(/../g) ?? []).map((x) => parseInt(x, 16)));
      const w = window as unknown as Record<string, unknown>;
      w.__keplrDecline = false;
      w.keplr = {
        enable: async () => undefined,
        experimentalSuggestChain: async () => undefined,
        getKey: async () => ({ name: "Test account", algo: "secp256k1", pubKey: pub, bech32Address: address }),
        signDirect: async (
          chainId: string,
          _signer: string,
          doc: { bodyBytes: Uint8Array; authInfoBytes: Uint8Array; accountNumber: bigint },
        ) => {
          if (w.__keplrDecline) throw new Error("Request rejected");
          const sign = w.__keplrSign as (b: string, a: string, c: string, n: string) => Promise<string>;
          const signature = await sign(hex(doc.bodyBytes), hex(doc.authInfoBytes), chainId, String(doc.accountNumber));
          return {
            signed: { bodyBytes: doc.bodyBytes, authInfoBytes: doc.authInfoBytes, chainId },
            signature: { pub_key: { type: "tendermint/PubKeySecp256k1", value: "" }, signature },
          };
        },
      };
    },
    { address: k.session.address, pubKeyHex: Buffer.from(k.session.pubkey).toString("hex") },
  );
}
const decline = (page: Page, on: boolean) =>
  page.evaluate((v) => ((window as never as { __keplrDecline: boolean }).__keplrDecline = v), on);

test.describe.configure({ mode: "serial" });

test("Keplr: connect, set up the post-quantum key from a recovery code, refuse a wrong code, decline, then pay from a pay link", async ({
  browser,
}, info) => {
  test.setTimeout(480_000);
  const owner = await ensureOwner("e2e-editor", OWNER);
  // "-2": the first accounts' recovery codes were kept on another machine (var/ext-codes.json is not committed).
  const label = `pay-ext-e2e-2-${info.project.name}`;
  const k = keplrAccount(label);
  await topUp(k.session.address, DENOMS.QOR.denom, 30_000_000n, label);
  const stored = recall(label);
  const registered = (await extPqState(k.session.address)).state === "has";
  test.skip(registered && !stored, "this account was registered by a run that did not keep its code; use a new label");
  const before = {
    payerQor: await balanceOf(k.session.address, DENOMS.QOR.denom),
    payerFusd: await balanceOf(k.session.address, DENOMS.fUSD.denom),
    payee: await balanceOf(owner.address, DENOMS.fUSD.denom),
  };
  expect(before.payerFusd).toBe(0n);

  const ctx = await browser.newContext();
  await installKeplr(ctx, k);
  const v = await ctx.newPage();
  await v.goto(`/@${OWNER}/pay/0.02`);
  const sheet = v.getByRole("dialog", { name: "Pay Kinari" });
  await sheet.getByRole("button", { name: /Continue · 0\.02 fUSD/ }).click();
  const card = sheet.getByRole("radio", { name: /Pay with Keplr/ });
  await expect(card).toBeVisible();
  await expect(sheet.getByRole("radio", { name: /Pay with Leap/ })).toHaveCount(0);
  await v.screenshot({ path: info.outputPath("methods.png") });
  await card.click();

  let code = stored;
  if (!registered) {
    // First time: a recovery code is made and shown once; the key is registered with a transaction the wallet signs.
    await expect(sheet.getByText("One-time setup for post-quantum protection")).toBeVisible({ timeout: 60_000 });
    await v.screenshot({ path: info.outputPath("setup.png") });
    await sheet.getByRole("button", { name: "Make my recovery code" }).click();
    code = /QRC1(?:-[0-9A-Z]{4}){14}/.exec(await sheet.getByTestId("recovery-code").innerText())?.[0] ?? "";
    expect(code).toMatch(/^QRC1-/);
    remember(label, code);
    const register = sheet.getByRole("button", { name: "Register in Keplr" });
    await expect(register).toBeDisabled(); // not until the code is saved
    await sheet.getByLabel("I have saved this code.").check();
    await v.screenshot({ path: info.outputPath("code.png") });
    await register.click();
    await expect(v.getByRole("dialog", { name: "Review" }).getByText("You buy")).toBeVisible({ timeout: 120_000 });
    // Source of truth: the chain now holds the key, and it is the one this code makes.
    expect((await extPqState(k.session.address)).state).toBe("has");
  } else {
    // A returning account: the code is asked for, a wrong one is refused, the right one goes on.
    await expect(sheet.getByText("Your recovery code")).toBeVisible({ timeout: 60_000 });
    await sheet.getByLabel("Recovery code").fill(await newRecoveryCode());
    await sheet.getByRole("button", { name: "Use this code" }).click();
    await expect(
      sheet.getByText("That code is not the one this account's post-quantum key was made from."),
    ).toBeVisible({
      timeout: 30_000,
    });
    await sheet.getByLabel("Recovery code").fill("not a code");
    await sheet.getByRole("button", { name: "Use this code" }).click();
    await expect(sheet.getByText(/not a recovery code/)).toBeVisible();
    await sheet.getByLabel("Recovery code").fill(code ?? "");
    await sheet.getByRole("button", { name: "Use this code" }).click();
    await expect(v.getByRole("dialog", { name: "Review" }).getByText("You buy")).toBeVisible({ timeout: 60_000 });
  }

  // The review: what is bought, the most it costs, the fixed network fee.
  const review = v.getByRole("dialog", { name: "Review" });
  await expect(review.getByText("0.02 fUSD").first()).toBeVisible();
  await expect(review.getByText("At most")).toBeVisible();
  await expect(review.getByText("0.04 QOR")).toBeVisible();
  await v.screenshot({ path: info.outputPath("review.png") });

  // Declining in the wallet moves nothing and says so; the review is still there to pay from.
  await decline(v, true);
  await review.getByRole("button", { name: "Swap and pay 0.02 fUSD" }).click();
  const failed = v.getByRole("dialog");
  await expect(failed.getByText("You declined in the wallet. No money moved.")).toBeVisible({ timeout: 60_000 });
  await v.screenshot({ path: info.outputPath("declined.png") });
  expect(await balanceOf(k.session.address, DENOMS.QOR.denom)).toBe(
    registered ? before.payerQor : before.payerQor - 50_000n, // a first run spent the registration fee, nothing else
  );
  await failed.getByRole("button", { name: "Back to review" }).click();
  await decline(v, false);
  // Back to the methods and on again: the connected account is kept, so the wallet is not asked to connect twice.
  await review.getByRole("button", { name: "Back" }).click();
  await expect(sheet.getByText("How do you want to pay?")).toBeVisible();
  await expect(sheet.getByText("Your recovery code")).toHaveCount(0);
  await expect(sheet.getByText("One-time setup for post-quantum protection")).toHaveCount(0);
  await card.click();
  await expect(review.getByText("You buy")).toBeVisible({ timeout: 60_000 });

  const afterSetup = await balanceOf(k.session.address, DENOMS.QOR.denom);
  await review.getByRole("button", { name: "Swap and pay 0.02 fUSD" }).click();
  const done = v.getByRole("dialog", { name: "Paid Kinari" });
  await expect(done.getByText("Paid Kinari 0.02 fUSD.")).toBeVisible({ timeout: 240_000 });
  await expect(done.getByText(/^[\d.]+ QOR → 0\.02 fUSD$/)).toBeVisible();
  await v.screenshot({ path: info.outputPath("paid.png") });
  const txHash = txOf(await done.innerText());

  // Source of truth: the transaction on QoreChain.
  const tx = await getTx(txHash);
  expect(tx?.code).toBe(0);
  const { memo, messages } = bodyOf(tx);
  expect(messages.map((m) => m["@type"])).toEqual([
    "/qorechain.amm.v1.MsgSwapExactOut",
    "/cosmos.bank.v1beta1.MsgSend",
  ]);
  expect(messages[0]).toMatchObject({ sender: k.session.address, pool_id: "2" });
  expect(messages[1]).toMatchObject({
    from_address: k.session.address,
    to_address: owner.address,
    amount: [{ denom: DENOMS.fUSD.denom, amount: DUE.toString() }],
  });
  expect(parseMemo(memo)?.kind).toBe("pay");
  expect(await fetchCommittedExtensionTypeUrls({ rest: chainRest(), fetch: timedFetch, txhash: txHash })).toContain(
    "/qorechain.pqc.v1.PQCHybridSignature",
  );
  const fill = tx ? swapFillOf(tx, k.session.address) : null;
  expect(fill?.amountOut).toBe(DUE);
  await expect(done.getByText(`${fromBaseUnits(fill?.amountIn ?? 0n, 6)} QOR → 0.02 fUSD`)).toBeVisible();
  expect(await balanceOf(owner.address, DENOMS.fUSD.denom)).toBe(before.payee + DUE);
  expect(await balanceOf(k.session.address, DENOMS.fUSD.denom)).toBe(0n);
  expect(afterSetup - (await balanceOf(k.session.address, DENOMS.QOR.denom))).toBe(
    (fill?.amountIn ?? 0n) + BigInt(tx?.gas_wanted ?? "0") / 10n,
  );
  await ctx.close();
});

test("Keplr at a shop checkout: a returning account types its recovery code back and pays; the order is marked paid", async ({
  browser,
}, info) => {
  test.setTimeout(600_000);
  const SELLER = "mzk-shop-e2e";
  const seller = await ensureOwner("shop-e2e-seller", SELLER);
  const label = `pay-ext-e2e-2-${info.project.name}`;
  const k = keplrAccount(label);
  const code = recall(label);
  test.skip(!code, "the first test registers this account and keeps its code; run it first");
  await topUp(k.session.address, DENOMS.QOR.denom, 30_000_000n, label);
  const payeeBefore = await balanceOf(seller.address, DENOMS.fUSD.denom);
  const title = `Pay with Keplr ${Date.now().toString(36)}`;

  // the seller publishes a 0.02 fUSD product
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

  // the purchase is sealed to a Mizuhiki account; the payment comes from the Keplr account
  const buyer = await ensurePersona("pay-ext-buyer", { minQor: 3n });
  await publishCard(buyer);
  const bctx = await browser.newContext();
  await installKeplr(bctx, k);
  const B = await bctx.newPage();
  await restoreInBrowser(B, buyer.phrase);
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
  await B.getByRole("radio", { name: /Pay with Keplr/ }).click();
  await expect(B.getByText("Your recovery code")).toBeVisible({ timeout: 60_000 });
  await B.getByLabel("Recovery code").fill(code ?? "");
  await B.getByRole("button", { name: "Use this code" }).click();
  await expect(B.getByText("You buy")).toBeVisible({ timeout: 60_000 });
  // Shop products are held by the escrow (ARCHITECTURE 8s): the fee shown is for a swap, a conversion and a deposit,
  // the gas Keplr is asked for (extGasFor) at the chain's price.
  await expect(B.getByText(/^About 0\.1[0-9]* QOR, paid by you$/)).toBeVisible();
  await B.screenshot({ path: info.outputPath("checkout.png"), fullPage: true });
  const payBtn = B.getByRole("button", { name: "Swap and pay 0.02 fUSD" });
  await expect(payBtn).toBeEnabled();
  await payBtn.click();
  await B.waitForURL(/\/library\/[A-Za-z0-9_-]{22}/, { timeout: 240_000 });
  const ref = /library\/([A-Za-z0-9_-]{22})/.exec(B.url())?.[1] ?? "";

  // Source of truth: the order, and its payment on QoreChain.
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
  // Shop products are held by the escrow (ARCHITECTURE 8s): the swap, then the fUSD converted into the escrow, then
  // the deposit, all in the one transaction Keplr signed, with the post-quantum layer.
  expect(messages.map((m) => m["@type"])).toEqual([
    "/qorechain.amm.v1.MsgSwapExactOut",
    "/cosmos.evm.erc20.v1.MsgConvertCoin",
    "/qorechain.crossvm.v1.MsgCrossVMCall",
  ]);
  expect(messages[1]).toMatchObject({ sender: k.session.address, receiver: CONTRACTS.shopEscrow });
  expect(
    await fetchCommittedExtensionTypeUrls({ rest: chainRest(), fetch: timedFetch, txhash: order.depositTx }),
  ).toContain("/qorechain.pqc.v1.PQCHybridSignature");
  // The money is held by the contract for this order, not yet with the seller.
  const d = await readDeposit(order.depositTx);
  expect(d?.terms.amount).toBe(DUE);
  expect((await readEscrowEntry(d?.id ?? "0x")).status).toMatch(/^(held|delivered)$/);
  expect(await balanceOf(seller.address, DENOMS.fUSD.denom)).toBe(payeeBefore);
  await sctx.close();
  await bctx.close();
});
