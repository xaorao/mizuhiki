/**
 * Keplr and Leap pay through QoreChain's official wallet adapter, live (Win plan W2.2). The wallet is a stand-in that
 * signs for real (src/keplr.ts); the adapter, the hybrid transaction and QoreChain are real. Each step is judged on what
 * the chain holds afterwards:
 *
 *   1. A wallet account with QOR and no post-quantum key registers one, from a recovery code, with a classical-only
 *      transaction the wallet signs. The chain then shows the key, and the same code makes it again.
 *   2. The account pays 0.02 fUSD while holding only QOR: one hybrid transaction, the swap then the payment.
 *   3. The account pays 0.02 fUSD it already holds: one plain payment, no swap.
 *
 *   pnpm --filter @mizuhiki/testnet pay-ext:live
 */
import { fetchCommittedExtensionTypeUrls } from "@qorechain/qoresign/network";
import {
  DENOMS,
  NETWORK,
  balanceOf,
  chainRest,
  extKeyFromCode,
  extPqState,
  fromBaseUnits,
  getTx,
  newRecoveryCode,
  planSwapPay,
  registerPqKeyViaWallet,
  sendViaWallet,
  swapFillOf,
  timedFetch,
  type TxResponse,
} from "@mizuhiki/chain";
import { buildMemo } from "@mizuhiki/core";
import { persona } from "./devwallet";
import { keplrAccount } from "./keplr";
import { personaPhrase, topUp } from "./personas";

