/* eslint-disable @typescript-eslint/require-await -- test doubles of an async wallet API answer without awaiting */
import { describe, expect, it } from "vitest";
import { amm, qorechainRegistry } from "@qorechain/sdk";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { ChainError, DENOMS, fromBaseUnits } from "../src";
import {
  DEFAULT_TOLERANCE_BPS,
  MSG_SWAP_EXACT_OUT,
  findPool,
  grossInForExactOut,
  impactBpsOf,
  maxInFor,
  maxOutUnderCap,
  msgSwapExactOut,
  netInForExactOut,
  planSwapPay,
  quoteExactOut,
  readAmmParams,
  swapFeeOf,
  swapFillOf,
} from "../src/amm";

// Pool 2 of qorechain-diana (fUSD / uqor, constant product, 30 bps fee, 500 bps impact cap) and the quotes the chain's
// own `quote/exact_out` gave for it, read back to back (REST /qorechain/amm/v1/pools/2 and /quote/exact_out). The
// curve in src/amm.ts has to reproduce every one of them.
const RESERVE_IN = 70_938_414_088n; // uqor
const RESERVE_OUT = 177_600_562n; // fUSD base units
const FEE_BPS = 30;
const CHAIN_QUOTES: { out: bigint; amountIn: bigint; fee: bigint; impact: number }[] = [
  { out: 1n, amountIn: 402n, fee: 2n, impact: 0 },
  { out: 7n, amountIn: 2805n, fee: 9n, impact: 0 },
  { out: 1_000n, amountIn: 400_631n, fee: 1_202n, impact: 1 },
  { out: 123_456n, amountIn: 49_494_415n, fee: 148_484n, impact: 7 },
  { out: 1_000_000n, amountIn: 402_897_188n, fee: 1_208_692n, impact: 57 },
  { out: 5_000_000n, amountIn: 2_061_171_439n, fee: 6_183_515n, impact: 282 },
  { out: 8_000_000n, amountIn: 3_356_209_148n, fee: 10_068_628n, impact: 451 },
];
// Refused by the chain with "impact N bps over the pool price, cap 500 bps".
const CHAIN_REFUSED: { out: bigint; impact: number }[] = [
  { out: 9_000_000n, impact: 507 },
  { out: 9_500_000n, impact: 535 },
  { out: 9_900_000n, impact: 558 },
  { out: 10_000_000n, impact: 564 },
];

describe("the curve reproduces the chain's own quotes", () => {
  it("the amount in, fee included, for every recorded quote", () => {
    for (const q of CHAIN_QUOTES)
      expect(grossInForExactOut(RESERVE_IN, RESERVE_OUT, q.out, FEE_BPS), `out ${q.out}`).toBe(q.amountIn);
  });
  it("the swap fee inside it", () => {
    for (const q of CHAIN_QUOTES) expect(swapFeeOf(q.amountIn, FEE_BPS), `out ${q.out}`).toBe(q.fee);
  });
  it("the price impact, wherever it is not lost in rounding to whole units", () => {
    for (const q of CHAIN_QUOTES.filter((x) => x.out >= 1_000n))
      expect(impactBpsOf(RESERVE_IN, RESERVE_OUT, q.out), `out ${q.out}`).toBe(q.impact);
    for (const r of CHAIN_REFUSED) expect(impactBpsOf(RESERVE_IN, RESERVE_OUT, r.out), `out ${r.out}`).toBe(r.impact);
  });
  it("the cap: what the chain accepts is at or under 500, what it refuses is over", () => {
    for (const q of CHAIN_QUOTES) expect(impactBpsOf(RESERVE_IN, RESERVE_OUT, q.out)).toBeLessThanOrEqual(500);
    for (const r of CHAIN_REFUSED) expect(impactBpsOf(RESERVE_IN, RESERVE_OUT, r.out)).toBeGreaterThan(500);
  });
  it("cannot release the whole side or nothing", () => {
    expect(() => netInForExactOut(RESERVE_IN, RESERVE_OUT, 0n)).toThrow(RangeError);
    expect(() => netInForExactOut(RESERVE_IN, RESERVE_OUT, RESERVE_OUT)).toThrow(RangeError);
  });
});

