"use client";
/**
 * Section 3: be the thief. The published classical key of a real testnet account is used, in this browser, to sign and
 * broadcast what a thief could: a classical-only send, a send with a forged ML-DSA-87 layer, an EVM transfer. The chain
 * answers; the balances before and after are read from the chain.
 */
import { useCallback, useState } from "react";
import { Button, Icon, Skeleton, StatusChip } from "@mizuhiki/ui";
import {
  DENOMS,
  NETWORK,
  balanceOf,
  committedTx,
  evmSendWithClassicalKey,
  explorerAddress,
  explorerTx,
  isNodesDisagree,
  isUnreachable,
  pqKeyOnChain,
  thiefSend,
} from "@mizuhiki/chain";
import { addressFromPublicKey } from "@qorechain/qoresign";
import { sha256Hex } from "@mizuhiki/core";
import { useRead } from "./hooks";
import { QdayPanel } from "./QdayPanel";
import { CurlRow, ResultFold, Section, Unreachable, useFold } from "./parts";
import {
  PQC,
  STOLEN,
  amountText,
  evmVerdict,
  nativeVerdict,
  nothingLeft,
  stolenKey,
  stolenPrivateKeyHex,
  type Balances,
  type Verdict,
} from "./thief";
import s from "./judge.module.css";

const short = (a: string, head = 12, tail = 8) =>
  a.length > head + tail + 1 ? `${a.slice(0, head)}…${a.slice(-tail)}` : a;

async function readBalances(): Promise<Balances> {
  const [qor, fusd] = await Promise.all([
    balanceOf(STOLEN.address, DENOMS.QOR.denom),
    balanceOf(STOLEN.address, DENOMS.fUSD.denom),
  ]);
  return { qor, fusd };
}

interface Facts {
  keyIsAccounts: boolean;
  registered: boolean;
  fingerprintMatches: boolean;
  possessionProven: boolean;
  balances: Balances;
}

async function readFacts(): Promise<Facts> {
  const key = stolenKey();
  const [pq, balances] = await Promise.all([pqKeyOnChain(STOLEN.address), readBalances()]);
  return {
    keyIsAccounts: addressFromPublicKey(key.publicKey, "eth_secp256k1").bech32 === STOLEN.address,
    registered: pq.registered,
    fingerprintMatches: !!pq.publicKey && sha256Hex(pq.publicKey) === STOLEN.mlDsa87PublicKeySha256,
    possessionProven: pq.possessionProven,
    balances,
  };
}

type AttackId = "classical" | "forged" | "evm";

interface Attack {
  id: AttackId;
  title: string;
  does: string;
  button: string;
  /** What the chain must answer. */
  expect: string;
}

const ATTACKS: readonly Attack[] = [
  {
    id: "classical",
    title: "Send all its QOR away, signed with the stolen key alone",
    does: "A native-lane send of nearly all the account's QOR to nobody (the all-zero address), signed with the classical key and nothing else.",
    button: "Try it",
    expect: "pqc code 20",
  },
  {
    id: "forged",
    title: "The same, with a forged ML-DSA-87 signature",
    does: "The thief cannot get the account's ML-DSA-87 key, so the transaction carries a post-quantum signature made with a key of the thief's own.",
    button: "Try it",
    expect: "pqc code 21",
  },
  {
    id: "evm",
    title: "An EVM transfer, signed with the stolen key",
    does: "A plain EVM transaction from the account's 0x address, signed with the same classical key, sent to QoreChain's EVM endpoint.",
    button: "Try it",
    expect: "no open EVM window",
  },
];

interface Outcome {
  verdict: Verdict;
  before: Balances;
  after: Balances;
  /** For native sends: the transaction id and whether either node has it in a block. */
  txhash?: string;
  inBlock?: boolean;
}

