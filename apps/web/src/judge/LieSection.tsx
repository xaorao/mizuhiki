"use client";
/**
 * Section 2: make our server lie. The browser changes a copy of the real answer for @aria and runs the visitor's own
 * checks on it (lies.ts), showing what QoreChain holds beside what the server sent, and that nothing was sealed.
 */
import { useCallback, useState } from "react";
import { Button, Icon, Skeleton, StatusChip } from "@mizuhiki/ui";
import { explorerAddress, isNodesDisagree, isUnreachable } from "@mizuhiki/chain";
import { API_URL } from "@/lib/api";
import { useRead } from "./hooks";
import { CurlRow, ResultFold, Section, Unreachable, useFold } from "./parts";
import {
  LIES,
  fingerprintOf,
  readChain,
  refused,
  runLie,
  tamper,
  type ChainView,
  type LieId,
  type LieInfo,
  type LieResult,
  type Served,
  type Step,
} from "./lies";
import s from "./judge.module.css";

const NAME = "aria";
const OTHER = "rohan.law";
const short = (a: string, head = 12, tail = 8) =>
  a.length > head + tail + 1 ? `${a.slice(0, head)}…${a.slice(-tail)}` : a;

type Run = { s: "busy" } | { s: "done"; r: LieResult } | { s: "error"; why: string };

/** A refusal is what a lie must get; the control must get through. */
function asHoped(id: LieId, r: LieResult): boolean {
  return id === "honest" ? !refused(r) : refused(r);
}

/**
 * One check's line. A lie is refused when any step refuses it: the other steps may rightly pass, because a lie often
 * changes one thing only (the card, say, and not the page). A step that passes is marked wrong only when nothing
 * refused the lie at all, and for the control only a refusal is wrong.
 */
function StepLine({ title, step, lie, lieRefused }: { title: string; step: Step; lie: boolean; lieRefused: boolean }) {
  return (
    <li>
      <span>
        <b>{title}</b>
      </span>
      {step.state === "skipped" ? (
        <>
          <StatusChip status="neutral">Not reached</StatusChip>
          <span className={s.why}>{step.note}</span>
        </>
      ) : step.state === "passed" ? (
        <>
          {!lie ? (
            <StatusChip status="ok">Accepted</StatusChip>
          ) : lieRefused ? (
            <StatusChip status="info">Passed: this part of the answer was honest</StatusChip>
          ) : (
            <StatusChip status="danger">Accepted: it should have been refused</StatusChip>
          )}
          <span>{step.note}</span>
        </>
      ) : (
        <>
          <StatusChip status={lie ? "ok" : "danger"}>
            {lie ? "Refused" : "Refused: the real answer should pass"}
          </StatusChip>
          <span>{step.message}</span>
          {step.why ? <span className={s.why}>QoreSeal says: {step.why}.</span> : null}
        </>
      )}
    </li>
  );
}

/** The verdict on one lie, in words, and whether it is the one a lie must get. */
function verdictOf(info: LieInfo, r: LieResult): { ok: boolean; text: string } {
  const ok = asHoped(info.id, r);
  const lie = info.id !== "honest";
  return {
    ok,
    text: ok
      ? lie
        ? "Your browser refused the lie"
        : "The real answer passes"
      : lie
        ? "NOT REFUSED: this would be a bug"
        : "The real answer was refused",
  };
}

function Result({ info, r }: { info: LieInfo; r: LieResult }) {
  const { ok, text } = verdictOf(info, r);
  const lie = info.id !== "honest";
  return (
    <div className={s.result} aria-live="polite" data-testid={`result-${info.id}`}>
      <p className={s.changed}>
        <b>What was changed.</b> {r.changed}
      </p>
      <ul className={s.compare} aria-label="What QoreChain says, and what the server sent">
        <li className={s.head}>
          <span />
          <span>QoreChain says</span>
          <span>Our server sent</span>
        </li>
        {r.rows.map((row) => (
          <li key={row.label}>
            <span className={s.label}>{row.label}</span>
            <span className={s.cell}>
              <span className={s.sub}>QoreChain says</span>
              <span>{row.chain}</span>
            </span>
            <span className={s.cell}>
              <span className={s.sub}>Our server sent</span>
              <span>{row.server}</span>
              <span className={s.matchChip}>
                <StatusChip status={row.match ? "ok" : "danger"}>{row.match ? "Matches" : "Differs"}</StatusChip>
              </span>
            </span>
          </li>
        ))}
      </ul>
      <ul className={s.verdicts}>
        <StepLine
          title="The page check, which every public page runs"
          step={r.page}
          lie={lie}
          lieRefused={refused(r)}
        />
        <StepLine
          title="The sealing-card check, the first step of every send"
          step={r.seal}
          lie={lie}
          lieRefused={refused(r)}
        />
      </ul>
      <p className={s.nothing} data-testid={`nothing-${info.id}`}>
        <Icon name="lock" size={16} />
        <span>
          {lie ? "Nothing was sealed." : "Nothing was sealed or sent."}{" "}
          {r.uploads === null
            ? "This browser does not report requests, so the number of uploads during this check is not shown."
            : `Requests to our server that would store anything during this check: ${r.uploads}.`}
        </span>
      </p>
      <StatusChip status={ok ? "ok" : "danger"}>{text}</StatusChip>
    </div>
  );
}

