"use client";
/**
 * Check it yourself (/judge): three things a visitor can do with no wallet and no account, each on the product's own
 * code and the live QoreChain test network. 1) Send Aria a sealed message and read the bytes our server stored.
 * 2) Make our server lie about her page and card, and watch the visitor's own checks refuse it. 3) Use a published
 * stolen classical key against the chain. Every part says whether it runs in the browser or calls the chain or our API.
 */
import { useCallback, useState } from "react";
import Link from "next/link";
import { Kicker, LockLine, Musubi, Skeleton, Wordmark } from "@mizuhiki/ui";
import { SiteFooter } from "@/site/SiteFooter";
import { api } from "@/lib/api";
import { SendSection } from "./SendSection";
import { LieSection } from "./LieSection";
import { ThiefSection } from "./ThiefSection";
import { useRead } from "./hooks";
import { Unreachable } from "./parts";
import type { Served } from "./lies";
import s from "./judge.module.css";

const OTHER = "rohan.law";

/** The real answers our API gives for the demo page and for the other account whose card the lie borrows. */
async function loadServed(): Promise<{ aria: Served; other: Served | null }> {
  const [aria, other] = await Promise.all([
    api.get<Served>("/pages/aria"),
    api.get<Served>(`/pages/${OTHER}`).catch(() => null),
  ]);
  return { aria, other };
}

export function Judge() {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((x) => x + 1), []);
  const served = useRead(loadServed, attempt);
  return (
    <div className={s.shell}>
      <header className={s.bar}>
        <Wordmark size={20} href="/" />
        <nav aria-label="Proof">
          <Link href="/onchain">Proof on QoreChain</Link>
          <Link href="/tour">Product tour</Link>
          <Link href="/proof">Check a document</Link>
        </nav>
      </header>
      <main className={s.main}>
        <div className={s.hero}>
          <span className={s.heroMm}>
            <Musubi face="normal" size={96} bob />
          </span>
          <Kicker>たしかめる</Kicker>
          <h1>Check it yourself</h1>
          <p className={s.lead}>
            No wallet, no account, nothing to install. Three things to try, each on the product&apos;s own code and the
            live QoreChain test network. Every part says whether it runs in your browser or calls the chain or our
            server.
          </p>
          <ul className={s.jump} aria-label="On this page">
            <li>
              <a href="#send">1. Send Aria a message</a>
            </li>
            <li>
              <a href="#lie">2. Make our server lie</a>
            </li>
            <li>
              <a href="#thief">3. Be the thief</a>
            </li>
          </ul>
          <LockLine>Testnet: no real money is involved.</LockLine>
        </div>

        {served.s === "loading" ? (
          <Skeleton lines={6} height={320} />
        ) : served.s === "offline" ? (
          <Unreachable what="Mizuhiki or QoreChain" onRetry={retry} />
        ) : served.s === "failed" ? (
          <p className={s.bad}>{served.why}</p>
        ) : (
          <>
            <SendSection aria={served.v.aria} attempt={attempt} retry={retry} />
            <LieSection aria={served.v.aria} other={served.v.other} attempt={attempt} retry={retry} />
          </>
        )}
        <ThiefSection attempt={attempt} retry={retry} />
      </main>
      <SiteFooter />
    </div>
  );
}
