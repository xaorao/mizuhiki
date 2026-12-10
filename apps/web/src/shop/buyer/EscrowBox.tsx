"use client";
/**
 * What the shop escrow holds for an order, read from the contract on both QoreChain nodes, never from our server's
 * word (ARCHITECTURE 8s, W7.4), and the buyer's way to take the money back when the contract allows it: after the
 * delivery time has passed with nothing delivered, or within a guaranteed refund window with the secret this device
 * kept at checkout. Both calls can pay only the buyer's refund address, so they go through Mizuhiki's relay without
 * an account; the buyer can see the result on the explorer either way.
 */
import { useCallback, useEffect, useState } from "react";
import { encodeFunctionData, type Hex } from "viem";
import { Button, Icon, useToast } from "@mizuhiki/ui";
import { formatAmount } from "@mizuhiki/core";
import {
  CONTRACTS,
  depositAddressOpened,
  escrowDepositAddress,
  escrowIdOf,
  escrowTermsFromJson,
  explorerAddress,
  explorerTx,
  openDepositAddress,
  readEscrowEntry,
  relaySubmit,
  shopEscrowAbi,
  type EscrowEntry,
  type EscrowTerms,
} from "@mizuhiki/chain";
import { reportTx, type OrderView } from "../engine";
import { localEscrowsOf } from "./store";
import { when } from "./parts";
import s from "./buyer.module.css";
import { failureText } from "@/lib/failure";

interface Read {
  id: Hex;
  part: "deposit" | "rest";
  depositTx: string;
  entry: EscrowEntry;
  secret: Hex | null;
  /** Paid to the order's one-time deposit address and not in the escrow yet (W8.1): its terms, checked here. */
  pending: EscrowTerms | null;
  /** That address was opened and sent the money back to the buyer instead (too late or too little). */
  returned: boolean;
}

const at = (secs: bigint) => when(new Date(Number(secs) * 1000).toISOString());

