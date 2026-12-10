"use client";
/**
 * The payer's invoice page (spec 5.6). The key is in the link's fragment, which
 * browsers never send to a server. This page checks the owner's signature over
 * the sealed invoice against the owner's ML-DSA key on QoreChain, opens the
 * invoice here, then offers Pay with amount and reference locked. Paid comes
 * from the chain.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, ButtonLink, Icon, Musubi, Oops, Skeleton, StatusChip, Wordmark } from "@mizuhiki/ui";
import { verifyRecord, type Block, type Signed } from "@mizuhiki/core";
import { DENOMS, explorerTx, isNodesDisagree, isUnreachable, pqKeyOnChain } from "@mizuhiki/chain";
import { api, ApiFailure } from "@/lib/api";
import { pollWhileVisible } from "@/lib/visiblePoll";
import { PaySheet } from "@/public/PaySheet";
import { followInvoice } from "./follow";
import { InvoiceView } from "./InvoiceView";
import { numberLabel, openWithLink, paidUnits, parseFragment, statusOf, totals, type InvoiceDoc } from "./model";
import s from "./invoices.module.css";

interface Served {
  id: string;
  owner: string;
  ownerName: string | null;
  envelope: string;
  sig: Signed<{ id: string; envelope: string }>;
  state: "sent" | "cancelled";
  sentAt: string | null;
  payments: { txHash: string; from: string; denom: string; amount: string; at: string }[];
}

/** How often an open invoice page asks whether it was paid or cancelled; it asks only while the page is visible. */
export const FOLLOW_MS = 8_000;

type Load =
  { s: "loading" } | { s: "error"; title: string; detail: string } | { s: "ok"; served: Served; doc: InvoiceDoc };