function ChainSays({ v }: { v: ChainView }) {
  return (
    <div className={[s.panel, s.chainSays].join(" ")} data-testid="chain-says">
      <h3>What QoreChain says about @{NAME}</h3>
      {v.owner ? (
        <dl className={s.facts}>
          <div>
            <dt>Holds the name</dt>
            <dd>
              <a className={s.link} href={explorerAddress(v.owner)} target="_blank" rel="noreferrer">
                <code>{short(v.owner)}</code> <Icon name="share" size={12} />
              </a>
            </dd>
          </div>
          <div>
            <dt>Signing key, ML-DSA-87</dt>
            <dd>
              <code>{v.pq.publicKey ? fingerprintOf(v.pq.publicKey) : "none"}</code>
              {v.pq.possessionProven ? ", possession proven" : ""}
            </dd>
          </div>
          <div>
            <dt>Sealing key, ML-KEM-1024</dt>
            <dd>
              <code>{v.kem.publicKey ? fingerprintOf(v.kem.publicKey) : "none"}</code>
            </dd>
          </div>
          <div>
            <dt>Read</dt>
            <dd>
              {v.check.nodes === 2 ? "on both QoreChain nodes" : "on one node"}, block{" "}
              {v.check.height.toLocaleString("en-US")}
            </dd>
          </div>
        </dl>
      ) : (
        <p className={s.bad}>QoreChain says nobody holds @{NAME} right now.</p>
      )}
    </div>
  );
}

export function LieSection({
  aria,
  other,
  attempt,
  retry,
}: {
  aria: Served;
  other: Served | null;
  attempt: number;
  retry: () => void;
}) {
  const read = useCallback(() => readChain(NAME), []);
  const chain = useRead(read, attempt);
  const [runs, setRuns] = useState<Partial<Record<LieId, Run>>>({});
  const [busy, setBusy] = useState(false);
  // The lie just run is open; the results of the others fold to a line.
  const fold = useFold<LieId>();

  const run = async (id: LieId, card: Element | null) => {
    if (chain.s !== "ok") return;
    setBusy(true);
    fold.only(id, card);
    setRuns((x) => ({ ...x, [id]: { s: "busy" } }));
    try {
      const tampered = tamper(id, aria, other ?? aria, OTHER);
      const r = await runLie({ id, name: NAME, tampered, chain: chain.v, apiBase: API_URL });
      setRuns((x) => ({ ...x, [id]: { s: "done", r } }));
    } catch (e) {
      const why = isUnreachable(e)
        ? "QoreChain could not be reached just now. Nothing was decided. Try again."
        : isNodesDisagree(e)
          ? "QoreChain's two nodes disagree right now, so this check refuses to decide. Try again."
          : (e as Error).message || "The check could not run.";
      setRuns((x) => ({ ...x, [id]: { s: "error", why } }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      id="lie"
      jp="うそ"
      title="Make our server lie"
      lead={
        <>
          Our server hands your browser a page and a sealing card, and your browser does not take its word for either:
          it checks the owner, the page&apos;s ML-DSA-87 signature and the sealing key against QoreChain. Here it takes
          the real answer for @{NAME}, changes a copy the way a dishonest server could, and runs those same checks on
          the copy. Nothing on our server changes.
        </>
      }
      where={["browser", "chain", "api"]}
    >
      {chain.s === "loading" ? (
        <Skeleton lines={4} height={150} />
      ) : chain.s === "offline" ? (
        <Unreachable what="QoreChain" onRetry={retry} />
      ) : chain.s === "failed" ? (
        <p className={s.bad}>{chain.why}</p>
      ) : (
        <ChainSays v={chain.v} />
      )}
      <ol className={s.lies} aria-label="Lies to try">
        {LIES.map((info, i) => {
          const run1 = runs[info.id];
          const missing = info.id === "otherCard" && !other?.card;
          return (
            <li key={info.id} className={[s.panel, s.lie].join(" ")}>
              <div className={s.lieHead}>
                <div>
                  <h3>
                    {i + 1}. {info.title}
                  </h3>
                  <p>{info.why}</p>
                </div>
                <Button
                  variant={info.id === "honest" ? "line" : "cord"}
                  icon={info.id === "honest" ? "check" : "alert"}
                  busy={run1?.s === "busy"}
                  disabled={chain.s !== "ok" || busy || missing}
                  onClick={(e) => void run(info.id, e.currentTarget.closest("li"))}
                >
                  {info.button}
                </Button>
              </div>
              {missing ? <p className={s.small}>@{OTHER}&apos;s card is not available right now.</p> : null}
              {run1?.s === "error" ? (
                <p className={s.bad} role="alert">
                  {run1.why}
                </p>
              ) : null}
              {run1?.s === "done" ? (
                <ResultFold
                  id={`lie-${info.id}-result`}
                  open={fold.isOpen(info.id)}
                  onToggle={() => fold.toggle(info.id)}
                  summary={verdictOf(info, run1.r).text}
                  tone={verdictOf(info, run1.r).ok ? "ok" : "danger"}
                >
                  <Result info={info} r={run1.r} />
                </ResultFold>
              ) : null}
            </li>
          );
        })}
      </ol>
      <CurlRow label="See the answer our server gives for @aria" command={`curl -s ${API_URL}/pages/aria`} />
      <p className={s.note}>
        Not shown here: a QoreChain node that lies. That is tested against a node made to lie about the owner, the
        signing key, the sealing key and where the chain is, in <code>tests/e2e/specs/nodes.spec.ts</code>.{" "}
        <code>tests/testnet/test/verify.test.ts</code> makes our API lie to <code>pnpm verify</code> and checks that it
        fails.
      </p>
    </Section>
  );
}
