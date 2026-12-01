/**
 * Pay with QOR, live (Win plan W2.2): real swap-and-pay transactions on QoreChain testnet, read back from the chain.
 *
 * A payer holding only QOR settles a fUSD amount in ONE hybrid-signed transaction: a `MsgSwapExactOut` on the native
 * AMM buys exactly the missing fUSD, then a `MsgSend` pays it to the payee with the payment memo. Each step is judged
 * on what the chain holds afterwards (committed messages, `amm_swap` event, balances), not on what the code returned:
 *
 *   A. QOR only: the payee gets exactly the amount due, the payer's QOR falls by the swap plus the network fee, the
 *      payer's fUSD stays 0.
 *   B. A payer who already holds part of the fUSD buys only the shortfall.
 *   C. Atomic: a transaction whose payment fails after a good swap is committed with a failure code and the swap is
 *      undone: no fUSD moved, only the network fee was spent. (Broadcast without simulation, since a simulation would
 *      refuse it before it reached a block.)
 *   D. The refusals: a price past `max_in` and a payment the pool is too small for are stopped before anything is sent.
 *
 *   pnpm --filter @mizuhiki/testnet pay-swap:live
 *   PAY_SWAP_ONLY=D pnpm --filter @mizuhiki/testnet pay-swap:live      (only the named scenarios; D sends nothing)
 */
import { AuthInfo, Fee, SignerInfo } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { signHybrid } from "@qorechain/qoresign";
import { broadcastTx, resolveSignBytesVersion } from "@qorechain/qoresign/network";
import {
  DENOMS,
  NETWORK,
  accountInfo,
  balanceOf,
  chainRest,
  encodeBody,
  estimateTx,
  fromBaseUnits,
  getTx,
  msgSend,
  msgSwapExactOut,
  planSwapPay,
  sendTx,
  swapFillOf,
  timedFetch,
  waitForTx,
  type TxResponse,
} from "@mizuhiki/chain";
import { buildMemo } from "@mizuhiki/core";
import { persona } from "./devwallet";
import { ensurePersona, personaPhrase, topUp } from "./personas";