describe("the largest swap the cap allows", () => {
  it("is the edge: that amount passes the cap and one more does not", () => {
    const most = maxOutUnderCap(RESERVE_IN, RESERVE_OUT, 500);
    expect(impactBpsOf(RESERVE_IN, RESERVE_OUT, most)).toBeLessThanOrEqual(500);
    expect(impactBpsOf(RESERVE_IN, RESERVE_OUT, most + 1n)).toBeGreaterThan(500);
  });
  it("sits between what the chain accepted and what it refused", () => {
    const most = maxOutUnderCap(RESERVE_IN, RESERVE_OUT, 500);
    expect(most).toBeGreaterThanOrEqual(8_000_000n);
    expect(most).toBeLessThan(9_000_000n);
  });
  it("is 0 for a cap nothing can meet, and grows with the cap", () => {
    expect(maxOutUnderCap(RESERVE_IN, RESERVE_OUT, 0)).toBeLessThan(1_000n);
    expect(maxOutUnderCap(RESERVE_IN, RESERVE_OUT, 1000)).toBeGreaterThan(maxOutUnderCap(RESERVE_IN, RESERVE_OUT, 500));
  });
});

describe("max_in: the limit that is shown and signed", () => {
  it("is the quote plus 1%, rounded up", () => {
    expect(DEFAULT_TOLERANCE_BPS).toBe(100);
    expect(maxInFor(402_897_188n)).toBe(406_926_160n); // 402897188 * 1.01 = 406926159.88
    expect(maxInFor(10_000n)).toBe(10_100n);
    expect(maxInFor(1n)).toBe(2n); // never under the quote, even for dust
  });
  it("is the quote itself at zero tolerance, and refuses a fractional or negative allowance", () => {
    expect(maxInFor(777n, 0)).toBe(777n);
    expect(() => maxInFor(777n, -1)).toThrow(RangeError);
    expect(() => maxInFor(777n, 1.5)).toThrow(RangeError);
  });
  it("never overflows a number: amounts past 2^53 stay exact", () => {
    const big = 9_007_199_254_740_993n * 1_000n;
    expect(maxInFor(big, 100)).toBe((big * 10_100n + 9_999n) / 10_000n);
  });
});

describe("MsgSwapExactOut, encoded without the SDK registry, equals the SDK's own encoding", () => {
  const sender = "qor1szl40n4ty089rg9wcg0tgrhmeeyjeywjgr4y6c";
  const reg = qorechainRegistry();
  const viaSdk = (poolId: string, denomIn: string, out: { denom: string; amount: string }, maxIn: string) =>
    reg.encode(amm.swapExactOut({ sender, poolId, denomIn, tokenOut: out, maxIn }));

  it("for the QOR to fUSD swap this feature signs", () => {
    const ours = msgSwapExactOut({
      sender,
      poolId: 2n,
      denomIn: DENOMS.QOR.denom,
      tokenOut: { denom: DENOMS.fUSD.denom, amount: 50_000n },
      maxIn: 20_300_000n,
    });
    expect(ours.typeUrl).toBe(MSG_SWAP_EXACT_OUT);
    expect(ours.typeUrl).toBe(
      amm.swapExactOut({ sender, poolId: "2", denomIn: "uqor", tokenOut: { denom: "x", amount: "1" }, maxIn: "1" })
        .typeUrl,
    );
    expect(ours.value).toEqual(
      viaSdk("2", DENOMS.QOR.denom, { denom: DENOMS.fUSD.denom, amount: "50000" }, "20300000"),
    );
  });
  it("for large pool ids and amounts past 2^53, and a multi-byte length prefix", () => {
    const out = 123_456_789_012_345_678_901n;
    const maxIn = 98_765_432_109_876_543_210n;
    const denom = `erc20:0x${"A".repeat(200)}`; // a length over 127 bytes needs a two-byte varint
    const ours = msgSwapExactOut({
      sender,
      poolId: 4_294_967_297n,
      denomIn: "uqor",
      tokenOut: { denom, amount: out },
      maxIn,
    });
    expect(ours.value).toEqual(viaSdk("4294967297", "uqor", { denom, amount: out.toString() }, maxIn.toString()));
  });
  it("refuses a swap of nothing", () => {
    const base = { sender, poolId: 2n, denomIn: "uqor", tokenOut: { denom: "x", amount: 1n }, maxIn: 1n };
    expect(() => msgSwapExactOut({ ...base, tokenOut: { denom: "x", amount: 0n } })).toThrow(RangeError);
    expect(() => msgSwapExactOut({ ...base, maxIn: 0n })).toThrow(RangeError);
  });
});