const { QOR, fUSD } = DENOMS;
const DUE = 20_000n;
const rows: { name: string; ok: boolean; outcome: string; txHash?: string }[] = [];
const record = (name: string, ok: boolean, outcome: string, txHash?: string) => {
  rows.push({ name, ok, outcome, ...(txHash ? { txHash } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${outcome}${txHash ? ` ${txHash}` : ""}`);
};
const bal = async (a: string) => ({ qor: await balanceOf(a, QOR.denom), fusd: await balanceOf(a, fUSD.denom) });
const bodyOf = (tx: TxResponse | undefined) =>
  (tx as unknown as { tx: { body: { memo: string; messages: Record<string, unknown>[] } } }).tx.body;

const keplr = keplrAccount("pay-ext-keplr");
const payee = persona(personaPhrase("pay-swap-payee"), "pay-swap-payee");
console.log(`wallet account ${keplr.session.address}`);
await topUp(keplr.session.address, QOR.denom, 25_000_000n, "pay-ext-keplr");

// 1. Register the post-quantum key from a recovery code.
let code = "";
const key = await (async () => {
  const state = await extPqState(keplr.session.address);
  if (state.state === "has") return null;
  code = await newRecoveryCode();
  return extKeyFromCode(code, keplr.session.address);
})();
if (key) {
  const reg = await registerPqKeyViaWallet(keplr.wallet, keplr.session, key);
  const after = await extPqState(keplr.session.address);
  const layers = await fetchCommittedExtensionTypeUrls({ rest: chainRest(), fetch: timedFetch, txhash: reg.txHash });
  const same = after.state === "has" && Buffer.from(after.publicKey).equals(Buffer.from(key.publicKey));
  const again = await extKeyFromCode(
    code,
    keplr.session.address,
    after.state === "has" ? after.publicKey : undefined,
  ).then(
    (k) => Buffer.from(k.publicKey).equals(Buffer.from(key.publicKey)),
    () => false,
  );
  record(
    "1. Register the ML-DSA-87 key from a recovery code, signed by the wallet",
    same && again && (layers ?? []).length === 0,
    same && again
      ? "the chain holds the key; the same code makes it again; the transaction carries no PQC layer (classical-only)"
      : "the chain does not show the key",
    reg.txHash,
  );
  // The recovery code is a secret: it is held only for this run and never printed.
} else {
  console.log(
    "the account already has a key registered; this run needs the recovery code that made it, which is not stored. Use a new label.",
  );
  process.exit(1);
}

// 2. Pay while holding only QOR.
{
  if ((await balanceOf(keplr.session.address, fUSD.denom)) !== 0n)
    throw new Error("expected a QOR-only wallet account");
  const plan = await planSwapPay({ payer: keplr.session.address, to: payee.address, due: DUE });
  const before = { payer: await bal(keplr.session.address), payee: await bal(payee.address) };
  const memo = buildMemo("inv", `ext${Date.now().toString(36)}`);
  const sent = await sendViaWallet(keplr.wallet, keplr.session, key, plan.messages, memo);
  const tx = await getTx(sent.txHash);
  const after = { payer: await bal(keplr.session.address), payee: await bal(payee.address) };
  const fill = tx ? swapFillOf(tx, keplr.session.address) : null;
  const body = bodyOf(tx);
  const layers = await fetchCommittedExtensionTypeUrls({ rest: chainRest(), fetch: timedFetch, txhash: sent.txHash });
  const checks: [string, boolean][] = [
    ["committed with code 0", tx?.code === 0],
    [
      "the swap then the payment, one transaction",
      JSON.stringify(body.messages.map((m) => m["@type"])) ===
        JSON.stringify(["/qorechain.amm.v1.MsgSwapExactOut", "/cosmos.bank.v1beta1.MsgSend"]),
    ],
    ["the memo is the payment memo", body.memo === memo],
    ["it carries the hybrid layer", (layers ?? []).includes("/qorechain.pqc.v1.PQCHybridSignature")],
    ["the payee holds exactly the amount due more fUSD", after.payee.fusd - before.payee.fusd === DUE],
    ["the payer holds no fUSD", after.payer.fusd === 0n],
    ["the pool took at most max_in", fill !== null && fill.amountOut === DUE && fill.amountIn <= plan.maxIn],
    [
      "the payer's QOR fell by the swap plus the 0.04 QOR fee, nothing else",
      before.payer.qor - after.payer.qor === (fill?.amountIn ?? 0n) + 40_000n,
    ],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([c]) => c);
  record(
    "2. A wallet account holding only QOR pays 0.02 fUSD: swap and payment in one hybrid transaction",
    failed.length === 0,
    failed.length === 0
      ? `bought ${fromBaseUnits(DUE, 6)} fUSD for ${fromBaseUnits(fill?.amountIn ?? 0n, 6)} QOR (limit ${fromBaseUnits(plan.maxIn, 6)}), fee 0.04 QOR`
      : `FAILED CHECKS: ${failed.join("; ")}`,
    sent.txHash,
  );
}

// 3. Pay fUSD it already holds: no swap.
{
  await topUp(keplr.session.address, fUSD.denom, DUE, "pay-ext-keplr-fusd");
  const plan = await planSwapPay({ payer: keplr.session.address, to: payee.address, due: DUE });
  const before = { payer: await bal(keplr.session.address), payee: await bal(payee.address) };
  const sent = await sendViaWallet(
    keplr.wallet,
    keplr.session,
    key,
    plan.messages,
    buildMemo("inv", `ext${Date.now().toString(36)}`),
  );
  const tx = await getTx(sent.txHash);
  const after = { payer: await bal(keplr.session.address), payee: await bal(payee.address) };
  const body = bodyOf(tx);
  const checks: [string, boolean][] = [
    ["committed with code 0", tx?.code === 0],
    ["plan.buy is 0", plan.buy === 0n],
    [
      "one message, the payment",
      JSON.stringify(body.messages.map((m) => m["@type"])) === JSON.stringify(["/cosmos.bank.v1beta1.MsgSend"]),
    ],
    ["the payee holds exactly the amount due more fUSD", after.payee.fusd - before.payee.fusd === DUE],
    ["the payer spent only the fee in QOR", before.payer.qor - after.payer.qor === 40_000n],
    ["the payer's fUSD went to the payee", before.payer.fusd - after.payer.fusd === DUE],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([c]) => c);
  record(
    "3. A wallet account holding the fUSD pays it directly: one plain payment, no swap",
    failed.length === 0,
    failed.length === 0 ? "paid from the fUSD it held" : `FAILED CHECKS: ${failed.join("; ")}`,
    sent.txHash,
  );
}

console.log(`\n${rows.filter((r) => r.ok).length} of ${rows.length} passed (${NETWORK.chainId})`);
for (const r of rows) if (r.txHash) console.log(`${r.name.slice(0, 2)} ${r.txHash}`);
process.exit(rows.every((r) => r.ok) ? 0 : 1);