/** The entries of an order's escrow payments: the server's list and this device's own, each read from the chain. */
export function EscrowBox({ o, onChange }: { o: OrderView; onChange?: () => void }) {
  const toast = useToast();
  const [reads, setReads] = useState<Read[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const mine = localEscrowsOf(o.ref);
  const listed = (o.escrow ?? []).filter((e) => e.counts);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      const out: Read[] = [];
      for (const e of listed) {
        const entry = await readEscrowEntry(e.entryId as Hex);
        const local = mine.find((m) => m.entryId.toLowerCase() === e.entryId.toLowerCase());
        // The server's terms count only if they give exactly this entry: then the address they fix is the one paid.
        const terms = e.terms ? escrowTermsFromJson(e.terms) : null;
        const pending =
          entry.status === "none" && terms && escrowIdOf(terms).toLowerCase() === e.entryId.toLowerCase()
            ? terms
            : null;
        if (entry.status === "none" && !pending) continue;
        const returned = pending ? await depositAddressOpened(pending) : false;
        out.push({
          id: e.entryId as Hex,
          part: e.part,
          depositTx: e.txHash,
          entry,
          secret: (local?.secret as Hex | undefined) ?? null,
          pending,
          returned,
        });
      }
      setReads(out);
    } catch (e) {
      setFailed(failureText(e, "The escrow could not be read from QoreChain just now."));
    }
    // `listed` and `mine` change identity each render; what they hold is keyed by the order and its escrow list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.ref, JSON.stringify(o.escrow ?? [])]);

  useEffect(() => {
    void load();
  }, [load]);

  if (listed.length === 0) return null;
  if (failed)
    return (
      <div className={[s.card, s.refundNote].join(" ")}>
        <p className={s.fine}>{failed}</p>
        <Button size="sm" variant="line" onClick={() => void load()}>
          Try again
        </Button>
      </div>
    );
  if (!reads) return <div className={[s.card, s.refundNote].join(" ")}>Reading the escrow from QoreChain…</div>;

  const now = BigInt(Math.floor(Date.now() / 1000));
  const moveIn = async (r: Read) => {
    if (!r.pending) return;
    setBusy(r.id);
    try {
      await openDepositAddress(r.pending);
      await reportTx(o.ref, r.depositTx, r.pending).catch(() => undefined);
      toast.show("It is in the escrow now.");
      await load();
      onChange?.();
    } catch (e) {
      toast.show(failureText(e, "It could not be moved just now. It stays at its address; try again."), {
        tone: "error",
      });
    } finally {
      setBusy(null);
    }
  };
  const takeBack = async (r: Read, how: "refundUndelivered" | "claimRefund") => {
    setBusy(r.id);
    try {
      const data =
        how === "claimRefund" && r.secret
          ? encodeFunctionData({ abi: shopEscrowAbi, functionName: "claimRefund", args: [r.id, r.secret] })
          : encodeFunctionData({ abi: shopEscrowAbi, functionName: "refundUndelivered", args: [r.id] });
      await relaySubmit(null, { to: CONTRACTS.shopEscrow, data });
      await reportTx(o.ref, r.depositTx).catch(() => undefined);
      toast.show("The contract sent your money back.");
      await load();
      onChange?.();
    } catch (e) {
      toast.show(failureText(e, "The contract did not send it back. Nothing moved."), { tone: "error" });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={[s.card, s.refundNote].join(" ")}>
      {reads.map((r) => {
        if (r.pending && r.returned) {
          return (
            <div key={r.id} className={s.escrowRow} data-testid="escrow-entry" data-status="returned">
              <p>
                <Icon name="undo" size={18} />
                <span>
                  <b>{formatAmount(r.pending.amount, "QOR")} was not held: it was sent back to you.</b> The order&apos;s
                  one-time address could not put it in the escrow (it arrived late or short), so it returned everything
                  that reached it.
                </span>
              </p>
              <p className={s.fine}>
                <a href={explorerAddress(escrowDepositAddress(r.pending))} target="_blank" rel="noreferrer">
                  The one-time address
                </a>
              </p>
            </div>
          );
        }
        if (r.pending) {
          const t = r.pending;
          return (
            <div key={r.id} className={s.escrowRow} data-testid="escrow-entry" data-status="pending">
              <p>
                <Icon name="lock" size={18} />
                <span>
                  <b>
                    {formatAmount(t.amount, "QOR")} paid to this order&apos;s one-time escrow address
                    {r.part === "rest" ? " (the rest of the commission)" : ""}.
                  </b>{" "}
                  It moves into the escrow within a few minutes. That address can only put it in the escrow for this
                  order or send it back to you.
                </span>
              </p>
              <p className={s.fine}>
                <a href={explorerTx(r.depositTx)} target="_blank" rel="noreferrer">
                  The payment
                </a>{" "}
                ·{" "}
                <a href={explorerAddress(escrowDepositAddress(t))} target="_blank" rel="noreferrer">
                  The one-time address
                </a>
              </p>
              <Button variant="line" icon="lock" busy={busy === r.id} onClick={() => void moveIn(r)}>
                Move it in now
              </Button>
            </div>
          );
        }
        const e = r.entry;
        const token = e.token.toLowerCase() === CONTRACTS.stableToken.toLowerCase() ? "fUSD" : "QOR";
        const amount = formatAmount(e.held > 0n ? e.held : e.refunded, token);
        const guaranteed = e.refundUntil > 0n && now <= e.refundUntil && r.secret !== null;
        const late = e.status === "held" && now > e.deliverBy;
        return (
          <div key={r.id} className={s.escrowRow} data-testid="escrow-entry" data-status={e.status}>
            <p>
              <Icon name="lock" size={18} />
              <span>
                <b>
                  {e.status === "held"
                    ? `${amount} held by the contract`
                    : e.status === "delivered"
                      ? `Delivered ${at(e.deliveredAt)}`
                      : e.status === "released"
                        ? `Paid to the seller`
                        : `${formatAmount(e.refunded, token)} sent back to you`}
                  {r.part === "rest" ? " (the rest of the commission)" : ""}.
                </b>
                {e.status === "held"
                  ? late
                    ? ` Nothing was delivered by ${at(e.deliverBy)}, so you can take it all back.`
                    : ` The seller is paid once the delivery is recorded. If nothing is delivered by ${at(e.deliverBy)}, you can take it all back.`
                  : e.status === "delivered"
                    ? e.refundUntil > 0n && now <= e.refundUntil
                      ? ` The seller is paid after ${at(e.refundUntil)}; until then you can take it back, no questions asked.`
                      : " The seller is being paid."
                    : e.status === "refunded" && token === "fUSD"
                      ? " It comes back as fUSD's other form: payments use it on their own, and Settings › Wallet moves it to your balance."
                      : ""}
              </span>
            </p>
            <p className={s.fine}>
              <a href={explorerTx(r.depositTx)} target="_blank" rel="noreferrer">
                The payment
              </a>{" "}
              ·{" "}
              <a href={explorerAddress(CONTRACTS.shopEscrow)} target="_blank" rel="noreferrer">
                The escrow contract
              </a>
            </p>
            {late || (guaranteed && (e.status === "held" || e.status === "delivered")) ? (
              <Button
                variant="line"
                icon="undo"
                busy={busy === r.id}
                onClick={() => void takeBack(r, late ? "refundUndelivered" : "claimRefund")}
              >
                Get my money back
              </Button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