export function InvoicePublic({ id }: { id: string }) {
  const [load, setLoad] = useState<Load>({ s: "loading" });
  const [paying, setPaying] = useState(false);
  const [justPaid, setJustPaid] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      const frag = parseFragment(window.location.hash);
      if (!frag) {
        setLoad({
          s: "error",
          title: "This link is missing its key",
          detail:
            "Invoice links carry their key after the # sign. Ask the sender for the full link. Nothing was opened.",
        });
        return;
      }
      try {
        const served = await api.get<Served>(`/invoices/${id}`);
        // Check the owner's signature against their key on chain before trusting anything.
        const pq = await pqKeyOnChain(served.owner);
        if (!pq.registered || !pq.publicKey || !pq.possessionProven) throw new Error("sig");
        const body = verifyRecord(served.sig, { kind: "invoice", signer: served.owner, pqPublicKey: pq.publicKey });
        if (body.id !== id || body.envelope !== served.envelope) throw new Error("sig");
        const env = await api.blob(served.envelope);
        const { sha256Hex } = await import("@mizuhiki/core");
        if (sha256Hex(env) !== served.envelope) throw new Error("sig");
        const doc = openWithLink(id, frag.number, frag.seed, env);
        // The money goes to whoever signed it; an invoice naming someone else is refused.
        if (doc.from.address !== served.owner) throw new Error("sig");
        setLoad({ s: "ok", served, doc });
        void api.post(`/invoices/${id}/viewed`, {}).catch(() => undefined);
      } catch (e) {
        if (e instanceof ApiFailure && e.status === 404)
          setLoad({
            s: "error",
            title: "There is no invoice at this link",
            detail: "Check the link with the sender. Nothing was opened.",
          });
        else if (isNodesDisagree(e) || isUnreachable(e))
          setLoad({
            s: "error",
            title: "This invoice could not be checked just now",
            detail:
              "QoreChain's nodes could not confirm its sender's key, so it was not opened. Reload in a minute. Nothing was paid.",
          });
        else if ((e as Error).message === "sig")
          setLoad({
            s: "error",
            title: "This invoice could not be verified",
            detail: "It does not match its sender's key on QoreChain, so do not pay it. Nothing was opened.",
          });
        else
          setLoad({
            s: "error",
            title: "This invoice could not be opened",
            detail: "The link's key does not open it, or the network could not be reached. Nothing was paid.",
          });
      }
    })();
  }, [id]);

  const view = useMemo(() => {
    if (load.s !== "ok") return null;
    const payments =
      justPaid && !load.served.payments.some((p) => p.txHash === justPaid)
        ? [
            ...load.served.payments,
            {
              txHash: justPaid,
              from: "",
              denom: DENOMS[load.doc.token].denom,
              // What was just paid is what was still due, not the whole invoice.
              amount: (totals(load.doc).total - paidUnits(load.doc, load.served.payments)).toString(),
              at: new Date().toISOString(),
            },
          ]
        : load.served.payments;
    const status = statusOf(load.doc, {
      state: load.served.state,
      payments,
      recordedPaidAt: null,
      sentAt: load.served.sentAt,
    });
    return { status, payments, total: totals(load.doc).total, paid: paidUnits(load.doc, payments) };
  }, [load, justPaid]);

  // The page follows the invoice while it is open: a reader who left the link open sees "Paid" (and loses the Pay
  // button) when QoreChain confirms the payment, not only after a reload. It stops once the invoice is paid or
  // cancelled, and it waits while the pay sheet is open (the sheet reads the invoice again itself before it sends).
  const following = load.s === "ok" && !paying && load.served.state !== "cancelled" && view?.status !== "paid";
  const sheetWasOpen = useRef(false);
  useEffect(() => {
    if (!following) {
      if (paying) sheetWasOpen.current = true;
      return;
    }
    const comeBack = sheetWasOpen.current;
    sheetWasOpen.current = false;
    return pollWhileVisible(
      async () => {
        const fresh = await api.get<Served>(`/invoices/${id}`);
        setLoad((cur) => {
          if (cur.s !== "ok") return cur;
          const next = followInvoice(cur.served, fresh);
          return next ? { ...cur, served: next } : cur;
        });
      },
      FOLLOW_MS,
      { immediate: comeBack },
    );
  }, [following, paying, id]);

  return (
    <div className={s.payerStage}>
      <header className={s.payerBar}>
        <Wordmark size={22} href="/" />
      </header>
      <main className={s.payerMain}>
        {load.s === "loading" ? (
          <div className={s.paper}>
            <p className={s.kicker}>Checking the sender&apos;s key on QoreChain and opening the invoice here…</p>
            <Skeleton lines={6} />
          </div>
        ) : load.s === "error" ? (
          <div className={s.paper}>
            <Musubi face="worried" size={110} />
            <h1 className={s.errTitle}>{load.title}</h1>
            <p className={s.muted}>{load.detail}</p>
            <ButtonLink href="/" variant="ghost">
              What is Mizuhiki?
            </ButtonLink>
          </div>
        ) : (
          <>
            <p className={s.warnLine}>
              <Icon name="link" size={15} /> Anyone with this link can read this invoice. It was opened on this device;
              Mizuhiki cannot read it.
            </p>
            <p className={s.verified}>
              <Icon name="shield" size={14} /> This invoice really is from{" "}
              {load.served.ownerName ? `@${load.served.ownerName}` : "its sender"}, checked on QoreChain just now
            </p>
            <InvoiceView doc={load.doc} status={view?.status} sentAt={load.served.sentAt} />
            {load.served.state === "cancelled" ? (
              <Oops title="This invoice was cancelled">The sender cancelled it. Do not pay it.</Oops>
            ) : view?.status === "paid" ? (
              <div className={s.paidBox} role="status">
                <StatusChip status="ok">Paid on QoreChain</StatusChip>
                {view.payments.map((p) => (
                  <a key={p.txHash} href={explorerTx(p.txHash)} target="_blank" rel="noreferrer" className={s.mono}>
                    {p.txHash.slice(0, 18)}… <Icon name="link" size={13} />
                  </a>
                ))}
              </div>
            ) : (
              <Button variant="cord" size="lg" full icon="coin" onClick={() => setPaying(true)}>
                Pay {numberLabel(load.doc.number)}
              </Button>
            )}
          </>
        )}
      </main>
      {load.s === "ok" ? (
        <PaySheet
          open={paying}
          onClose={() => setPaying(false)}
          block={invoiceBlock(load.doc)}
          owner={{
            name: load.served.ownerName ?? "",
            displayName: load.doc.from.business || load.doc.from.displayName,
            address: load.served.owner,
            card: null,
          }}
          invoice={{
            id,
            number: load.doc.number,
            total: totals(load.doc).total - (view?.paid ?? 0n),
            token: load.doc.token,
            recheck: async () => {
              const now = await api.get<Served>(`/invoices/${id}`);
              const st = statusOf(load.doc, {
                state: now.state,
                payments: now.payments,
                recordedPaidAt: null,
                sentAt: now.sentAt,
              });
              if (st === "cancelled")
                return { open: false, why: "This invoice was cancelled by its sender. Nothing was sent." };
              if (st === "paid" || st === "recorded")
                return { open: false, why: "This invoice is already paid. Nothing was sent." };
              if (st === "draft") return { open: false, why: "This invoice is not sent yet. Nothing was sent." };
              return { open: true, due: totals(load.doc).total - paidUnits(load.doc, now.payments) };
            },
          }}
          onPaid={(r) => setJustPaid(r.txHash)}
        />
      ) : null}
    </div>
  );
}

/** The pay settings an invoice implies: its one token, nothing else to choose. */
function invoiceBlock(doc: InvoiceDoc): Extract<Block, { type: "pay" }> {
  return {
    id: `inv-${doc.id}`,
    type: "pay",
    on: true,
    archived: false,
    title: `Invoice ${numberLabel(doc.number)}`,
    subtitle: "",
    tokens: [doc.token],
    presets: [],
    tip: false,
    thanks: "",
  };
}
