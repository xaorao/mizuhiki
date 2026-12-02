"use client";
/**
 * Pay me (spec 5.5). PayPal.me's pay card (photo, name and @handle above the
 * amount; amount in the link wins), then our part: a sealed note, the honest
 * public line, three ways to pay (QoreX, the Mizuhiki wallet, manual), a review
 * with the full address and fee, staged sending, and a receipt.
 */
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  Avatar,
  Button,
  ButtonLink,
  ChoiceCard,
  CopyValue,
  FieldNote,
  Icon,
  LockLine,
  Oops,
  Receipt,
  SealDone,
  SealFailed,
  SealMoment,
  Segmented,
  Sheet,
  TextArea,
  TextField,
  useToast,
  type SealStep,
} from "@mizuhiki/ui";
import { type Block, type RecipientCard } from "@mizuhiki/core";
import { denomByBase, explorerTx, fromBaseUnits } from "@mizuhiki/chain";
import { useAccount } from "@/account/AccountProvider";
import { PAY_AMOUNT, useAmountGuard } from "@/lib/amountGuard";
import { mediaUrl } from "@/lib/api";
import {
  EXT_NAMES,
  PayFailure,
  PriceMoved,
  addTip,
  confirmExt,
  confirmSwap,
  extProvider,
  findPayments,
  judgeManual,
  payWithExt,
  payWithMizuhiki,
  payWithQorex,
  preparePayment,
  prepareInvoicePayment,
  qorex,
  deliverNote,
  reviewExt,
  reviewMizuhiki,
  reviewSwap,
  startManual,
  type ExtLink,
  type ExtWalletId,
  type PaidResult,
  type PayMethod,
  type PayReview,
  type PayStage,
  type PayToken,
  type PreparedPayment,
} from "@/lib/pay";
import { swapLines } from "@/lib/swapLines";
import { ExtWalletGate } from "./ExtWalletGate";
import s from "./public.module.css";
import { failureText, PAY_UNKNOWN_TEXT } from "@/lib/failure";

type PayBlock = Extract<Block, { type: "pay" }>;
type Phase = "amount" | "method" | "review" | "sending" | "waiting" | "done" | "failed";

const TIPS = [0, 10, 15, 20] as const;
const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "back"] as const;

/** How long the page waits for QoreX before it says what to do. */
const QOREX_SLOW_MS = 6000;
const PASS_FIELD = "pay-device-passphrase";

