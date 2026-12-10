"use client";
import Link from "next/link";
/**
 * Paying for an order (spec 5.11 checkout, right column), the same three ways
 * and the same staged sending as Pay me (PaySheet): QoreX, the Mizuhiki wallet
 * (balance and network fee checked first), or sending it by hand from any
 * wallet with the order's memo. The order is placed (and held) only when the
 * buyer presses Pay, then the transaction is reported so the server reads it
 * from QoreChain at once.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  ButtonLink,
  ChoiceCard,
  Icon,
  SealFailed,
  SealMoment,
  Sheet,
  TextField,
  type SealStep,
} from "@mizuhiki/ui";
import { formatAmount, type ShopToken } from "@mizuhiki/core";
import { denomBySymbol, explorerTx, fromBaseUnits, type EscrowTerms } from "@mizuhiki/chain";
import { useAccount } from "@/account/AccountProvider";
import {
  EXT_NAMES,
  PayFailure,
  PriceMoved,
  confirmExt,
  confirmSwap,
  extProvider,
  payWithExt,
  payWithMizuhiki,
  payWithQorex,
  qorex,
  reviewExt,
  reviewMizuhiki,
  reviewSwap,
  type ExtLink,
  type ExtWalletId,
  type PayReview,
  type PayStage,
  type PreparedPayment,
} from "@/lib/pay";
import { swapLines } from "@/lib/swapLines";
import { ExtWalletGate } from "@/public/ExtWalletGate";
import { announceEscrowAddress, escrowPaymentFor, orderPayment, reportTx, type OrderView } from "../engine";
import { rememberOrder, rememberTx } from "./store";
import s from "./buyer.module.css";
import { useHere } from "@/lib/useClient";
import { failureText, PAY_UNKNOWN_TEXT } from "@/lib/failure";

export type BuyMethod = "qorex" | "mizuhiki" | "swap" | "manual" | ExtWalletId;

/** A stand-in payment with the real amount and a memo of the real length, for the fee estimate before the order exists. */
function estimateFor(token: ShopToken, units: bigint, part: "now" | "rest"): PreparedPayment | null {
  const denom = denomBySymbol(token);
  if (!denom) return null;
  const ref = `${"A".repeat(22)}${part === "rest" ? "-2" : ""}`;
  const shown = fromBaseUnits(units, denom.decimals);
  return { ref, memo: `mzk:ord:${ref}`, denom, units, amount: shown, tip: "0", total: shown, token, note: null };
}