const { QOR, fUSD } = DENOMS;
const only = process.env.PAY_SWAP_ONLY ?? "ABCD";
const rows: { name: string; ok: boolean; outcome: string; txHash?: string }[] = [];
const record = (name: string, ok: boolean, outcome: string, txHash?: string) => {
  rows.push({ name, ok, outcome, ...(txHash ? { txHash } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${outcome}${txHash ? ` ${txHash}` : ""}`);
};

const payer = await ensurePersona("pay-swap-payer", { minQor: 120n });
// The payee only ever receives: an address nobody funded.
const payee = persona(personaPhrase("pay-swap-payee"), "pay-swap-payee");
const bal = async (a: string) => ({ qor: await balanceOf(a, QOR.denom), fusd: await balanceOf(a, fUSD.denom) });
const memo = () => buildMemo("inv", `swp${Date.now().toString(36)}`);
const raw = (tx: TxResponse) =>
  tx as unknown as { tx: { body: { memo: string; messages: Record<string, unknown>[] } } };

/** A swap-and-pay for `due` base units, sent for real, then judged on the chain. */
async function swapAndPay(name: string, due: bigint, holds: bigint) {
  const plan = await planSwapPay({ payer: payer.address, to: payee.address, due });
  const before = { payer: await bal(payer.address), payee: await bal(payee.address) };
  const m = memo();
  const sent = await sendTx(payer, plan.messages, m);
  const tx = await getTx(sent.txHash);
  const after = { payer: await bal(payer.address), payee: await bal(payee.address) };
  const body = tx ? raw(tx).tx.body : undefined;
  const fill = tx ? swapFillOf(tx, payer.address) : null;
  const types = body?.messages.map((x) => String(x["@type"]));
  const expectTypes =
    plan.buy > 0n
      ? ["/qorechain.amm.v1.MsgSwapExactOut", "/cosmos.bank.v1beta1.MsgSend"]
      : ["/cosmos.bank.v1beta1.MsgSend"];
  const send = body?.messages.find((x) => x["@type"] === "/cosmos.bank.v1beta1.MsgSend") as
    { from_address: string; to_address: string; amount: { denom: string; amount: string }[] } | undefined;
  const checks: [string, boolean][] = [
    ["committed with code 0", tx?.code === 0],
    ["messages are the swap then the payment", JSON.stringify(types) === JSON.stringify(expectTypes)],
    ["the memo is the payment memo", body?.memo === m],
    [
      "the payment is exactly the amount due, payer to payee, in fUSD",
      send?.from_address === payer.address &&
        send.to_address === payee.address &&
        send.amount.length === 1 &&
        send.amount[0]?.denom === fUSD.denom &&
        send.amount[0].amount === due.toString(),
    ],
    ["the payee holds exactly `due` more fUSD", after.payee.fusd - before.payee.fusd === due],
    [
      "the payer ends with the fUSD they held plus what was bought minus what was paid",
      after.payer.fusd === holds + plan.buy - due,
    ],
    [
      "the pool took at most max_in QOR, as it quoted",
      plan.buy === 0n ? fill === null : fill !== null && fill.amountOut === plan.buy && fill.amountIn <= plan.maxIn,
    ],
    [
      "the payer's QOR fell by the swap's amount_in plus the network fee, nothing else",
      before.payer.qor - after.payer.qor === (fill?.amountIn ?? 0n) + sent.fee,
    ],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([c]) => c);
  record(
    name,
    failed.length === 0,
    failed.length === 0
      ? `paid ${fromBaseUnits(due, 6)} fUSD; bought ${fromBaseUnits(plan.buy, 6)} fUSD for ${fromBaseUnits(fill?.amountIn ?? 0n, 6)} QOR (quoted ${fromBaseUnits(plan.amountIn, 6)}, limit ${fromBaseUnits(plan.maxIn, 6)}); network fee ${fromBaseUnits(sent.fee, 6)} QOR`
      : `FAILED CHECKS: ${failed.join("; ")}`,
    sent.txHash,
  );
}

// A. QOR only.
const start = await bal(payer.address);
if (only.includes("A") && start.fusd !== 0n) {
  // A payer left holding fUSD by an earlier run: pay it away to the payee, so A starts from QOR only.
  const away = await sendTx(payer, [msgSend(payer.address, payee.address, fUSD.denom, start.fusd)], memo());
  console.log(`cleared ${fromBaseUnits(start.fusd, 6)} fUSD from the payer first: ${away.txHash}`);
}
if (only.includes("A")) await swapAndPay("A. QOR only: swap and pay in one transaction", 50_000n, 0n);

// B. Holds part of it: buys only the shortfall.
if (only.includes("B")) {
  await topUp(payer.address, fUSD.denom, 20_000n, "pay-swap-partial");
  await swapAndPay("B. Holds 0.02 fUSD of 0.05 due: buys only the 0.03 missing", 50_000n, 20_000n);
}

// C. Atomic: swap succeeds, payment fails, the whole transaction is undone on chain.
if (only.includes("C")) {
  const plan = await planSwapPay({ payer: payer.address, to: payee.address, due: 50_000n });
  const swap = plan.messages[0];
  if (!swap) throw new Error("expected a swap message");
  // Pays 0.06 fUSD after buying 0.05: the second message cannot succeed.
  const messages = [swap, msgSend(payer.address, payee.address, fUSD.denom, 60_000n)];
  const acct = await accountInfo(payer.address);
  const version = await resolveSignBytesVersion({ rest: chainRest(), fetch: timedFetch, chainId: NETWORK.chainId });
  const gas = 400_000n;
  const { txBytes } = signHybrid({
    chainId: NETWORK.chainId,
    accountNumber: acct.accountNumber,
    bodyBytes: encodeBody(messages, memo()),
    authInfoBytes: AuthInfo.encode(
      AuthInfo.fromPartial({
        signerInfos: [
          SignerInfo.fromPartial({
            publicKey: {
              typeUrl: "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey",
              value: Uint8Array.from([10, payer.classical.publicKey.length, ...payer.classical.publicKey]),
            },
            modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } },
            sequence: acct.sequence,
          }),
        ],
        fee: Fee.fromPartial({ amount: [{ denom: QOR.denom, amount: (gas / 10n).toString() }], gasLimit: gas }),
      }),
    ).finish(),
    classicalKey: payer.classical,
    pqKey: payer.pq,
    mode: "hybrid",
    signBytesVersion: version,
  });
  const before = { payer: await bal(payer.address), payee: await bal(payee.address) };
  const res = await broadcastTx({ rest: chainRest(), txBytes });
  const tx = await waitForTx(res.txhash);
  const after = { payer: await bal(payer.address), payee: await bal(payee.address) };
  const checks: [string, boolean][] = [
    ["the chain committed it as a failure", tx.code !== 0],
    ["it failed on the payment (message index 1)", /message index: 1/.test(tx.raw_log ?? "")],
    ["no swap happened", swapFillOf(tx, payer.address) === null],
    ["the payer's fUSD is unchanged", after.payer.fusd === before.payer.fusd],
    ["the payee's fUSD is unchanged", after.payee.fusd === before.payee.fusd],
    ["the payer lost only the network fee in QOR", before.payer.qor - after.payer.qor === BigInt(tx.gas_wanted) / 10n],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([c]) => c);
  record(
    "C. Swap then a failing payment is undone as one: no fUSD moved, only the fee spent",
    failed.length === 0,
    failed.length === 0
      ? `committed with code ${tx.code}; QOR lost ${fromBaseUnits(before.payer.qor - after.payer.qor, 6)} (the fee)`
      : `FAILED CHECKS: ${failed.join("; ")} | log: ${tx.raw_log ?? ""}`,
    res.txhash,
  );
}

// D. Refusals, none of which sends anything.
if (only.includes("D")) {
  const plan = await planSwapPay({ payer: payer.address, to: payee.address, due: 50_000n });
  const low = msgSwapExactOut({
    sender: payer.address,
    poolId: plan.poolId,
    denomIn: QOR.denom,
    tokenOut: { denom: fUSD.denom, amount: plan.buy },
    maxIn: plan.amountIn / 2n,
  });
  const send = plan.messages[1];
  if (!send) throw new Error("expected a payment message");
  const before = await bal(payer.address);
  const slip = await estimateTx(payer, [low, send], memo()).then(
    () => "simulated fine",
    (e: unknown) => (e as Error).message,
  );
  record(
    "D1. A price past max_in is refused in simulation, nothing sent",
    /moved past the most you agreed to pay/.test(slip),
    slip,
  );
  const big = await planSwapPay({ payer: payer.address, to: payee.address, due: 12_000_000n }).then(
    () => "planned",
    (e: unknown) => (e as Error).message,
  );
  record(
    "D2. A payment over the pool's cap is refused with what the pool can take",
    /swap pool can turn QOR into about [\d.]+ fUSD at once/.test(big),
    big,
  );
  const huge = await planSwapPay({ payer: payer.address, to: payee.address, due: 1_000_000_000n }).then(
    () => "planned",
    (e: unknown) => (e as Error).message,
  );
  record(
    "D2b. A payment bigger than the pool holds is refused in plain words",
    /does not hold enough dollars|can turn QOR into about/.test(huge),
    huge,
  );
  const after = await bal(payer.address);
  record(
    "D3. Neither refusal moved anything",
    before.qor === after.qor && before.fusd === after.fusd,
    "balances unchanged",
  );
}

console.log(`\n${rows.filter((r) => r.ok).length} of ${rows.length} passed`);
for (const r of rows) if (r.txHash) console.log(`${r.name.slice(0, 2)} ${r.txHash}`);
process.exit(rows.every((r) => r.ok) ? 0 : 1);
