"use client";
/**
 * Check it yourself (/judge): things a visitor can do with no wallet and no account, each on the product's own code
 * and the live QoreChain test network. 1) Send Aria a sealed message and read the bytes our server stored. 2) Make our
 * server lie about her page and card, and watch the visitor's own checks refuse it. 3) Use a published stolen
 * classical key against the chain. 4) Change one byte of a sealed item, use the wrong key, replay it. 5) Remove a room
 * member and see the next message stay closed to them, run here and as recorded on testnet. 6) The five judging
 * criteria and where to check each. Every part says whether it runs in the browser or calls the chain or our API.
 */
import { useCallback, useState } from "react";
import Link from "next/link";
import { Kicker, LockLine, Musubi, Skeleton, Wordmark } from "@mizuhiki/ui";
import { SiteFooter } from "@/site/SiteFooter";
import { api } from "@/lib/api";
import { SendSection } from "./SendSection";
import { LieSection } from "./LieSection";
import { ThiefSection } from "./ThiefSection";
import { TamperSection } from "./TamperSection";
import { RoomsSection } from "./RoomsSection";
import { CriteriaSection } from "./CriteriaSection";
import { ChainStrip } from "./ChainStrip";
import { JumpNav, focusPart } from "./JumpNav";
import { useRead } from "./hooks";
import { Unreachable } from "./parts";
import type { Served } from "./lies";
import s from "./judge.module.css";

const OTHER = "rohan.law";

/** The parts of the page in order, with what each shows and about how long it takes (measured, see the e2e test). */
const STEPS = [
  {
    id: "send",
    title: "1. Send Aria a message",
    what: "A real sealed send, and the bytes our server kept.",
    time: "about 30 s",
  },
  {
    id: "lie",
    title: "2. Make our server lie",
    what: "Five lies about her page and card; your browser refuses each.",
    time: "about 1 min",
  },
  {
    id: "thief",
    title: "3. Be the thief",
    what: "A published stolen key, used against QoreChain.",
    time: "about 1 min",
  },
  {
    id: "tamper",
    title: "4. Change one byte",
    what: "One byte, a wrong key, a replay: refused, with QoreSeal's own error.",
    time: "about 1 min",
  },
  {
    id: "rooms",
    title: "5. Remove a member",
    what: "The next message stays closed to the person removed.",
    time: "about 1 min",
  },
  { id: "criteria", title: "6. The five criteria", what: "Where to check each, and the honest limit.", time: "30 s" },
] as const;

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
  // The text of the last message sealed to Aria in part 1: part 4 can seal the same words for its own readers.
  const [sentText, setSentText] = useState<string | null>(null);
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
      <JumpNav steps={STEPS} />
      <main className={s.main}>
        <div className={s.heroGrid}>
          <div className={s.hero}>
            <span className={s.heroMm}>
              <Musubi face="normal" size={96} bob />
            </span>
            <Kicker>たしかめる</Kicker>
            <h1>Check it yourself</h1>
            <p className={s.lead}>
              No wallet, no account, nothing to install. Five things to try, each on the product&apos;s own code and the
              live QoreChain test network, and then the five judging criteria with where to check each. Every part says
              whether it runs in your browser or calls the chain or our server.
            </p>
            <ol className={s.steps2} aria-label="On this page">
              {STEPS.map((st) => (
                <li key={st.id}>
                  <a href={`#${st.id}`} onClick={() => focusPart(st.id)}>
                    {st.title}
                  </a>
                  <span className={s.time}>{st.time}</span>
                  <span className={s.what}>{st.what}</span>
                </li>
              ))}
            </ol>
            <LockLine>Testnet: no real money is involved.</LockLine>
          </div>
          <ChainStrip attempt={attempt} retry={retry} />
        </div>

        {/* Until parts 1 and 2 can be shown, their places still exist, so a jump to either lands where it will appear. */}
        {served.s === "loading" ? (
          <div id="send" className={s.holding}>
            <Skeleton lines={6} height={320} />
            <span id="lie" />
          </div>
        ) : served.s === "offline" ? (
          <div id="send" className={s.holding}>
            <Unreachable what="Mizuhiki or QoreChain" onRetry={retry} />
            <span id="lie" />
          </div>
        ) : served.s === "failed" ? (
          <div id="send" className={s.holding}>
            <p className={s.bad}>{served.why}</p>
            <span id="lie" />
          </div>
        ) : (
          <>
            <SendSection aria={served.v.aria} attempt={attempt} retry={retry} onSent={setSentText} />
            <LieSection aria={served.v.aria} other={served.v.other} attempt={attempt} retry={retry} />
          </>
        )}
        <ThiefSection attempt={attempt} retry={retry} />
        <TamperSection fromPart1={sentText} />
        <RoomsSection attempt={attempt} retry={retry} />
        <CriteriaSection />
      </main>
      <SiteFooter />
    </div>
  );
}