export function PayPanel({
  token,
  units,
  seller,
  sellerName,
  part = "now",
  obtain,
  blocked,
  onPaid,
  onManual,
  compact = false,
  allowManual = true,
  escrow = false,
}: {
  token: ShopToken;
  /** What is due now, base units (shown before the order exists). */
  units: bigint;
  seller: string;
  sellerName: string;
  part?: "now" | "rest";
  /** Places the order (checkout) or returns the existing one (order page). */
  obtain: () => Promise<OrderView>;
  /** Why paying is not possible yet, in plain words; null when ready. */
  blocked: string | null;
  onPaid: (o: OrderView, txHash: string | null) => void;
  /** Manual paying: the order page shows the address, memo and amount and waits. */
  onManual: (o: OrderView) => void;
  compact?: boolean;
  /** The order page shows the address and memo itself, so it leaves this choice out. */
  allowManual?: boolean;
  /** Every product in the order is held by the shop escrow: fees are estimated on a deposit. */
  escrow?: boolean;
}) {
  const acct = useAccount();
  const here = useHere();
  const [hasQorex, setHasQorex] = useState(false);
  // Keplr and Leap, when installed, and the account ready to pay (its keys live only in this panel).
  const [exts, setExts] = useState<ExtWalletId[]>([]);
  const [link, setLink] = useState<ExtLink | null>(null);
  const myAddr = acct.account?.owner.address ?? "";
  const self = myAddr === seller;
  const mzkReady = acct.status === "unlocked" && !!acct.account && !self;
  const [method, setMethod] = useState<BuyMethod | null>(null);
  const [fee, setFee] = useState<PayReview | "checking" | null>(null);
  const [phase, setPhase] = useState<"idle" | "sending" | "failed">("idle");
  const [steps, setSteps] = useState<SealStep[]>([]);
  const [failure, setFailure] = useState<{
    title: string;
    detail: string;
    tx?: string | undefined;
    ref?: string | undefined;
  } | null>(null);
  const [pass, setPass] = useState("");
  const [unlockErr, setUnlockErr] = useState<string | undefined>();
  const [unlocking, setUnlocking] = useState(false);
  const free = units === 0n;
  // The order's products are held by the escrow (checkout knows this from the signed records before the order exists).
  const escrowed = escrow && !free;
  const alive = useRef(true);
  useEffect(() => {
    // Strict mode mounts twice: mark alive on every mount, not only the first.
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // QoreX, Keplr and Leap inject themselves after load; look twice.
  useEffect(() => {
    const look = () => {
      setHasQorex(!!qorex());
      setExts((["keplr", "leap"] as const).filter((id) => !!extProvider(id)));
    };
    look();
    const t = setTimeout(look, 700);
    return () => clearTimeout(t);
  }, []);
  // A sensible default: the wallet that is ready here.
  useEffect(() => {
    if (method) return;
    if (mzkReady) setMethod("mizuhiki");
    else if (hasQorex) setMethod("qorex");
  }, [method, mzkReady, hasQorex]);

  // The Mizuhiki wallet: balance and the simulated fee, before anything is placed.
  const estimate = useMemo(() => estimateFor(token, units, part), [token, units, part]);
  useEffect(() => {
    const viaExt = method === "keplr" || method === "leap";
    const account = acct.account;
    const review =
      !estimate || free
        ? null
        : viaExt
          ? link && link.id === method
            ? reviewExt(link, seller, estimate, escrow)
            : null
          : !mzkReady || !account
            ? null
            : method === "swap"
              ? reviewSwap(account, seller, estimate)
              : method === "mizuhiki"
                ? reviewMizuhiki(account, seller, estimate, escrow)
                : null;
    if (!review) {
      setFee(null);
      return;
    }
    const life = { alive: true };
    setFee("checking");
    review.then(
      (r) => life.alive && setFee(r),
      (e: unknown) =>
        life.alive && setFee({ fee: null, problem: failureText(e, "The network fee could not be worked out.") }),
    );
    return () => {
      life.alive = false;
    };
  }, [method, mzkReady, acct.account, estimate, seller, free, link, escrow]);

  const total = formatAmount(units, token);
  const ready =
    !blocked &&
    (free ||
      (method === "qorex" && hasQorex) ||
      method === "manual" ||
      ((method === "mizuhiki" || method === "swap") &&
        mzkReady &&
        fee !== "checking" &&
        fee !== null &&
        !fee.problem &&
        fee.fee !== null) ||
      ((method === "keplr" || method === "leap") &&
        link?.id === method &&
        fee !== "checking" &&
        fee !== null &&
        !fee.problem &&
        fee.fee !== null));

  const pay = async () => {
    if (!ready) return;
    const order: { k: "order" | PayStage; label: string }[] = [
      { k: "order", label: part === "rest" ? "Getting the order" : "Holding your order for an hour" },
      ...(free || method === "manual"
        ? []
        : [
            {
              k: "signing" as const,
              label:
                method === "qorex"
                  ? "Waiting for you in QoreX"
                  : method === "keplr" || method === "leap"
                    ? `Checking the price, waiting for you in ${EXT_NAMES[method]}`
                    : method === "swap"
                      ? "Checking the price, signing the swap and payment"
                      : "Signing with your post-quantum key",
            },
            { k: "submitted" as const, label: "Submitted to QoreChain" },
            { k: "confirmed" as const, label: "Confirmed on QoreChain" },
          ]),
    ];
    const mark = (k: "order" | PayStage) => {
      const i = order.findIndex((o) => o.k === k);
      if (i < 0) return;
      setSteps(order.map((o, j) => ({ label: o.label, state: j < i ? "done" : j === i ? "running" : "waiting" })));
    };
    setFailure(null);
    setPhase("sending");
    mark("order");
    let placed: OrderView;
    try {
      placed = await obtain();
      // The order comes from our server: before anything is signed, it must name this seller as the payee, in the token
      // and for the amount this page showed. A server that changed any of them is refused here.
      const owed = BigInt(part === "now" ? placed.dueNow : placed.dueLater);
      if (placed.seller !== seller || placed.payTo !== seller)
        throw new Error("Our server named someone other than this seller to be paid. Nothing was charged.");
      if (placed.token !== token || owed !== units)
        throw new Error("Our server asked for a different amount than this page showed. Nothing was charged.");
      rememberOrder(placed.ref, sellerName);
    } catch (e) {
      setFailure({
        title: "Not paid. Nothing was charged.",
        detail: failureText(e, "The order could not be placed."),
      });
      setPhase("failed");
      return;
    }
    if (free || method === "manual") {
      onManual(placed);
      return;
    }
    let p: PreparedPayment;
    // A product sold with escrow: the payment goes into the contract, under terms made here from its signed records.
    let escrow: Awaited<ReturnType<typeof escrowPaymentFor>>;
    try {
      p = orderPayment(placed, part);
      escrow = await escrowPaymentFor(placed, part);
    } catch (e) {
      setFailure({
        title: "Not paid. No money moved.",
        detail: failureText(e, "The payment was not started."),
        ref: placed.ref,
      });
      setPhase("failed");
      return;
    }
    let sentHash: string | undefined;
    try {
      const common = {
        owner: placed.payTo,
        ownerName: sellerName,
        p,
        // QoreX 0.4.2 cannot display the escrow's messages (a cross-VM call, a token conversion), so it refuses to sign
        // them. A QOR order still goes into the escrow, through its one-time deposit address (a plain send QoreX
        // signs, W8.1); a fUSD order goes straight to the seller, as the checkout says before it is made.
        ...(escrow && method !== "qorex" ? { escrow: escrow.termsFor } : {}),
        ...(escrow && method === "qorex" && token === "QOR"
          ? {
              escrowViaAddress: escrow.termsFor,
              announceAddress: (t: EscrowTerms) => announceEscrowAddress(placed.ref, t),
            }
          : {}),
        onStage: (st: PayStage, h?: string) => {
          if (h && !sentHash) {
            sentHash = h;
            rememberTx(placed.ref, sellerName, h);
          }
          mark(st);
        },
      };
      let r;
      if (method === "qorex") r = await payWithQorex(common);
      else if ((method === "keplr" || method === "leap") && link) {
        const shown = typeof fee === "object" && fee ? fee.swap : null;
        const plan = await confirmExt(link, placed.payTo, p, shown ?? null);
        r = await payWithExt({ ...common, link, swap: plan });
      } else {
        if (!acct.account) throw new PayFailure("Unlock your Mizuhiki wallet first. No money moved.", "no");
        if (method === "swap") {
          const shown = typeof fee === "object" && fee ? fee.swap : null;
          if (!shown) throw new PayFailure("The swap was not worked out yet. Nothing was sent.", "no");
          // The price is asked again; a swap that now needs more than the limit shown stops here (confirmSwap).
          const plan = await confirmSwap(acct.account, placed.payTo, p, shown);
          r = await payWithMizuhiki({ ...common, account: acct.account, swap: plan });
        } else {
          const check = await reviewMizuhiki(acct.account, placed.payTo, p, escrow !== null);
          if (check.problem) throw new PayFailure(check.problem, "no");
          r = await payWithMizuhiki({ ...common, account: acct.account });
        }
      }
      rememberTx(placed.ref, sellerName, r.txHash);
      setSteps(order.map((o) => ({ label: o.label, state: "done" })));
      await reportTx(placed.ref, r.txHash, r.escrowTerms).catch(() => undefined);
      if (alive.current) onPaid(placed, r.txHash);
    } catch (e) {
      if (e instanceof PriceMoved) setFee(e.review);
      const f = e instanceof PayFailure ? e : new PayFailure(PAY_UNKNOWN_TEXT, "unknown", sentHash);
      setFailure({
        title: f.moved === "unknown" ? "Not confirmed yet" : "Not paid",
        detail:
          f.moved === "unknown"
            ? `${f.message} Your order is held for an hour; its page keeps checking QoreChain.`
            : `${f.message} Your order is held for an hour, so you can try again.`,
        tx: f.txHash ?? sentHash,
        ref: placed.ref,
      });
      setPhase("failed");
    }
  };

  const unlockHere = async () => {
    setUnlockErr(undefined);
    setUnlocking(true);
    try {
      await acct.unlock(pass);
      setPass("");
      setMethod((m) => (m === "swap" ? "swap" : "mizuhiki"));
    } catch (e) {
      setUnlockErr(failureText(e, "That passphrase did not unlock this device."));
    } finally {
      setUnlocking(false);
    }
  };

  return (
    <div className={[s.payPanel, compact ? s.payCompact : ""].join(" ")}>
      {free ? null : (
        <div role="radiogroup" aria-label="Pay with" className={s.stack}>
          <ChoiceCard
            selected={method === "qorex"}
            onSelect={() => hasQorex && setMethod("qorex")}
            title="Pay with QoreX"
            detail={
              hasQorex
                ? escrowed
                  ? token === "QOR"
                    ? "A plain send QoreX shows you, to this order's one-time escrow address. Held until delivered."
                    : "QoreX cannot pay test dollars into the escrow yet: this one goes straight to the seller, and a refund is their promise."
                  : "QoreX shows the payment and signs it with your post-quantum key."
                : "Install the QoreX extension, or open this page in the QoreX app's browser."
            }
            icon={<Icon name="wallet" />}
            tone="sora"
          />
          <ChoiceCard
            selected={method === "mizuhiki"}
            onSelect={() => setMethod("mizuhiki")}
            title="Pay with my Mizuhiki wallet"
            detail={
              self
                ? "This is your own shop."
                : mzkReady
                  ? `Signed here with your keys, from ${myAddr.slice(0, 10)}…${myAddr.slice(-6)}.`
                  : acct.status === "locked"
                    ? "Unlock Mizuhiki on this device first."
                    : "Needs a Mizuhiki account on this device."
            }
            icon={<Icon name="key" />}
            tone="sakura"
          />
          {token === "fUSD" ? (
            <ChoiceCard
              selected={method === "swap"}
              onSelect={() => setMethod("swap")}
              title="Pay with QOR"
              detail={
                self
                  ? "This is your own shop."
                  : acct.status === "none"
                    ? "Needs a Mizuhiki account on this device."
                    : `Swaps your test QOR into the dollars due and pays, in one signed step.${mzkReady ? "" : " Unlock Mizuhiki first."}`
              }
              icon={<Icon name="refresh" />}
              tone="matcha"
            />
          ) : null}
          {exts.map((id) => (
            <ChoiceCard
              key={id}
              selected={method === id}
              onSelect={() => setMethod(id)}
              title={`Pay with ${EXT_NAMES[id]}`}
              detail={`${EXT_NAMES[id]} signs it. ${
                token === "fUSD" ? "Swaps QOR into the dollars due if the account has none. " : ""
              }Needs a one-time post-quantum setup.`}
              icon={<Icon name="wallet" />}
              tone="fuji"
            />
          ))}
          {allowManual ? (
            <ChoiceCard
              selected={method === "manual"}
              onSelect={() => setMethod("manual")}
              title="Send it myself"
              detail="Pay from any QoreChain wallet with the order's memo. The next page shows the address and waits for it."
              icon={<Icon name="copy" />}
              tone="butter"
            />
          ) : null}
        </div>
      )}

      {/* While the order is still blocked (the sealing choice above has its own unlock), one passphrase field is enough. */}
      {(method === "mizuhiki" || method === "swap") && acct.status === "locked" && !self && !blocked ? (
        <form
          className={s.unlockRow}
          onSubmit={(e) => {
            e.preventDefault();
            void unlockHere();
          }}
        >
          <TextField
            label="Device passphrase"
            type="password"
            autoComplete="current-password"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            error={unlockErr}
          />
          <Button type="submit" variant="line" icon="key" busy={unlocking} disabled={!pass}>
            Unlock
          </Button>
        </form>
      ) : null}
      {(method === "keplr" || method === "leap") && link?.id !== method ? (
        <ExtWalletGate key={method} id={method} onReady={setLink} />
      ) : null}
      {method === "qorex" && escrowed && token === "QOR" ? (
        <p className={s.fine} data-testid="qorex-escrow-address">
          QoreX pays this into the escrow through a one-time address made for this order: a plain send QoreX can show
          you. The contract then holds it until delivery, and anything that cannot be held comes straight back to you.
        </p>
      ) : null}
      {method === "qorex" && escrowed && token === "fUSD" ? (
        <p className={s.fine} data-testid="qorex-direct">
          QoreX cannot sign the escrow&apos;s payment in test dollars yet, so this one goes straight to the seller and
          is not held by the contract. To have it held until delivery, pay with your Mizuhiki wallet, Keplr or Leap.
        </p>
      ) : null}
      {(method === "mizuhiki" || method === "swap") && acct.status === "none" ? (
        <p className={s.fine}>
          No Mizuhiki account on this device. Pay with QoreX or send it yourself, or{" "}
          <Link href={`/login?next=${encodeURIComponent(here)}`}>log in</Link>.
        </p>
      ) : null}

      <dl className={s.sum}>
        <div>
          <dt>Token</dt>
          <dd>{token === "fUSD" ? "fUSD (test dollars)" : "QOR (test)"} on QoreChain testnet</dd>
        </div>
        {typeof fee === "object" && fee?.swap && (method === "swap" || fee.swap.buy > 0n)
          ? swapLines(fee.swap).map((l) => (
              <div key={l.term}>
                <dt>{l.term}</dt>
                <dd>
                  {l.value}
                  {l.note ? <small className={s.sumNote}>{l.note}</small> : null}
                </dd>
              </div>
            ))
          : null}
        {free ? null : (
          <div>
            <dt>Network fee</dt>
            <dd>
              <span>
                {method === "mizuhiki" || method === "swap" || method === "keplr" || method === "leap"
                  ? fee === "checking"
                    ? "Working it out…"
                    : fee && fee.fee !== null
                      ? `About ${fromBaseUnits(fee.fee, 6)} QOR, paid by you`
                      : method === "keplr" || method === "leap"
                        ? "Shown once the wallet is connected"
                        : "Shown once your wallet is unlocked"
                  : method === "qorex"
                    ? "QoreX shows it before you approve"
                    : method === "manual"
                      ? "Your wallet shows it"
                      : "Pick how to pay"}
              </span>
              {escrowed &&
              method !== "manual" &&
              method !== "qorex" &&
              fee &&
              fee !== "checking" &&
              fee.fee !== null ? (
                <small className={s.sumNote}>
                  Set by the work, not the price: an escrow payment is two steps in one transaction (the coins in, then
                  the deposit the contract checks), each with its post-quantum signature.
                </small>
              ) : null}
            </dd>
          </div>
        )}
        <div className={s.sumTotal}>
          <dt>{part === "rest" ? "Rest to pay" : "Total"}</dt>
          <dd>{free ? "Free" : total}</dd>
        </div>
      </dl>

      {(method === "mizuhiki" || method === "swap" || method === "keplr" || method === "leap") &&
      fee &&
      fee !== "checking" &&
      fee.problem ? (
        <p className={s.problem}>{fee.problem}</p>
      ) : null}
      {method === "mizuhiki" && fee && fee !== "checking" && fee.swapHint ? (
        <Button variant="line" icon="refresh" onClick={() => setMethod("swap")}>
          Pay with QOR instead
        </Button>
      ) : null}
      {blocked ? (
        <p className={s.blocked}>
          <Icon name="info" size={16} />
          {blocked}
        </p>
      ) : null}

      <Button
        variant="cord"
        size="xl"
        full
        icon={free ? "download" : "coin"}
        disabled={!ready}
        onClick={() => void pay()}
      >
        {free
          ? "Get it"
          : method === "manual"
            ? `Continue to pay ${total}`
            : (method === "swap" || method === "keplr" || method === "leap") &&
                typeof fee === "object" &&
                fee?.swap &&
                fee.swap.buy > 0n
              ? `Swap and pay ${total}`
              : `Pay ${total}`}
      </Button>

      <Sheet
        open={phase !== "idle"}
        onClose={() => phase === "failed" && setPhase("idle")}
        title={phase === "failed" ? "Payment" : "Paying"}
        dismissable={phase !== "sending"}
      >
        {phase === "sending" ? (
          <SealMoment
            steps={steps}
            progress={steps.filter((x) => x.state === "done").length / Math.max(1, steps.length)}
            note={<>Keep this page open. Nothing is charged until you approve it.</>}
          />
        ) : null}
        {phase === "failed" && failure ? (
          <>
            <SealFailed
              title={failure.title}
              detail={failure.detail}
              txHash={failure.tx}
              onClose={() => setPhase("idle")}
              onRetry={() => setPhase("idle")}
              retryLabel="Back"
            />
            <div className={s.failLinks}>
              {failure.tx ? (
                <ButtonLink variant="ghost" icon="link" href={explorerTx(failure.tx)} target="_blank" rel="noreferrer">
                  See the transaction
                </ButtonLink>
              ) : null}
              {failure.ref ? (
                <ButtonLink variant="ghost" iconRight="arrow" href={`/library/${failure.ref}`}>
                  Open the order
                </ButtonLink>
              ) : null}
            </div>
          </>
        ) : null}
      </Sheet>
    </div>
  );
}