type Run = { s: "busy"; stage: string } | { s: "done"; o: Outcome } | { s: "error"; why: string };

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function ThiefSection({ attempt, retry }: { attempt: number; retry: () => void }) {
  const read = useCallback(readFacts, []);
  const facts = useRead(read, attempt);
  const [runs, setRuns] = useState<Partial<Record<AttackId, Run>>>({});
  const [busy, setBusy] = useState(false);
  const [balances, setBalances] = useState<Balances | null>(null);
  // The attempt just made is open; the answers to the others fold to a line.
  const fold = useFold<AttackId>();

  const run = async (id: AttackId, card: Element | null) => {
    fold.only(id, card);
    const stage = (t: string) => setRuns((x) => ({ ...x, [id]: { s: "busy", stage: t } }));
    setBusy(true);
    stage("Reading the account's balance from QoreChain");
    try {
      const before = await readBalances();
      let verdict: Verdict;
      let txhash: string | undefined;
      let inBlock: boolean | undefined;
      if (id === "evm") {
        stage("Signing an EVM transfer with the stolen key and sending it");
        verdict = evmVerdict(await evmSendWithClassicalKey(stolenPrivateKeyHex()));
      } else {
        stage("Signing a send with the stolen key and broadcasting it");
        const forged = id === "forged";
        const a = await thiefSend({
          key: stolenKey(),
          address: STOLEN.address,
          balanceUqor: before.qor,
          mode: forged ? "hybrid" : "classicalOnly",
        });
        verdict = nativeVerdict(a, forged ? PQC.forgedLayer : PQC.classicalOnly);
        txhash = a.txhash;
        stage("Asking both nodes whether any block holds it");
        inBlock = (await committedTx(a.txhash)) !== null;
      }
      stage("Reading the balance again");
      await pause(1500);
      const after = await readBalances();
      setBalances(after);
      setRuns((x) => ({
        ...x,
        [id]: { s: "done", o: { verdict, before, after, ...(txhash ? { txhash, inBlock: inBlock ?? false } : {}) } },
      }));
    } catch (e) {
      const why = isUnreachable(e)
        ? "QoreChain could not be reached just now. Nothing was decided. Try again."
        : isNodesDisagree(e)
          ? "QoreChain's two nodes disagree right now. Try again."
          : (e as Error).message || "The attempt could not run.";
      setRuns((x) => ({ ...x, [id]: { s: "error", why } }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      id="thief"
      jp="どろぼう"
      title="Be the thief"
      lead={
        <>
          The account below is a real testnet account whose classical private key is published on purpose. Its ML-DSA-87
          key is registered on QoreChain and is not published. Your browser signs real transactions with the stolen key
          and sends them to QoreChain&apos;s public node; the answers below are the chain&apos;s own words.
        </>
      }
      where={["browser", "chain"]}
    >
      <div className={s.panel}>
        <h3>The stolen key</h3>
        {facts.s === "loading" ? (
          <Skeleton lines={4} height={140} />
        ) : facts.s === "offline" ? (
          <Unreachable what="QoreChain" onRetry={retry} />
        ) : facts.s === "failed" ? (
          <p className={s.bad}>{facts.why}</p>
        ) : (
          <div className={s.thiefFacts}>
            <dl className={s.facts}>
              <div>
                <dt>Account</dt>
                <dd>
                  <a className={s.link} href={explorerAddress(STOLEN.address)} target="_blank" rel="noreferrer">
                    <code>{short(STOLEN.address)}</code> <Icon name="share" size={12} />
                  </a>
                </dd>
              </div>
              <div>
                <dt>Classical private key (published)</dt>
                <dd>
                  <code>{STOLEN.classicalPrivateKey}</code>, in <a href="/evidence/stolen-key.json">stolen-key.json</a>
                </dd>
              </div>
              <div>
                <dt>ML-DSA-87 key on chain</dt>
                <dd>
                  {facts.v.registered && facts.v.fingerprintMatches ? (
                    <>
                      registered, SHA-256 <code>{STOLEN.mlDsa87PublicKeySha256.slice(0, 12)}…</code>
                      {facts.v.possessionProven ? ", possession proven" : ""}
                    </>
                  ) : (
                    "not as recorded"
                  )}
                </dd>
              </div>
              <div>
                <dt>Registered in</dt>
                <dd>
                  <a className={s.link} href={explorerTx(STOLEN.registerTx)} target="_blank" rel="noreferrer">
                    <code>{short(STOLEN.registerTx, 10, 4)}</code> <Icon name="share" size={12} />
                  </a>
                </dd>
              </div>
              <div>
                <dt>It holds, on chain now</dt>
                <dd data-testid="balances-now">
                  {amountText((balances ?? facts.v.balances).qor, "QOR")},{" "}
                  {amountText((balances ?? facts.v.balances).fusd, "fUSD")}
                </dd>
              </div>
            </dl>
            <div className={s.row}>
              <StatusChip status={facts.v.keyIsAccounts ? "ok" : "danger"}>
                {facts.v.keyIsAccounts
                  ? "The published key is this account's key"
                  : "The published key is not this account's"}
              </StatusChip>
            </div>
          </div>
        )}
      </div>

      <ol className={s.attacks} aria-label="Attacks to try">
        {ATTACKS.map((a, i) => {
          const r = runs[a.id];
          return (
            <li key={a.id} className={[s.panel, s.attack].join(" ")} data-testid={`attack-${a.id}`}>
              <h3>
                {i + 1}. {a.title}
              </h3>
              <p>{a.does}</p>
              <p className={s.small}>The chain must answer: {a.expect}.</p>
              <Button
                variant="cord"
                icon="key"
                busy={r?.s === "busy"}
                disabled={facts.s !== "ok" || busy}
                onClick={(e) => void run(a.id, e.currentTarget.closest("li"))}
              >
                {a.button}
              </Button>
              {r?.s === "busy" ? (
                <p className={s.steps} role="status">
                  <span className={s.spin} aria-hidden="true" /> {r.stage}…
                </p>
              ) : null}
              {r?.s === "error" ? (
                <p className={s.bad} role="alert">
                  {r.why}
                </p>
              ) : null}
              {r?.s === "done" ? (
                <ResultFold
                  id={`attack-${a.id}-answer`}
                  open={fold.isOpen(a.id)}
                  onToggle={() => fold.toggle(a.id)}
                  summary={refusalText(r.o.verdict)}
                  tone={r.o.verdict.stopped && r.o.verdict.byThePqRule ? "ok" : "danger"}
                >
                  <Answer a={a} o={r.o} />
                </ResultFold>
              ) : null}
            </li>
          );
        })}
      </ol>
      <QdayPanel />
      <CurlRow
        label="Read the account's balance from QoreChain yourself"
        command={`curl -s "${NETWORK.rest}/cosmos/bank/v1beta1/balances/${STOLEN.address}"`}
      />
      <p className={s.note}>
        Not shown here: the same key calling our contracts, which revert with <code>BadSignature</code>. That is read
        back from the chain on <a href="/onchain#qday-h">/onchain</a>, and <code>pnpm verify</code> repeats the three
        attempts above from your own machine.
      </p>
    </Section>
  );
}

/** What the chain did with the attempt, in a line. */
function refusalText(v: Verdict): string {
  return !v.stopped
    ? "ACCEPTED: this would be a bug"
    : v.byThePqRule
      ? `Refused by QoreChain: ${v.code}`
      : `Refused, but not by the post-quantum rule: ${v.code}`;
}

function Answer({ a, o }: { a: Attack; o: Outcome }) {
  const v = o.verdict;
  const unchanged = nothingLeft(o.before, o.after);
  return (
    <div className={s.result} aria-live="polite" data-testid={`answer-${a.id}`}>
      <StatusChip status={v.stopped && v.byThePqRule ? "ok" : "danger"}>{refusalText(v)}</StatusChip>
      <p className={s.chainWords}>
        <b>The chain says: </b>
        {v.reason}
      </p>
      {o.txhash ? (
        <p className={s.small}>
          Transaction id <code>{short(o.txhash, 10, 4)}</code>:{" "}
          {o.inBlock ? (
            <b>found in a block</b>
          ) : (
            <>not in any block, on either node. It was refused at the mempool check, so it cost nothing.</>
          )}
        </p>
      ) : (
        <p className={s.small}>Refused when sent. It never reached a block and cost nothing.</p>
      )}
      <dl className={s.balances} aria-label="Balance before and after">
        <div>
          <dt>QOR before</dt>
          <dd>{amountText(o.before.qor, "QOR")}</dd>
        </div>
        <div>
          <dt>QOR after</dt>
          <dd>{amountText(o.after.qor, "QOR")}</dd>
        </div>
        <div>
          <dt>fUSD before</dt>
          <dd>{amountText(o.before.fusd, "fUSD")}</dd>
        </div>
        <div>
          <dt>fUSD after</dt>
          <dd>{amountText(o.after.fusd, "fUSD")}</dd>
        </div>
      </dl>
      <StatusChip status={unchanged ? "ok" : "danger"}>
        {unchanged ? "Nothing left the account" : "A balance went DOWN"}
      </StatusChip>
    </div>
  );
}