// ---- the reads and the plan, against a stand-in for the REST endpoints -----------------------------------------------

const PAYER = "qor1szl40n4ty089rg9wcg0tgrhmeeyjeywjgr4y6c";
const PAYEE = "qor1t2f7l4cm9v47edh28xme79us32rpmqatgv0k3p";
const FUSD = DENOMS.fUSD.denom;

interface World {
  params?: Record<string, unknown>;
  pool?: Record<string, unknown> | null;
  fusd?: bigint;
  quote?: (out: bigint) => { status: number; body: unknown };
  calls: string[];
}
const POOL = {
  id: "2",
  pool_type: "constant_product",
  status: "active",
  token_a: FUSD,
  token_b: "uqor",
  reserve_a: RESERVE_OUT.toString(),
  reserve_b: RESERVE_IN.toString(),
};
const honestQuote = (out: bigint) => {
  const impact = impactBpsOf(RESERVE_IN, RESERVE_OUT, out);
  if (impact > 500)
    return {
      status: 400,
      body: {
        code: 3,
        message: `impact ${impact} bps over the pool price, cap 500 bps: swap price impact exceeds max_swap_impact_bps`,
      },
    };
  const amountIn = grossInForExactOut(RESERVE_IN, RESERVE_OUT, out, FEE_BPS);
  return {
    status: 200,
    body: { amount_in: amountIn.toString(), fee: swapFeeOf(amountIn, FEE_BPS).toString(), impact_bps: impact },
  };
};
function world(w: Partial<World> = {}): { w: World; fetch: typeof fetch } {
  const state: World = { calls: [], fusd: 0n, pool: POOL, ...w };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const f: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    state.calls.push(url.pathname);
    if (url.pathname.endsWith("/amm/v1/params"))
      return json(200, {
        params: { swap_fee_bps: 30, protocol_fee_bps: 10, max_swap_impact_bps: 500, enabled: true, ...state.params },
      });
    if (url.pathname.endsWith("/amm/v1/pool_by_denoms"))
      return state.pool === null ? json(404, { code: 5, message: "pool not found" }) : json(200, { pool: state.pool });
    if (url.pathname.endsWith("/amm/v1/quote/exact_out")) {
      const r = (state.quote ?? honestQuote)(BigInt(url.searchParams.get("amount_out") ?? "0"));
      return json(r.status, r.body);
    }
    if (url.pathname.includes("/bank/v1beta1/balances/") && url.pathname.endsWith("/by_denom"))
      return json(200, { balance: { denom: url.searchParams.get("denom"), amount: (state.fusd ?? 0n).toString() } });
    return json(404, { message: `unexpected ${url.pathname}` });
  };
  return { w: state, fetch: f };
}
const decodeSend = (m: { typeUrl: string; value: Uint8Array }) => MsgSend.decode(m.value);

describe("reading the pool", () => {
  it("reads the rules and finds the pool in either order of denoms", async () => {
    const { fetch } = world();
    expect(await readAmmParams({ fetch })).toEqual({ swapFeeBps: 30, maxSwapImpactBps: 500, enabled: true });
    const pool = await findPool("uqor", FUSD, { fetch });
    expect(pool).toMatchObject({
      id: 2n,
      type: "constant_product",
      status: "active",
      reserveA: RESERVE_OUT,
      reserveB: RESERVE_IN,
    });
  });
  it("answers null when there is no pool", async () => {
    const { fetch } = world({ pool: null });
    expect(await findPool("uqor", FUSD, { fetch })).toBeNull();
  });
  it("quotes through the chain, and a refusal for size says so in plain words", async () => {
    const { fetch } = world();
    expect(await quoteExactOut(2n, FUSD, 1_000_000n, { fetch })).toEqual({
      amountIn: 402_897_188n,
      fee: 1_208_692n,
      impactBps: 57,
    });
    await expect(quoteExactOut(2n, FUSD, 9_000_000n, { fetch })).rejects.toMatchObject({
      code: "REFUSED",
      message: "That is more than the swap pool can take at once. Nothing was sent.",
      detail: expect.stringContaining("AMM_IMPACT") as unknown,
    });
  });
});

