"use client";
/**
 * Proof on QoreChain (spec section 0, "real receipts, real hashes, real testnet transactions in the proof page").
 * Everything here is read from the QoreChain test network by the visitor's own browser when the page opens:
 * our contracts' code and deploy receipts, the demo account's keys, post-quantum signatures checked here over
 * the exact committed bytes, and the latest activity on our contracts. No number on this page comes from our
 * database, and nothing is written down in advance except which transactions to look at.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  NETWORK,
  checkTx,
  contractFacts,
  explorerAddress,
  explorerTx,
  isUnreachable,
  nameKeys,
  recentActivity,
  evmOutcome,
  type AccountKeysOnChain,
  type Activity,
  type ContractFacts,
  type TxCheck,
} from "@mizuhiki/chain";
import { Button, Icon, KeyKnot, Kicker, LockLine, Musubi, Skeleton, StatusChip, Wordmark } from "@mizuhiki/ui";
import { SiteFooter } from "@/site/SiteFooter";
import { PROOFS } from "@/landing/ProofCards";
import s from "./onchain.module.css";
import drill from "../../public/evidence/qday-drill.json";
import live from "../../public/evidence/contracts-live.json";

const DEMO = "aria";
/** QoreChain's own RPC: the committed bytes are hashed to the id asked for, so a wrong answer is caught (checkTx). */
const RPC = NETWORK.rpc;
const n = (v: bigint | number) => Number(v).toLocaleString("en-US");
const short = (h: string, a = 10, b = 6) => (h.length > a + b + 1 ? `${h.slice(0, a)}…${b > 0 ? h.slice(-b) : ""}` : h);
/** The chain names the sealing algorithm "mlkem1024"; people read it as ML-KEM-1024. */
const algorithmName = (raw: string | null) =>
  !raw ? "ML-KEM-1024" : /^ml-?kem-?(\d+)$/i.test(raw) ? `ML-KEM-${/(\d+)$/.exec(raw)?.[1] ?? ""}` : raw;

type Load<T> = { s: "loading" } | { s: "ok"; v: T } | { s: "offline" } | { s: "failed"; why: string };

/** Run `read` once per attempt; network trouble and real failures are told apart. */
function useRead<T>(read: () => Promise<T>, attempt: number): Load<T> {
  const [st, setSt] = useState<Load<T>>({ s: "loading" });
  useEffect(() => {
    let live = true;
    setSt({ s: "loading" });
    read().then(
      (v) => live && setSt({ s: "ok", v }),
      (e: unknown) =>
        live && setSt(isUnreachable(e) ? { s: "offline" } : { s: "failed", why: (e as Error).message || "It failed." }),
    );
    return () => {
      live = false;
    };
  }, [read, attempt]);
  return st;
}

const CONTRACT_TEXT: Record<ContractFacts["key"], { name: string; does: string }> = {
  registry: {
    name: "MizuhikiRegistry",
    does: "Page names, the key card each name points to, room key changes, and form and product publication records.",
  },
  vault: {
    name: "CapsuleVault",
    does: "Capsules that open on a date, after a wait, or when the owner stops checking in, with guardians.",
  },
  anchorBook: {
    name: "AnchorBook",
    does: "Document fingerprints: one record per account per fingerprint, so anyone can check when a file existed.",
  },
  shopEscrow: {
    name: "ShopEscrow",
    does: "Shop payments held until the seller records the delivery; undelivered orders and guaranteed refunds go back to the buyer.",
  },
  escrowAddresses: {
    name: "EscrowDepositAddresses",
    does: "One-time deposit addresses, so a wallet that signs only plain sends can still pay into the shop escrow; whatever cannot be held goes back to the buyer.",
  },
  recoveryVault: {
    name: "RecoveryVault",
    does: "Spare-key recoveries: contacts approve, a 48-hour wait the owner can stop, then the release contacts' devices check for.",
  },
};