export function PaySheet({
  open,
  onClose,
  block,
  owner,
  initialAmount,
  onMessage,
  invoice,
  onPaid,
}: {
  open: boolean;
  onClose: () => void;
  block: PayBlock;
  owner: {
    name: string;
    displayName: string;
    address: string;
    card: RecipientCard | null;
    avatar?: { hash: string; type: string } | undefined;
  };
  initialAmount?: string | undefined;
  onMessage?: (() => void) | undefined;
  /** Paying an invoice: amount, token and reference are fixed by the signed invoice; no note, no tip. */
  invoice?:
    | {
        id: string;
        number: string;
        total: bigint;
        token: PayToken;
        /** Read the invoice again from our server: whether it can still be paid, and what is still due. */
        recheck?: () => Promise<{ open: true; due: bigint } | { open: false; why: string }>;
      }
    | undefined;
  onPaid?: ((r: PaidResult) => void) | undefined;
}) {
  const acct = useAccount();
  const toast = useToast();
  const first = (owner.displayName || owner.name).split(" ")[0] ?? owner.name;
  const [phase, setPhase] = useState<Phase>(invoice ? "method" : "amount");
  const [amount, setAmount] = useState(initialAmount ?? "");
  // What the amount field did to the last key or paste, in words (it only ever takes an amount).
  const guard = useAmountGuard(PAY_AMOUNT);
  const [token, setToken] = useState<PayToken>(block.tokens[0] ?? "fUSD");
  const [tip, setTip] = useState(0);
  const [note, setNote] = useState("");
  const [method, setMethod] = useState<PayMethod | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<PreparedPayment | null>(null);
  const [review, setReview] = useState<PayReview | null>(null);
  const [steps, setSteps] = useState<SealStep[]>([]);
  const [result, setResult] = useState<PaidResult | null>(null);
  /** While paying by hand: what the chain shows so far when it is not yet the right coin and amount. */
  const [manualNote, setManualNote] = useState<string | null>(null);
  /** What actually arrived by hand, when it is more than asked. */
  const [receivedText, setReceivedText] = useState<string | null>(null);
  const [failure, setFailure] = useState<PayFailure | null>(null);
  const [pass, setPass] = useState("");
  const [unlockErr, setUnlockErr] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  // "Pay with my Mizuhiki wallet" (or "Pay with QOR") chosen before the wallet was unlocked: carried out as soon as it is.
  const [wantMzk, setWantMzk] = useState<"mizuhiki" | "swap" | null>(null);
  const [resending, setResending] = useState(false);
  const [hasQorex, setHasQorex] = useState(false);
  // Keplr and Leap, when installed: the one being connected, and the account ready to pay (its keys live only here).
  const [exts, setExts] = useState<ExtWalletId[]>([]);
  const [ext, setExt] = useState<ExtWalletId | null>(null);
  const [link, setLink] = useState<ExtLink | null>(null);
  const waitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Waiting for QoreX with no answer: a locked or closed QoreX says nothing to the page, so after a few seconds the
  // sheet says what to do.
  const [qorexSlow, setQorexSlow] = useState(false);

  useEffect(() => {
    if (initialAmount !== undefined) setAmount(initialAmount);
  }, [initialAmount]);
  // QoreX, Keplr and Leap inject themselves after load; look again when the sheet opens.
  useEffect(() => {
    if (!open) {
      // The post-quantum key made from a recovery code does not outlive the sheet.
      setExt(null);
      setLink(null);
      return;
    }
    const look = () => {
      setHasQorex(!!qorex());
      setExts((["keplr", "leap"] as const).filter((id) => !!extProvider(id)));
    };
    look();
    const t = setTimeout(look, 600);
    return () => clearTimeout(t);
  }, [open]);
  useEffect(() => () => clearTimeout(waitTimer.current), []);
  useEffect(() => {
    if (phase !== "sending" || method !== "qorex") return;
    const t = setTimeout(() => setQorexSlow(true), QOREX_SLOW_MS);
    return () => {
      clearTimeout(t);
      setQorexSlow(false);
    };
  }, [phase, method]);

  const self = acct.account?.owner.address === owner.address;
  const mzkReady = acct.status === "unlocked" && !!acct.account && !self;
  const decimals = 6;
  // What the payee is owed in: an invoice names its token; a pay block takes the one chosen on the amount screen.
  const dueToken: PayToken = invoice ? invoice.token : token;
  const valid = /^\d+(\.\d{1,6})?$/.test(amount) && Number(amount) > 0;
  const totals = useMemo(() => (valid ? addTip(amount, tip, decimals) : null), [amount, tip, valid]);
  const noteReaders = mzkReady ? `Only ${first} and you can read this.` : `Only ${first} can read this.`;

  const reset = () => {
    clearTimeout(waitTimer.current);
    setPhase(invoice ? "method" : "amount");
    setNote("");
    setTip(0);
    setMethod(null);
    setPrepared(null);
    setReview(null);
    setResult(null);
    setFailure(null);
    setError(null);
    guard.clear();
    setWantMzk(null);
    if (initialAmount === undefined) setAmount("");
  };

  const press = (k: (typeof KEYS)[number]) => {
    setError(null);
    if (k === "back") setAmount((a) => a.slice(0, -1));
    else guard.change(amount === "0" && k !== "." ? k : `${amount}${k}`, amount, setAmount);
  };

  const toMethod = () => {
    if (!valid) {
      setError("Enter an amount above zero. Nothing was sent.");
      return;
    }
    if (!block.tokens.includes(token)) {
      setError("That token is not accepted here. Nothing was sent.");
      return;
    }
    setPhase("method");
  };

  const toReview = async (m: PayMethod, ready?: ExtLink) => {
    setMethod(m);
    setError(null);
    try {
      let fresh = invoice;
      if (invoice?.recheck) {
        // A page left open can be out of date: the invoice may have been paid or cancelled since, or part-paid.
        const now = await invoice.recheck();
        if (!now.open) {
          setError(now.why);
          return;
        }
        fresh = { ...invoice, total: now.due };
      }
      const p = fresh
        ? prepareInvoicePayment(fresh)
        : await preparePayment({
            owner: { address: owner.address, card: owner.card },
            token,
            amount,
            tipPercent: tip,
            note,
            payer: (m === "mizuhiki" || m === "swap") && mzkReady ? acct.account : undefined,
          });
      setPrepared(p);
      if ((m === "keplr" || m === "leap") && ready) {
        setReview({ fee: null, problem: null });
        setPhase("review");
        try {
          setReview(await reviewExt(ready, owner.address, p));
        } catch (e) {
          setReview({ fee: null, problem: failureText(e, "The payment could not be checked. Try again.") });
        }
      } else if ((m === "mizuhiki" || m === "swap") && acct.account) {
        setReview({ fee: null, problem: null });
        setPhase("review");
        try {
          setReview(
            m === "swap"
              ? await reviewSwap(acct.account, owner.address, p)
              : await reviewMizuhiki(acct.account, owner.address, p),
          );
        } catch (e) {
          setReview({ fee: null, problem: failureText(e, "The fee could not be worked out. Try again.") });
        }
      } else {
        setReview({ fee: null, problem: null });
        setPhase("review");
      }
    } catch (e) {
      setError(failureText(e, "The note could not be sealed. Nothing was sent."));
      setPhase("method");
    }
  };

  const runPay = async () => {
    if (!prepared || !method) return;
    const order: { k: PayStage; label: string }[] = [
      {
        k: "signing",
        label:
          method === "qorex"
            ? "Waiting for you in QoreX"
            : method === "keplr" || method === "leap"
              ? `Checking the price, waiting for you in ${EXT_NAMES[method]}`
              : method === "swap"
                ? "Checking the price, signing the swap and payment"
                : "Signing with your post-quantum key",
      },
      { k: "submitted", label: "Submitted to QoreChain" },
      { k: "confirmed", label: "Confirmed on QoreChain" },
      ...(prepared.note ? [{ k: "note" as const, label: "Delivering your sealed note" }] : []),
    ];
    const mark = (k: PayStage) => {
      const idx = order.findIndex((o) => o.k === k);
      setSteps(order.map((o, i) => ({ label: o.label, state: i < idx ? "done" : i === idx ? "running" : "waiting" })));
    };
    // The first step is under way from the start: until the wallet answers, the sheet says what it is waiting for, not
    // the name of the last step.
    mark("signing");
    setPhase("sending");
    try {
      const common = { owner: owner.address, ownerName: owner.name, p: prepared, onStage: (st: PayStage) => mark(st) };
      const swap =
        method === "swap" && acct.account && review?.swap
          ? await confirmSwap(acct.account, owner.address, prepared, review.swap)
          : (method === "keplr" || method === "leap") && link
            ? await confirmExt(link, owner.address, prepared, review?.swap ?? null)
            : null;
      const r =
        method === "qorex"
          ? await payWithQorex(common)
          : (method === "keplr" || method === "leap") && link
            ? await payWithExt({ ...common, link, swap })
            : acct.account
              ? await payWithMizuhiki({ ...common, account: acct.account, swap })
              : (() => {
                  throw new PayFailure("Unlock your Mizuhiki wallet first. No money moved.", "no");
                })();
      setSteps(
        order.map((o) => ({ label: o.label, state: o.k === "note" && r.noteDelivered === false ? "failed" : "done" })),
      );
      setResult(r);
      onPaid?.(r);
      setPhase("done");
    } catch (e) {
      // The price moved: the review shows the new numbers when the person goes back to it.
      if (e instanceof PriceMoved) setReview(e.review);
      setFailure(e instanceof PayFailure ? e : new PayFailure(PAY_UNKNOWN_TEXT, "unknown"));
      setPhase("failed");
    }
  };

  const startWaiting = async () => {
    if (!prepared) return;
    setPhase("waiting");
    setManualNote(null);
    setReceivedText(null);
    // What already carried this reference before waiting began is not this payment (an earlier part, another try).
    const before = new Set((await findPayments(owner.address, prepared.ref).catch(() => [])).map((x) => x.txHash));
    await startManual({ owner: owner.address, ownerName: owner.name, p: prepared });
    const show = (units: bigint, base: string) => {
      const d = denomByBase(base);
      return d ? `${fromBaseUnits(units, d.decimals)} ${d.symbol}` : `${units.toString()} ${base}`;
    };
    const poll = async () => {
      const seen = await findPayments(owner.address, prepared.ref).catch(() => null);
      const st = seen ? judgeManual(seen, before, prepared) : ({ s: "none" } as const);
      if (st.s === "paid") {
        if (st.received > prepared.units) setReceivedText(show(st.received, prepared.denom.denom));
        setResult({
          txHash: st.last.txHash,
          height: st.last.height,
          from: st.last.from,
          fee: null,
          noteDelivered: prepared.note ? true : null,
        });
        setPhase("done");
        return;
      }
      if (st.s === "short")
        setManualNote(
          `${show(st.received, prepared.denom.denom)} has arrived. Send the other ${show(st.missing, prepared.denom.denom)} with the same memo to finish.`,
        );
      if (st.s === "wrong")
        setManualNote(
          `A payment with this memo arrived in ${st.denoms.map((d) => denomByBase(d)?.symbol ?? d).join(" and ")}, but this asks for ${prepared.token}. It is not counted. Send ${prepared.total} ${prepared.token} with the same memo.`,
        );
      waitTimer.current = setTimeout(() => void poll(), 3000);
    };
    void poll();
  };

  const unlockHere = async () => {
    setUnlockErr(null);
    setUnlocking(true);
    try {
      await acct.unlock(pass);
      setPass("");
    } catch (e) {
      // The wallet the person chose stays chosen: a wrong passphrase, then the right one, carries on to its review.
      setUnlockErr(failureText(e, "That passphrase did not unlock this device."));
    } finally {
      setUnlocking(false);
    }
  };
  const chooseWallet = (m: "mizuhiki" | "swap") => {
    if (self) return;
    if (mzkReady) return void toReview(m);
    if (acct.status !== "locked") return;
    setWantMzk(m);
    if (!unlocking) document.getElementById(PASS_FIELD)?.focus();
  };
  const continueMzk = useEffectEvent(() => {
    const m = wantMzk;
    setWantMzk(null);
    if (m) void toReview(m);
  });
  useEffect(() => {
    if (wantMzk && mzkReady && phase === "method") continueMzk();
  }, [wantMzk, mzkReady, phase]);

  const sending = phase === "sending";
  // A review that found a problem has nothing more to work out: the problem shown under the figures is the whole
  // answer, so no "Working it out…" is left spinning beside it.
  const noFeeToShow = !!review?.problem && review.fee === null;
  const total = totals?.total ?? "0";
  const title =
    invoice && (phase === "method" || phase === "sending")
      ? `Pay invoice #${invoice.number.padStart(4, "0")}`
      : phase === "done"
        ? `Paid ${first}`
        : phase === "review"
          ? "Review"
          : phase === "waiting"
            ? "Pay from any wallet"
            : `Pay ${first}`;

  return (
    <Sheet
      open={open}
      onClose={() => {
        if (sending) return;
        if (phase === "done" || phase === "failed") reset();
        onClose();
      }}
      title={title}
      dismissable={!sending}
    >
      {phase === "amount" ? (
        <form
          className={s.pay}
          onSubmit={(e) => {
            e.preventDefault();
            toMethod();
          }}
        >
          <div className={s.payWho}>
            <Avatar
              name={owner.displayName}
              {...(owner.avatar ? { src: mediaUrl(owner.avatar.hash) } : {})}
              size={56}
            />
            <div>
              <b>{owner.displayName}</b>
              <small>@{owner.name}</small>
            </div>
          </div>
          <div>
            <label className={s.amountBox}>
              <span className="sr-only">Amount in {token}</span>
              <input
                value={amount}
                inputMode="decimal"
                placeholder="0"
                aria-label="Amount"
                aria-describedby="pay-amount-note"
                onChange={(e) => {
                  guard.change(e.target.value, amount, setAmount);
                  setError(null);
                }}
                onBlur={guard.clear}
              />
              <span className={s.tokenTag}>{token}</span>
            </label>
            <FieldNote className={s.amountNote} id="pay-amount-note">
              {guard.note}
            </FieldNote>
          </div>
          {block.presets.length ? (
            <div className={s.presets} role="group" aria-label="Preset amounts">
              {block.presets.map((p) => (
                <button key={p} type="button" aria-pressed={amount === p} onClick={() => setAmount(p)}>
                  {p}
                </button>
              ))}
            </div>
          ) : null}
          <div className={s.keypad} aria-hidden="true">
            {KEYS.map((k) => (
              <button key={k} type="button" tabIndex={-1} onClick={() => press(k)}>
                {k === "back" ? <Icon name="backspace" size={20} /> : k}
              </button>
            ))}
          </div>
          {block.tokens.length > 1 ? (
            <Segmented<PayToken>
              label="Token"
              value={token}
              onChange={setToken}
              options={block.tokens.map((t) => ({
                value: t,
                label: t === "fUSD" ? "fUSD (test dollars)" : "QOR (test)",
              }))}
            />
          ) : null}
          {block.tip ? (
            <div className={s.presets} role="group" aria-label="Tip">
              {TIPS.map((t) => (
                <button key={t} type="button" aria-pressed={tip === t} onClick={() => setTip(t)}>
                  {t === 0 ? "No tip" : `+${t}%`}
                </button>
              ))}
            </div>
          ) : null}
          <div className={s.noteBox}>
            <TextArea
              label={`Note to ${first} (optional)`}
              value={note}
              maxLength={1000}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What is it for?"
            />
            <LockLine>{noteReaders}</LockLine>
          </div>
          <p className={s.publicLine}>
            <Icon name="eye" size={14} /> The amount and addresses are public on chain.
          </p>
          {error ? <Oops title="Not yet">{error}</Oops> : null}
          {/* Stays in reach on a phone, where the keypad and options push the sheet past the screen. */}
          <div className={s.payBar}>
            <Button type="submit" variant="cord" size="lg" full iconRight="arrow" disabled={!valid}>
              {valid ? `Continue · ${total} ${token}` : "Enter an amount"}
            </Button>
          </div>
        </form>
      ) : null}

      {phase === "method" ? (
        <div className={s.pay}>
          <p className={s.lead}>How do you want to pay?</p>
          <div role="radiogroup" aria-label="Pay with" className={s.stack}>
            <ChoiceCard
              selected={false}
              onSelect={() => {
                if (!hasQorex) return;
                setWantMzk(null);
                void toReview("qorex");
              }}
              title="Pay with QoreX"
              detail={
                hasQorex
                  ? "QoreX shows the payment and signs it with your post-quantum key."
                  : "Install the QoreX extension, or open this page in the QoreX app's browser."
              }
              icon={<Icon name="wallet" />}
              tone="sora"
            />
            <ChoiceCard
              selected={false}
              onSelect={() => chooseWallet("mizuhiki")}
              title="Pay with my Mizuhiki wallet"
              detail={
                self
                  ? "This is your own page."
                  : mzkReady
                    ? "Signed here with your keys. Your note can be read by you too."
                    : acct.status === "locked"
                      ? unlocking
                        ? "Unlocking your wallet. This continues by itself."
                        : wantMzk === "mizuhiki"
                          ? "Type your device passphrase below; this continues once it unlocks."
                          : "Unlock Mizuhiki on this device first."
                      : "Needs a Mizuhiki account on this device."
              }
              icon={<Icon name="key" />}
              tone="sakura"
            />
            {dueToken === "fUSD" ? (
              <ChoiceCard
                selected={false}
                onSelect={() => chooseWallet("swap")}
                title="Pay with QOR"
                detail={
                  self
                    ? "This is your own page."
                    : acct.status === "none"
                      ? "Needs a Mizuhiki account on this device."
                      : acct.status === "locked" && unlocking
                        ? "Unlocking your wallet. This continues by itself."
                        : acct.status === "locked" && wantMzk === "swap"
                          ? "Type your device passphrase below; this continues once it unlocks."
                          : `Swaps your test QOR into the dollars due and pays, in one signed step.${mzkReady ? "" : " Unlock Mizuhiki first."}`
                }
                icon={<Icon name="refresh" />}
                tone="matcha"
              />
            ) : null}
            {exts.map((id) => (
              <ChoiceCard
                key={id}
                selected={ext === id}
                onSelect={() => {
                  setWantMzk(null);
                  setExt(id);
                  if (link?.id === id) void toReview(id, link);
                }}
                title={`Pay with ${EXT_NAMES[id]}`}
                detail={`${EXT_NAMES[id]} signs it. ${
                  dueToken === "fUSD" ? "Swaps QOR into the dollars due if the account has none. " : ""
                }Needs a one-time post-quantum setup.`}
                icon={<Icon name="wallet" />}
                tone="fuji"
              />
            ))}
            <ChoiceCard
              selected={false}
              onSelect={() => {
                setWantMzk(null);
                void toReview("manual");
              }}
              title="Copy address and memo"
              detail="Pay from any QoreChain wallet. This page waits for the payment."
              icon={<Icon name="copy" />}
              tone="butter"
            />
          </div>
          {ext && link?.id !== ext ? (
            <ExtWalletGate
              key={ext}
              id={ext}
              onReady={(l) => {
                setLink(l);
                void toReview(l.id, l);
              }}
            />
          ) : null}
          {acct.status === "locked" && !self ? (
            <form
              className={s.unlock}
              onSubmit={(e) => {
                e.preventDefault();
                void unlockHere();
              }}
            >
              <TextField
                id={PASS_FIELD}
                label="Device passphrase"
                type="password"
                autoComplete="current-password"
                value={pass}
                onChange={(e) => setPass(e.target.value)}
                error={unlockErr ?? undefined}
              />
              <Button type="submit" variant="line" icon="key" disabled={!pass || unlocking} busy={unlocking}>
                {unlocking ? "Unlocking…" : "Unlock my wallet"}
              </Button>
            </form>
          ) : null}
          {error ? <Oops title="Not yet">{error}</Oops> : null}
          {invoice ? null : (
            <Button
              variant="line"
              icon="back"
              onClick={() => {
                setWantMzk(null);
                setPhase("amount");
              }}
            >
              Back
            </Button>
          )}
        </div>
      ) : null}

      {phase === "review" && prepared && method ? (
        <div className={s.pay}>
          <dl className={s.review}>
            <div>
              <dt>Amount</dt>
              <dd>
                {prepared.amount} {prepared.token}
              </dd>
            </div>
            {prepared.tip !== "0" ? (
              <div>
                <dt>Tip</dt>
                <dd>
                  {prepared.tip} {prepared.token}
                </dd>
              </div>
            ) : null}
            <div className={s.reviewTotal}>
              <dt>Total</dt>
              <dd>
                {prepared.total} {prepared.token}
                {method === "swap" || ((method === "keplr" || method === "leap") && (review?.swap?.buy ?? 0n) > 0n) ? (
                  <small>{first} receives exactly this, in fUSD.</small>
                ) : null}
              </dd>
            </div>
            {(method === "swap" || ((method === "keplr" || method === "leap") && (review?.swap?.buy ?? 0n) > 0n)) &&
            review?.swap
              ? swapLines(review.swap).map((l) => (
                  <div key={l.term}>
                    <dt>{l.term}</dt>
                    <dd>
                      {l.value}
                      {l.note ? <small>{l.note}</small> : null}
                    </dd>
                  </div>
                ))
              : null}
            {noFeeToShow ? null : (
              <div>
                <dt>Network fee</dt>
                <dd>
                  {method === "mizuhiki" || method === "swap" || method === "keplr" || method === "leap" ? (
                    review?.fee !== null && review?.fee !== undefined ? (
                      `${fromBaseUnits(review.fee, 6)} QOR`
                    ) : (
                      "Working it out…"
                    )
                  ) : method === "qorex" ? (
                    <>
                      QoreX sets it and shows it when you approve
                      <small>
                        The first payment from a QoreX account may also send QoreX&apos;s one-time key registration,
                        which costs a small network fee of its own.
                      </small>
                    </>
                  ) : (
                    "Your wallet shows it"
                  )}
                </dd>
              </div>
            )}
            <div>
              <dt>To</dt>
              <dd>
                {owner.displayName} @{owner.name}
                <CopyValue value={owner.address} label="Recipient address" />
              </dd>
            </div>
            <div>
              <dt>{method === "manual" ? "Memo (paste exactly)" : "Reference"}</dt>
              <dd>
                <CopyValue
                  value={method === "manual" ? prepared.memo : prepared.ref}
                  label={method === "manual" ? "Memo" : "Reference"}
                />
              </dd>
            </div>
            <div>
              <dt>Note</dt>
              <dd>
                {prepared.note
                  ? `Sealed · ${prepared.note.readers > 1 ? `${first} and you` : `only ${first}`}`
                  : "No note"}
              </dd>
            </div>
          </dl>
          {method === "manual" ? (
            <p className={s.manualHow}>
              Send exactly{" "}
              <b>
                {prepared.total} {prepared.token}
              </b>{" "}
              to the address above with the memo above. Without the memo the payment still arrives, but your note will
              not be linked to it.
            </p>
          ) : null}
          {review?.problem ? <Oops title="Can't pay this way">{review.problem}</Oops> : null}
          {method === "mizuhiki" && review?.swapHint ? (
            <Button variant="line" icon="refresh" onClick={() => void toReview("swap")}>
              Pay with QOR instead
            </Button>
          ) : null}
          <div className={s.row}>
            <Button variant="line" icon="back" onClick={() => setPhase("method")}>
              Back
            </Button>
            {method === "manual" ? (
              <Button variant="cord" size="lg" className={s.grow} icon="check" onClick={() => void startWaiting()}>
                I&apos;ve sent it
              </Button>
            ) : (
              <Button
                variant="cord"
                size="lg"
                className={s.grow}
                icon="coin"
                disabled={
                  !!review?.problem ||
                  ((method === "mizuhiki" || method === "swap" || method === "keplr" || method === "leap") &&
                    (review?.fee === null || review?.fee === undefined))
                }
                onClick={() => void runPay()}
              >
                {(method === "swap" || method === "keplr" || method === "leap") && review?.swap && review.swap.buy > 0n
                  ? "Swap and pay"
                  : "Pay"}{" "}
                {prepared.total} {prepared.token}
              </Button>
            )}
          </div>
        </div>
      ) : null}

      {phase === "sending" ? (
        <SealMoment
          steps={steps}
          progress={steps.filter((x) => x.state === "done").length / Math.max(1, steps.length)}
          note={
            method !== "qorex" ? undefined : qorexSlow && !steps.some((x) => x.state === "done") ? (
              <span role="status">
                Still waiting for QoreX. If it is locked, open QoreX and unlock it, then approve the payment there. If
                nothing happens, reload this page and pay again.
              </span>
            ) : (
              <>
                <span lang="ja">ちょっと待ってね</span> · QoreX is answering
              </>
            )
          }
        />
      ) : null}

      {phase === "waiting" && prepared ? (
        <div className={s.pay} aria-live="polite">
          <div className={s.waitBox}>
            <span className={s.spin} />
            <div>
              <b>
                Waiting for {prepared.total} {prepared.token} with reference {prepared.ref}
              </b>
              <span>
                This page checks QoreChain every few seconds. You can close it; {first} still gets the payment
                {prepared.note ? " and your sealed note" : ""}.
              </span>
              {manualNote ? (
                <span className={s.waitNote} role="status">
                  {manualNote}
                </span>
              ) : null}
            </div>
          </div>
          <CopyValue value={owner.address} label="Recipient address" />
          <CopyValue value={prepared.memo} label="Memo" />
          <Button variant="ghost" onClick={() => setPhase("review")}>
            Back
          </Button>
        </div>
      ) : null}

      {phase === "done" && result && prepared ? (
        <SealDone
          headline={`Paid ${first} ${prepared.total} ${prepared.token}.`}
          onDone={() => {
            reset();
            onClose();
          }}
          onCopy={() => {
            const t = `Mizuhiki payment receipt\nTo: @${owner.name} (${owner.address})\nAmount: ${prepared.total} ${prepared.token}\nReference: ${prepared.ref}\nTransaction: ${result.txHash}\n${explorerTx(result.txHash)}`;
            void navigator.clipboard.writeText(t).then(
              () => toast.show("Receipt copied"),
              () => toast.show("Copy is not allowed here", { tone: "error" }),
            );
          }}
          receipt={
            <Receipt
              title={`Paid ${first}`}
              when={new Date().toLocaleString("en-GB", {
                day: "numeric",
                month: "short",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}
              lines={[
                {
                  term: "Amount",
                  value: receivedText
                    ? `${receivedText} (${prepared.total} ${prepared.token} was asked)`
                    : `${prepared.total} ${prepared.token}`,
                },
                { term: "To", value: `@${owner.name}` },
                ...(result.swapped
                  ? [
                      {
                        term: "Swapped",
                        value: `${fromBaseUnits(BigInt(result.swapped.qor), 6)} QOR → ${fromBaseUnits(BigInt(result.swapped.fusd), 6)} fUSD`,
                      },
                    ]
                  : []),
                { term: "Reference", value: prepared.ref },
                {
                  term: "Note",
                  value: prepared.note
                    ? result.noteDelivered === false
                      ? "Sealed, not stored yet"
                      : `Sealed and stored for ${first}`
                    : "No note",
                },
                { term: "On chain", value: `Block ${result.height}` },
              ]}
              hash={result.txHash}
            />
          }
          extra={
            <div className={s.doneExtra}>
              {block.thanks ? (
                <p className={s.thanks}>
                  “{block.thanks}” · {first}
                </p>
              ) : null}
              {result.noteDelivered === false ? (
                <Oops
                  title="Your payment arrived; the note did not"
                  action={
                    <Button
                      size="sm"
                      variant="line"
                      busy={resending}
                      onClick={() => {
                        const n = prepared.note;
                        if (!n) return;
                        setResending(true);
                        void deliverNote(owner.address, prepared.ref, n.envelope, n.hash)
                          .then(() => {
                            setResult({ ...result, noteDelivered: true });
                            toast.show(`Note stored for ${first}, sealed.`);
                          })
                          .catch(() => toast.show("Still not stored. It is kept on this device.", { tone: "error" }))
                          .finally(() => setResending(false));
                      }}
                    >
                      Send the note again
                    </Button>
                  }
                >
                  It is kept on this device. Its fingerprint is in the payment, so {first} will see it once it arrives.
                </Oops>
              ) : null}
              <div className={s.row}>
                <ButtonLink
                  variant="ghost"
                  icon="link"
                  href={explorerTx(result.txHash)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Transaction
                </ButtonLink>
                <Button
                  variant="ghost"
                  icon="share"
                  onClick={() => {
                    const text = `I paid @${owner.name} ${prepared.total} ${prepared.token} on QoreChain (reference ${prepared.ref}).`;
                    const url = explorerTx(result.txHash);
                    // Web Share where the device has it; otherwise copy the same text and link.
                    if (typeof navigator.share === "function")
                      void navigator.share({ title: "Mizuhiki payment", text, url }).catch(() => undefined);
                    else
                      void navigator.clipboard.writeText(`${text}\n${url}`).then(
                        () => toast.show("Payment link copied"),
                        () => toast.show("Copy is not allowed here", { tone: "error" }),
                      );
                  }}
                >
                  Share
                </Button>
                {onMessage ? (
                  <Button
                    variant="ghost"
                    icon="send"
                    onClick={() => {
                      reset();
                      onMessage();
                    }}
                  >
                    Send a message too
                  </Button>
                ) : null}
              </div>
              {block.redirect ? (
                <ButtonLink variant="line" iconRight="arrow" href={block.redirect} rel="noreferrer">
                  Continue to {new URL(block.redirect).host}
                </ButtonLink>
              ) : null}
            </div>
          }
        />
      ) : null}

      {phase === "failed" && failure ? (
        <SealFailed
          title={
            // The detail says what moved; the title only says where things stand.
            failure.moved === "unknown" ? "Not confirmed yet" : "Not paid"
          }
          detail={failure.message}
          txHash={failure.txHash}
          onClose={() => {
            reset();
            onClose();
          }}
          onRetry={() => setPhase("review")}
          retryLabel="Back to review"
        />
      ) : null}
    </Sheet>
  );
}