describe("planSwapPay", () => {
  it("refuses a quote that does not match the pool's own curve, so a lying host cannot set the price", async () => {
    const inflated = (out: bigint) => {
      const r = honestQuote(out);
      const b = r.body as { amount_in: string };
      return { ...r, body: { ...b, amount_in: ((BigInt(b.amount_in) * 102n) / 100n).toString() } };
    };
    const { fetch } = world({ fusd: 0n, quote: inflated });
    await expect(planSwapPay({ payer: PAYER, to: PAYEE, due: 1_000_000n }, { fetch })).rejects.toMatchObject({
      code: "REFUSED",
      detail: "AMM_QUOTE_MISMATCH",
    });
  });
  it("a payer with no fUSD buys all of it: the swap first, then the payment, atomic in one transaction", async () => {
    const { fetch } = world({ fusd: 0n });
    const plan = await planSwapPay({ payer: PAYER, to: PAYEE, due: 1_000_000n }, { fetch });
    expect(plan).toMatchObject({
      poolId: 2n,
      due: 1_000_000n,
      have: 0n,
      buy: 1_000_000n,
      amountIn: 402_897_188n,
      swapFee: 1_208_692n,
      feeBps: 30,
      impactBps: 57,
      maxIn: 406_926_160n,
      toleranceBps: 100,
    });
    expect(plan.messages.map((m) => m.typeUrl)).toEqual([MSG_SWAP_EXACT_OUT, "/cosmos.bank.v1beta1.MsgSend"]);
    expect(plan.messages[0]?.value).toEqual(
      msgSwapExactOut({
        sender: PAYER,
        poolId: 2n,
        denomIn: "uqor",
        tokenOut: { denom: FUSD, amount: 1_000_000n },
        maxIn: 406_926_160n,
      }).value,
    );
    // the payee gets exactly what is due, in fUSD, from the payer
    expect(decodeSend(plan.messages[1] as never)).toMatchObject({
      fromAddress: PAYER,
      toAddress: PAYEE,
      amount: [{ denom: FUSD, amount: "1000000" }],
    });
  });

  it("a payer who holds some fUSD buys only the shortfall, and still pays the full amount", async () => {
    const { fetch } = world({ fusd: 400_000n });
    const plan = await planSwapPay({ payer: PAYER, to: PAYEE, due: 1_000_000n }, { fetch });
    expect(plan).toMatchObject({ have: 400_000n, buy: 600_000n });
    expect(plan.amountIn).toBe(grossInForExactOut(RESERVE_IN, RESERVE_OUT, 600_000n, FEE_BPS));
    expect(decodeSend(plan.messages[1] as never).amount).toEqual([{ denom: FUSD, amount: "1000000" }]);
  });

  it("a payer who holds enough fUSD needs no swap: one message, nothing quoted", async () => {
    const { w, fetch } = world({ fusd: 1_000_000n });
    const plan = await planSwapPay({ payer: PAYER, to: PAYEE, due: 1_000_000n }, { fetch });
    expect(plan).toMatchObject({ buy: 0n, amountIn: 0n, maxIn: 0n, swapFee: 0n });
    expect(plan.messages.map((m) => m.typeUrl)).toEqual(["/cosmos.bank.v1beta1.MsgSend"]);
    expect(w.calls.some((c) => c.endsWith("/quote/exact_out"))).toBe(false);
  });

  it("an amount the pool cannot take at once says how much it can, and sends nothing", async () => {
    const { fetch } = world({ fusd: 0n });
    const most = maxOutUnderCap(RESERVE_IN, RESERVE_OUT, 500);
    const e = await planSwapPay({ payer: PAYER, to: PAYEE, due: 12_000_000n }, { fetch }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ChainError);
    const msg = (e as ChainError).message;
    expect(msg).toContain("needs 12 fUSD more than you hold");
    expect(msg).toContain(`turn QOR into about ${fromBaseUnits(most, 6)} fUSD at once`);
    expect(msg).toMatch(/Nothing was sent\.$/);
    expect((e as ChainError).moved).toBe("no");
  });

  it("no pool, a paused pool and a switched-off module are each refused in plain words", async () => {
    const none = world({ pool: null });
    await expect(planSwapPay({ payer: PAYER, to: PAYEE, due: 1n }, { fetch: none.fetch })).rejects.toMatchObject({
      detail: "AMM_NO_POOL",
    });
    const paused = world({ pool: { ...POOL, status: "paused" } });
    await expect(planSwapPay({ payer: PAYER, to: PAYEE, due: 1n }, { fetch: paused.fetch })).rejects.toMatchObject({
      detail: "AMM_PAUSED",
    });
    const off = world({ params: { enabled: false } });
    await expect(planSwapPay({ payer: PAYER, to: PAYEE, due: 1n }, { fetch: off.fetch })).rejects.toMatchObject({
      detail: "AMM_OFF",
    });
  });

  it("refuses a quote whose impact is over the cap even when the chain answered 200", async () => {
    const { fetch } = world({
      quote: () => ({ status: 200, body: { amount_in: "1000", fee: "3", impact_bps: 501 } }),
    });
    await expect(planSwapPay({ payer: PAYER, to: PAYEE, due: 10n }, { fetch })).rejects.toMatchObject({
      detail: "AMM_IMPACT",
    });
  });

  it("nothing due is refused before anything is read", async () => {
    const { w, fetch } = world();
    await expect(planSwapPay({ payer: PAYER, to: PAYEE, due: 0n }, { fetch })).rejects.toMatchObject({
      detail: "AMM_ZERO",
    });
    expect(w.calls).toEqual([]);
  });

  it("an unreachable chain is a network error, not a quote of nothing", async () => {
    const down: typeof fetch = async () => new Response("bad gateway", { status: 502 });
    await expect(planSwapPay({ payer: PAYER, to: PAYEE, due: 5n }, { fetch: down })).rejects.toMatchObject({
      code: "NETWORK",
    });
  });
});