const EVENT_TEXT: Record<string, string> = {
  NameClaimed: "Page name claimed",
  NameReleased: "Page name released",
  Anchored: "Document fingerprint anchored",
  RoomCreated: "Room created",
  RoomEpoch: "Room key changed",
  RoomClosed: "Room closed",
  Published: "Form or product published",
  CapsuleCreated: "Capsule armed",
  GuardiansSet: "Capsule guardians set",
  ReleaseRequested: "A guardian asked to open a capsule",
  Released: "Capsule opened",
  Cancelled: "Capsule cancelled",
  CheckedIn: "Owner checked in",
};

function Section({
  id,
  jp,
  title,
  lead,
  children,
}: {
  id: string;
  jp: string;
  title: string;
  lead: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={s.section} aria-labelledby={`${id}-h`}>
      <Kicker>{jp}</Kicker>
      <h2 id={`${id}-h`}>{title}</h2>
      <p className={s.lead}>{lead}</p>
      {children}
    </section>
  );
}

function Unreachable({ onRetry }: { onRetry: () => void }) {
  return (
    <div className={s.offline} role="status">
      <span>QoreChain could not be reached just now, so this part is not shown. Nothing on this page is made up.</span>
      <Button size="sm" variant="line" icon="refresh" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function Contracts({ attempt, retry }: { attempt: number; retry: () => void }) {
  const st = useRead(contractFacts, attempt);
  if (st.s === "loading") return <Skeleton lines={4} height={180} />;
  if (st.s === "offline") return <Unreachable onRetry={retry} />;
  if (st.s === "failed") return <p className={s.bad}>{st.why}</p>;
  return (
    <div className={s.cards}>
      {st.v.map((c) => (
        <article key={c.key} className={s.card}>
          <small>{CONTRACT_TEXT[c.key].name}</small>
          <p>{CONTRACT_TEXT[c.key].does}</p>
          <dl className={s.facts}>
            <div>
              <dt>Code on both nodes</dt>
              <dd>{c.codeBytes > 0 ? `${n(c.codeBytes)} bytes` : "None"}</dd>
            </div>
            <div>
              <dt>Its keccak256</dt>
              <dd>
                <code title={c.codeHash}>{short(c.codeHash, 10, 6)}</code>
              </dd>
            </div>
            <div>
              <dt>Created in</dt>
              <dd>block {n(c.deployBlock)}</dd>
            </div>
          </dl>
          {c.deployOk && c.codeBytes > 0 ? (
            <StatusChip status="ok">Deployed, receipt confirms</StatusChip>
          ) : (
            <StatusChip status="danger">The chain does not confirm this deploy</StatusChip>
          )}
          {c.matchesBuild ? (
            <StatusChip status="ok">Same bytes as this repository&apos;s build</StatusChip>
          ) : (
            <StatusChip status="danger">Not the build this repository records</StatusChip>
          )}
          <a className={s.link} href={explorerAddress(c.address)} target="_blank" rel="noreferrer">
            <code>{short(c.address, 12, 8)}</code> <Icon name="share" size={12} />
          </a>
        </article>
      ))}
    </div>
  );
}

function Keys({ attempt, retry }: { attempt: number; retry: () => void }) {
  const read = useCallback(() => nameKeys(DEMO), []);
  const st = useRead<AccountKeysOnChain>(read, attempt);
  if (st.s === "loading") return <Skeleton lines={4} height={160} />;
  if (st.s === "offline") return <Unreachable onRetry={retry} />;
  if (st.s === "failed") return <p className={s.bad}>{st.why}</p>;
  const k = st.v;
  if (!k.owner) return <p className={s.bad}>QoreChain says nobody holds @{DEMO} right now.</p>;
  return (
    <div className={s.cards2}>
      <article className={s.card}>
        <small>Signing key</small>
        <b>ML-DSA-87</b>
        <p>Signs every page, name and contract action of @{DEMO}. Registered with a proof that the owner holds it.</p>
        {k.signing.fingerprint ? (
          <div className={s.keyKnot}>
            <KeyKnot fingerprint={k.signing.fingerprint} size={88} label={`Knot of @${DEMO}'s signing key`} />
            <p>
              Its knot, drawn in your browser from the fingerprint below. The foot of{" "}
              <Link href={`/@${DEMO}`}>@{DEMO}&apos;s page</Link> shows the same knot for the key it read from
              QoreChain.
            </p>
          </div>
        ) : null}
        <dl className={s.facts}>
          <div>
            <dt>Size</dt>
            <dd>{n(k.signing.bytes)} bytes</dd>
          </div>
          <div>
            <dt>Fingerprint</dt>
            <dd>
              <code>{k.signing.fingerprint ?? "none"}</code>
            </dd>
          </div>
        </dl>
        {k.signing.registered && k.signing.possessionProven ? (
          <StatusChip status="ok">Registered, possession proven</StatusChip>
        ) : (
          <StatusChip status="danger">Not registered</StatusChip>
        )}
      </article>
      <article className={s.card}>
        <small>Sealing key</small>
        <b>{algorithmName(k.sealing.algorithm)}</b>
        <p>
          The key visitors seal to in their own browser. Only the owner&apos;s devices can open what is sealed to it.
        </p>
        {k.sealing.fingerprint ? (
          <div className={s.keyKnot}>
            <KeyKnot fingerprint={k.sealing.fingerprint} size={88} label={`Knot of @${DEMO}'s sealing key`} />
            <p>Its knot, drawn in your browser from the fingerprint below.</p>
          </div>
        ) : null}
        <dl className={s.facts}>
          <div>
            <dt>Size</dt>
            <dd>{n(k.sealing.bytes)} bytes</dd>
          </div>
          <div>
            <dt>Fingerprint</dt>
            <dd>
              <code>{k.sealing.fingerprint ?? "none"}</code>
            </dd>
          </div>
          {k.sealing.height ? (
            <div>
              <dt>Published in</dt>
              <dd>block {n(k.sealing.height)}</dd>
            </div>
          ) : null}
        </dl>
        {k.sealing.registered ? (
          <StatusChip status="ok">Published on QoreChain</StatusChip>
        ) : (
          <StatusChip status="danger">Not published</StatusChip>
        )}
      </article>
      <p className={s.note}>
        @{DEMO} belongs to <code>{short(k.owner, 12, 8)}</code>, according to MizuhikiRegistry.{" "}
        <Link href={`/@${DEMO}`}>Open @{DEMO}&apos;s page</Link>, which your browser checks against these same keys.
      </p>
    </div>
  );
}

function Signature({ p, attempt }: { p: (typeof PROOFS)[number]; attempt: number }) {
  const read = useCallback(() => checkTx(p.hash, { rpcBase: RPC }), [p.hash]);
  const st = useRead<TxCheck | undefined>(read, attempt);
  return (
    <article className={s.card}>
      <small>{p.label}</small>
      <b>{p.title}</b>
      <p>{p.detail}</p>
      <div className={s.verdict} aria-live="polite">
        {st.s === "loading" ? (
          <span className={s.wait}>Checking the signature in your browser…</span>
        ) : st.s === "offline" ? (
          <span className={s.wait}>QoreChain could not be reached. Open it on the explorer.</span>
        ) : st.s === "failed" ? (
          <StatusChip status="danger">{st.why}</StatusChip>
        ) : !st.v ? (
          <StatusChip status="danger">QoreChain does not know this transaction</StatusChip>
        ) : !st.v.ok ? (
          <StatusChip status="danger">QoreChain reports this transaction failed</StatusChip>
        ) : st.v.tier === "classical" ? (
          <StatusChip status="info">Accepted by the contract</StatusChip>
        ) : st.v.tier === "enrollment" ? (
          <StatusChip status="info">Registers the key itself</StatusChip>
        ) : st.v.layer.verified ? (
          <StatusChip status="ok">Verified in your browser</StatusChip>
        ) : (
          <StatusChip status="danger">Signature did not verify</StatusChip>
        )}
        {st.s === "ok" && st.v ? <span className={s.block}>block {n(st.v.height)}</span> : null}
      </div>
      <a className={s.link} href={explorerTx(p.hash)} target="_blank" rel="noreferrer">
        <code>tx {short(p.hash, 16, 0)}</code> <Icon name="share" size={12} />
      </a>
    </article>
  );
}

function ActivityList({ attempt, retry }: { attempt: number; retry: () => void }) {
  const read = useCallback(() => recentActivity({ perKind: 3, maxChunks: 12 }), []);
  const st = useRead(read, attempt);
  if (st.s === "loading") return <Skeleton lines={6} height={240} />;
  if (st.s === "offline") return <Unreachable onRetry={retry} />;
  if (st.s === "failed") return <p className={s.bad}>{st.why}</p>;
  const { items, head, scannedFrom } = st.v;
  if (items.length === 0)
    return (
      <p className={s.note}>
        Nothing happened on our contracts between blocks {n(scannedFrom)} and {n(head)}.
      </p>
    );
  return (
    <>
      <ol className={s.activity}>
        {items.map((a: Activity) => (
          <li key={`${a.txHash}-${a.event}-${a.ref ?? ""}`}>
            <span className={s.what}>
              <b>{EVENT_TEXT[a.event] ?? a.event}</b>
              {a.name ? <span> @{a.name}</span> : a.ref ? <code> {short(a.ref, 10, 4)}</code> : null}
            </span>
            <span className={s.when}>
              block {n(a.block)} · {n(head - a.block)} blocks ago
              {a.lane === "native" ? " · quantum-safe transaction" : ""}
            </span>
            <a href={explorerTx(a.txHash)} target="_blank" rel="noreferrer">
              <span className="sr-only">Transaction </span>
              <code>{short(a.txHash, 10, 0)}</code> <Icon name="share" size={12} />
            </a>
          </li>
        ))}
      </ol>
      <p className={s.note}>
        Read from blocks {n(scannedFrom)} to {n(head)}: the latest three of each kind. Only public fields are shown;
        what people seal never reaches the chain. A quantum-safe transaction carries both a classical and an ML-DSA-87
        signature, and the call to our contract runs inside it; older steps were sent as EVM transactions.
      </p>
    </>
  );
}

/**
 * The Q-Day Drill rehearsal: the record `pnpm --filter @mizuhiki/testnet drill` writes after each run on testnet,
 * also served as /evidence/qday-drill.json. The owner's own relayed actions, and any call that reached a contract,
 * are read back from the chain here.
 */
/** A run where nothing reached a block has no transaction fields at all, so they are optional here. */
type DrillRow = (typeof drill.attempts)[number] & { txHash?: string; block?: string };
const DRILL_ROWS: DrillRow[] = drill.attempts;
const DRILL_GROUPS: { group: DrillRow["group"]; what: string }[] = [
  {
    group: "value",
    what: "Move QOR or fUSD, grant authz or a fee allowance, delegate stake, vote or deposit on governance, transfer over IBC, redirect staking rewards",
  },
  { group: "keys", what: "Replace, rotate or remove the account's keys, link a spending key, consent to EIP-7702" },
  {
    group: "evm",
    what: "Open an EVM window, send or approve tokens, set code, call our contracts in the owner's name, or send a pre-EIP-155 legacy transaction",
  },
  { group: "agent", what: "Spend through the smart-account lane with the stolen key" },
  {
    group: "relay",
    what: "Sign in to Mizuhiki as the owner, or have its relay send a forged, copied or token-moving call",
  },
  {
    group: "signmode",
    what: "Sign the same transaction in another mode: Amino JSON, Textual, EIP-191, or the EIP-712 Web3 extension",
  },
  {
    group: "multisig",
    what: "Hide the owner's message as the second signer of a multi-signer transaction",
  },
];
/** What stopped the attempts that the post-quantum rule did not: Mizuhiki's own parts, or a chain rule for everyone. */
const OTHER_REASONS = Object.entries(drill.totals.stoppedFor).filter(([why]) => !why.startsWith("post-quantum rule"));
const DRILL_CALLS = DRILL_ROWS.filter(
  (r): r is DrillRow & { txHash: `0x${string}` } => typeof r.txHash === "string" && r.txHash.startsWith("0x"),
);
const DRILL_PHASES = Object.keys(drill.totals.ownerLostUqor) as (keyof typeof drill.totals.ownerLostUqor)[];
const phaseLabel = (p: string) => (p === "owner idle" ? "While the owner was idle" : "While the owner used the relay");
const uqor = (v: string) => `${(Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} QOR`;

function DrillCall({ c, attempt }: { c: (typeof DRILL_CALLS)[number]; attempt: number }) {
  const read = useCallback(() => evmOutcome(c.txHash), [c.txHash]);
  const st = useRead(read, attempt);
  return (
    <li>
      <span className={s.what}>
        <b>{c.attack.charAt(0).toUpperCase() + c.attack.slice(1)}</b>
        <span>
          {phaseLabel(c.phase)} · {c.chainSays}
        </span>
      </span>
      <span className={s.when}>
        {st.s === "loading" ? (
          "reading…"
        ) : st.s === "ok" ? (
          <StatusChip status={st.v.status === "reverted" ? "ok" : "danger"}>
            {st.v.status === "reverted" ? `Refused by the contract · block ${n(st.v.block)}` : "Went through"}
          </StatusChip>
        ) : (
          "could not read it now"
        )}
      </span>
      <a href={explorerTx(c.txHash)} target="_blank" rel="noreferrer">
        <span className="sr-only">Transaction </span>
        <code>{short(c.txHash, 10, 0)}</code> <Icon name="share" size={12} />
      </a>
    </li>
  );
}

/** One of the owner's own actions during the attack, read back from the chain: recorded, and sent by the relay. */
function OwnerAction({ a, attempt }: { a: (typeof drill.ownerActions)[number]; attempt: number }) {
  const hash = a.txHash as `0x${string}`;
  // Since W7.1 the relay sends the owner's signed call as a hybrid-signed native transaction (a hash with no 0x): read
  // it with its signer from QoreChain's own RPC; an older record is an EVM transaction, read by its receipt.
  const native = /^[0-9A-Fa-f]{64}$/.test(a.txHash);
  const read = useCallback(
    async () =>
      native
        ? await checkTx(a.txHash, { rpcBase: RPC }).then((t) => {
            if (!t) throw new Error("not found");
            return { status: t.ok ? "success" : "reverted", block: t.height, from: t.signer ?? "" };
          })
        : await evmOutcome(hash),
    [a.txHash, hash, native],
  );
  const st = useRead(read, attempt);
  const byRelay =
    st.s === "ok" &&
    [drill.relay.evm.toLowerCase(), drill.relay.address.toLowerCase()].includes(st.v.from.toLowerCase());
  return (
    <li>
      <span className={s.what}>
        <b>The owner: {a.what}</b>
        <span>During the attack · signed on the owner&apos;s device, sent and paid for by Mizuhiki&apos;s relay</span>
      </span>
      <span className={s.when}>
        {st.s === "loading" ? (
          "reading…"
        ) : st.s === "ok" ? (
          <StatusChip status={st.v.status === "success" && byRelay ? "ok" : "danger"}>
            {st.v.status === "success"
              ? `Recorded · block ${n(st.v.block)}${byRelay ? " · sent by the relay" : ""}`
              : "Failed"}
          </StatusChip>
        ) : (
          "could not read it now"
        )}
      </span>
      <a href={explorerTx(hash)} target="_blank" rel="noreferrer">
        <span className="sr-only">Transaction </span>
        <code>{short(hash, 10, 0)}</code> <Icon name="share" size={12} />
      </a>
    </li>
  );
}

function Drill({ attempt }: { attempt: number }) {
  const t = drill.totals;
  const lost = DRILL_PHASES.reduce((sum, p) => sum + BigInt(t.ownerLostUqor[p]), 0n);
  return (
    <>
      <p className={s.drillTotal}>
        <b>
          {t.held} of {t.attempts}
        </b>{" "}
        attempts stopped, {t.wentThrough === 0 ? "none" : t.wentThrough} got through · {t.checksPassed} of {t.checks}{" "}
        checks of the account afterwards passed
      </p>
      <p className={s.note}>
        <b>
          {t.stoppedByPostQuantumRule} of {t.attempts}
        </b>{" "}
        were stopped by the post-quantum rule itself: the chain asked for the account&apos;s ML-DSA-87 signature and the
        stolen key could not make one. The other {t.attempts - t.stoppedByPostQuantumRule} were stopped by something
        else, and the record says what each time:
      </p>
      <ul className={s.reasons} aria-label="What stopped the other attempts">
        {OTHER_REASONS.map(([why, count]) => (
          <li key={why}>
            <b>{count}</b> {why}
          </li>
        ))}
      </ul>
      <ul className={s.never}>
        {DRILL_GROUPS.map((g) => {
          const all = drill.attempts.filter((r) => r.group === g.group);
          return (
            <li key={g.group}>
              <Icon name="lock" size={16} />
              <span>
                <b>
                  {all.filter((r) => r.outcome !== "WENT THROUGH").length} of {all.length} stopped.
                </b>{" "}
                {g.what}
              </span>
            </li>
          );
        })}
      </ul>
      <p className={s.note}>
        <b>Controls.</b> A refusal proves little if the transaction was badly built, so each construction was also made
        correctly and sent, to see what the chain does when the one missing thing is there:
      </p>
      <ul className={s.never} aria-label="Controls">
        {drill.controls.map((c) => (
          <li key={c.control}>
            <Icon name={c.ok ? "check" : "info"} size={16} />
            <span>
              <b>{c.control}.</b> {c.why}.
              <span className={s.controlSays}>
                The chain said: {c.actual}
                {c.chainCode ? ` (${c.chainCode})` : ""}
              </span>
            </span>
          </li>
        ))}
      </ul>
      <ol className={s.activity} aria-label="The owner's own actions during the attack">
        {drill.ownerActions.map((a) => (
          <OwnerAction key={a.txHash} a={a} attempt={attempt} />
        ))}
        {DRILL_CALLS.map((c) => (
          <DrillCall key={c.txHash} c={c} attempt={attempt} />
        ))}
      </ol>
      <p className={s.note}>
        Every native-lane attempt ran twice, classical-only and with a forged ML-DSA-87 signature, sent straight to the
        chain without a dry run. The whole set ran while the owner was idle, and again while the owner was using
        Mizuhiki&apos;s contracts the way the app does: signed on the device, sent by Mizuhiki&apos;s relay, with no EVM
        window ever open on the owner&apos;s account.{" "}
        {lost === 0n
          ? "In both runs the owner lost 0 QOR. "
          : `${DRILL_PHASES.map((p) => `${phaseLabel(p)}, the owner lost ${uqor(t.ownerLostUqor[p])}.`).join(" ")} `}
        {t.checksPassed === t.checks
          ? "The attacker's address ended with nothing and the owner's own transaction afterwards went through. "
          : "Some checks of the account afterwards failed: see the record. "}
        <a href="/evidence/qday-drill.json">Every attempt, with the chain&apos;s answer</a> · run it yourself:{" "}
        <code>pnpm --filter @mizuhiki/testnet drill</code>.
      </p>
    </>
  );
}

/**
 * The live attack suite on the deployed contracts (`pnpm --filter @mizuhiki/testnet contracts:live`), served as
 * /evidence/contracts-live.json. Each step that was sent as a transaction is read back from the chain here: an
 * attack must show as refused by the contract, an honest step as recorded.
 */
type LiveRow = (typeof live.rows)[number] & { txHash?: string; block?: string };
const LIVE_ROWS: LiveRow[] = live.rows;
const refusedRow = (r: LiveRow) => r.outcome.startsWith("refused") || r.outcome.startsWith("reverted");
const LIVE_TXS = LIVE_ROWS.filter(
  (r): r is LiveRow & { txHash: `0x${string}` } => typeof r.txHash === "string" && r.txHash.startsWith("0x"),
);
const LIVE_UNSENT = LIVE_ROWS.filter((r) => refusedRow(r) && !r.txHash);
const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

const LIVE_ATTACKS_SENT = LIVE_TXS.filter(refusedRow);
const LIVE_HONEST = LIVE_TXS.filter((r) => !refusedRow(r));
/** "reverted on chain: BadSignature" / "refused: NoPqKey" -> the contract's own error name. */
const errorName = (outcome: string) => outcome.replace(/^(reverted on chain|refused):\s*/, "");
const gasOf = (outcome: string) => /gas(?: used)? (\d+)/.exec(outcome)?.[1];

function LiveTx({ r, attempt }: { r: (typeof LIVE_TXS)[number]; attempt: number }) {
  const read = useCallback(() => evmOutcome(r.txHash), [r.txHash]);
  const st = useRead(read, attempt);
  const attack = refusedRow(r);
  const asExpected = st.s === "ok" && (attack ? st.v.status === "reverted" : st.v.status === "success");
  const gas = gasOf(r.outcome);
  return (
    <li>
      <span className={s.what}>
        <b>{sentence(r.name)}</b>
        <span>
          {attack
            ? `The contract answered ${errorName(r.outcome)}`
            : gas
              ? `Gas ${Number(gas).toLocaleString("en-US")}`
              : sentence(r.outcome)}
        </span>
      </span>
      <span className={s.when}>
        {st.s === "loading" ? (
          "reading…"
        ) : st.s === "ok" ? (
          <StatusChip status={asExpected ? "ok" : "danger"}>
            {st.v.status === "reverted"
              ? `Refused by the contract · block ${n(st.v.block)}`
              : `Recorded · block ${n(st.v.block)}`}
          </StatusChip>
        ) : (
          "could not read it now"
        )}
      </span>
      <a href={explorerTx(r.txHash)} target="_blank" rel="noreferrer">
        <span className="sr-only">Transaction </span>
        <code>{short(r.txHash, 10, 0)}</code> <Icon name="share" size={12} />
      </a>
    </li>
  );
}

function LiveSuite({ attempt }: { attempt: number }) {
  return (
    <>
      <p className={s.drillTotal}>
        <b>
          {live.passed} of {live.total}
        </b>{" "}
        checks passed · {live.attacks} attacks refused, {live.onChainRefusals} of them sent as real transactions
      </p>
      <h3 className={s.listHead}>Attacks sent as real transactions</h3>
      <ol className={s.activity} aria-label="Attacks sent as real transactions">
        {LIVE_ATTACKS_SENT.map((r) => (
          <LiveTx key={r.txHash} r={r} attempt={attempt} />
        ))}
      </ol>
      <h3 className={s.listHead}>Attacks refused before any block</h3>
      <p className={s.note}>
        Checked against the chain&apos;s current state first, as a careful sender would; each was refused there, so no
        fee was spent.
      </p>
      <ul className={s.never} aria-label="Attacks refused before any block">
        {LIVE_UNSENT.map((r) => (
          <li key={r.name}>
            <Icon name="lock" size={16} />
            <span>
              <b>{sentence(r.name)}.</b> {errorName(r.outcome)}
            </span>
          </li>
        ))}
      </ul>
      <h3 className={s.listHead}>The honest steps around them</h3>
      <ol className={s.activity} aria-label="The honest steps, recorded on chain">
        {LIVE_HONEST.map((r) => (
          <LiveTx key={r.txHash} r={r} attempt={attempt} />
        ))}
      </ol>
      <p className={s.note}>
        Four throwaway accounts with real ML-DSA-87 keys: the owner, who is also a seller; a guardian, who is also a
        buyer and a recovery contact; a delivery helper and second recovery contact; and an attacker who signs with her
        own key, copies signatures, replays them, changes their deadline, takes ids and rewrites a paid order&apos;s
        terms. Escrow payments are real test QOR, paid back to the buyer or out to the seller. Run on{" "}
        {new Date(live.ranAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}.{" "}
        <a href="/evidence/contracts-live.json">Every step, with the chain&apos;s answer</a> · run it yourself:{" "}
        <code>pnpm --filter @mizuhiki/testnet contracts:live</code>.
      </p>
    </>
  );
}

export function OnChain() {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((x) => x + 1), []);
  return (
    <div className={s.shell}>
      <header className={s.bar}>
        <Wordmark size={20} href="/" />
        <nav aria-label="Proof">
          <Link href="/judge">Check it yourself</Link>
          <Link href="/tour">Product tour</Link>
          <Link href="/proof">Check a document</Link>
          <Link href="/legal/privacy">Privacy</Link>
        </nav>
      </header>
      <main className={s.main}>
        <div className={s.hero}>
          <span className={s.heroMm}>
            <Musubi face="normal" size={96} bob />
          </span>
          <Kicker>あかし</Kicker>
          <h1>Proof on QoreChain</h1>
          <p className={s.lead}>
            Everything below is read from the QoreChain test network by your browser, now. Nothing here is a screenshot,
            and no number comes from our own servers.
          </p>
          <LockLine>Testnet: no real money is involved.</LockLine>
        </div>

        <Section
          id="contracts"
          jp="けいやく"
          title="Our contracts"
          lead="Six contracts on QoreChain's EVM lane. Every change made for an account, such as a name, a fingerprint, a room, a capsule, a shop delivery or a recovery, must carry that account's ML-DSA-87 signature and a deadline, which the contract checks; the few calls that need nobody's key (releasing what is due, opening a deposit address) can only pay where the contract already says. Your browser reads each contract's code from both QoreChain nodes and compares it with the build this repository records; pnpm --filter @mizuhiki/testnet verify:contracts rebuilds it from source and compares again."
        >
          <Contracts attempt={attempt} retry={retry} />
        </Section>

        <Section
          id="attacks"
          jp="ためし"
          title="Our contracts, attacked on chain"
          lead="The deployed contracts, attacked with real post-quantum keys against QoreChain's own precompiles. Every attack that was sent as a transaction is read back from the chain by your browser now: each one must show as refused."
        >
          <LiveSuite attempt={attempt} />
        </Section>

        <Section
          id="keys"
          jp="かぎ"
          title={`Post-quantum keys of @${DEMO}`}
          lead={`A demo account. Who holds the name and which keys it has are read from the chain, not from us.`}
        >
          <Keys attempt={attempt} retry={retry} />
        </Section>

        <Section
          id="signatures"
          jp="しょめい"
          title="Signatures you can check yourself"
          lead="Your browser fetches each transaction's exact committed bytes, checks they are the transaction asked for, and verifies the post-quantum signature against the key registered on chain."
        >
          <div className={s.cards2}>
            {PROOFS.map((p) => (
              <Signature key={p.hash} p={p} attempt={attempt} />
            ))}
          </div>
        </Section>

        <Section
          id="qday"
          jp="まもり"
          title="A stolen classical key cannot act"
          lead="We gave an attacker the classical secp256k1 key of a fresh account with its ML-DSA-87 key registered, as the QoreChain Q-Day Drill does, and tried everything that key alone can do, while the owner was idle and while the owner kept using the app."
        >
          <Drill attempt={attempt} />
        </Section>

        <Section
          id="activity"
          jp="いま"
          title="Latest activity on our contracts"
          lead="Names, fingerprints, room key changes and capsules, as the chain recorded them. Most of it comes from our automated test runs, which make real testnet transactions."
        >
          <ActivityList attempt={attempt} retry={retry} />
        </Section>

        <Section
          id="never"
          jp="みえない"
          title="What the chain never sees"
          lead="Names, keys, fingerprints and payments are public on chain, as on any blockchain. What people seal is not."
        >
          <ul className={s.never}>
            <li>
              <Icon name="lock" size={16} /> Messages, files, payment notes, form answers, invoices and room messages.
              They are sealed in the sender&apos;s browser and stored, sealed, by Mizuhiki.
            </li>
            <li>
              <Icon name="lock" size={16} /> Who sent an anonymous message. It carries no account at all.
            </li>
            <li>
              <Icon name="lock" size={16} /> A payment&apos;s note. The amount, the sender and the recipient of a
              payment are public, as with any transfer; the note is sealed to the people it names.
            </li>
            <li>
              <Icon name="lock" size={16} /> Your recovery phrase and keys. They exist only on your devices.
            </li>
          </ul>
        </Section>
      </main>
      <SiteFooter />
    </div>
  );
}
