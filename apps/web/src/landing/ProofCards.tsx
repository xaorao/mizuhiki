"use client";
/**
 * Proof (spec 5.1 section 12): real transactions of the demo account @aria
 * and a CapsuleVault check-in on the QoreChain test network. Each card reads
 * its transaction from QoreChain in the visitor's browser (block, result) and
 * links to the explorer; the text never claims more than the chain shows.
 */
import { useEffect, useState } from "react";
import { chainRest, explorerTx } from "@mizuhiki/chain";
import { Icon } from "@mizuhiki/ui";
import s from "./landing.module.css";
import proofs from "../../public/evidence/proof-transactions.json";

interface Proof {
  label: string;
  title: string;
  detail: string;
  hash: string;
  /** How the transaction carries its post-quantum proof: see "kinds" in the record. */
  kind: string;
}

/** Served as /evidence/proof-transactions.json; `pnpm verify` checks the same list. */
export const PROOFS: Proof[] = proofs.transactions;

type Live =
  { state: "loading" } | { state: "ok"; height: string; time: string } | { state: "failed" } | { state: "offline" };

function useTx(hash: string): Live {
  const [live, setLive] = useState<Live>({ state: "loading" });
  useEffect(() => {
    const ctl = new AbortController();
    fetch(`${chainRest()}/cosmos/tx/v1beta1/txs/${hash}`, { signal: ctl.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const j = (await r.json()) as { tx_response?: { height: string; code: number; timestamp: string } };
        const t = j.tx_response;
        if (!t) throw new Error("missing");
        setLive(t.code === 0 ? { state: "ok", height: t.height, time: t.timestamp } : { state: "failed" });
      })
      .catch(() => {
        if (!ctl.signal.aborted) setLive({ state: "offline" });
      });
    return () => ctl.abort();
  }, [hash]);
  return live;
}

function Card({ p }: { p: Proof }) {
  const live = useTx(p.hash);
  return (
    <a className={s.pf2} href={explorerTx(p.hash)} target="_blank" rel="noreferrer">
      <small>{p.label}</small>
      <b>{p.title}</b>
      <span className={s.pfDetail}>{p.detail}</span>
      <span className={s.pfLive} data-state={live.state}>
        {live.state === "loading" ? (
          "Reading QoreChain…"
        ) : live.state === "ok" ? (
          <>
            <Icon name="check" size={14} />
            <span>Confirmed in block {Number(live.height).toLocaleString("en-US")}</span>
          </>
        ) : live.state === "failed" ? (
          "QoreChain reports this transaction failed"
        ) : (
          "Could not reach QoreChain just now. Open it on the explorer."
        )}
      </span>
      <code>
        <span>tx {p.hash.slice(0, 16)}…</span> <Icon name="share" size={12} />
      </code>
    </a>
  );
}

export function ProofCards() {
  return (
    <div className={s.proof}>
      {PROOFS.map((p) => (
        <Card key={p.hash} p={p} />
      ))}
    </div>
  );
}