describe("swapFillOf reads what the pool did from the committed transaction", () => {
  // The events of the real swap-and-pay on qorechain-diana (tx 7B98C1DC...3A44), trimmed to the amm_swap event.
  const events = [
    { type: "transfer", attributes: [{ key: "recipient", value: PAYEE }] },
    {
      type: "amm_swap",
      attributes: [
        { key: "pool_id", value: "2" },
        { key: "sender", value: "qor1j3hej86gewhkljh0d8hup5msftz4g0x6faxsf0" },
        { key: "denom_in", value: "uqor" },
        { key: "denom_out", value: FUSD },
        { key: "amount_in", value: "20037074" },
        { key: "amount_out", value: "50000" },
        { key: "fee_bps", value: "30" },
        { key: "msg_index", value: "0" },
      ],
    },
  ];
  it("gives the amounts the chain moved", () => {
    expect(swapFillOf({ events }, "qor1j3hej86gewhkljh0d8hup5msftz4g0x6faxsf0")).toEqual({
      poolId: 2n,
      sender: "qor1j3hej86gewhkljh0d8hup5msftz4g0x6faxsf0",
      denomIn: "uqor",
      denomOut: FUSD,
      amountIn: 20_037_074n,
      amountOut: 50_000n,
    });
  });
  it("is null for another sender, a transaction with no swap, or a damaged event", () => {
    expect(swapFillOf({ events }, PAYEE)).toBeNull();
    expect(swapFillOf({ events: [] }, PAYER)).toBeNull();
    expect(swapFillOf({}, PAYER)).toBeNull();
    const damaged = [{ type: "amm_swap", attributes: [{ key: "sender", value: PAYER }] }];
    expect(swapFillOf({ events: damaged }, PAYER)).toBeNull();
  });
});
