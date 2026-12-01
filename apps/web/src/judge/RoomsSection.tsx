"use client";
/**
 * Section 5: remove a member, and the next message does not open for them. Two halves, each said plainly:
 * A runs in this browser with three throwaway people, on the room engine's own sealing code (roomsRun.ts); B is a run
 * that really happened on QoreChain testnet, recorded in apps/web/public/evidence/room-removal.json, read back from
 * the chain and opened with the keys the record publishes (roomsRecord.ts).
 */
import { useCallback, useState } from "react";
import { Button, Icon, KeyKnot, Skeleton, StatusChip } from "@mizuhiki/ui";
import { NETWORK, explorerAddress, mizuhikiRegistryAbi } from "@mizuhiki/chain";
import { fromBase64Url, sha256Hex } from "@mizuhiki/core";
import { encodeFunctionData } from "viem";
import { useRead } from "./hooks";
import { CurlRow, Section, Tags, Unreachable, Verdict, type Outcome } from "./parts";
import {
  NAMES,
  openKeyAs,
  openPostAs,
  openPostForcing,
  openPostRelabelled,
  personOf,
  post,
  remove,
  startRun,
  type Name,
  type Opened,
  type Run,
} from "./roomsRun";
import { checkRecord, loadRecord, readChainFacts, tries, type RecordFile } from "./roomsRecord";
import { Tiles, Timeline } from "./RecordTimeline";
import s from "./judge.module.css";

const short = (a: string, head = 12, tail = 6) =>
  a.length > head + tail + 1 ? `${a.slice(0, head)}…${a.slice(-tail)}` : a;

const FIRST = "Welcome, both of you. The offer figures for the Lindqvist account are below.";
const SECOND = "Cleo is out of the room. From here: our floor is 84,000 and we do not go under it.";

/** Run `fn` after the browser has painted, so a busy button shows before the (synchronous) crypto blocks the thread. */
const later = (fn: () => void) => setTimeout(fn, 30);

export const asVerdict = (o: Opened): Outcome =>
  o.opened
    ? { opened: true, text: o.text }
    : { opened: false, qoreseal: o.qoreseal ?? { code: o.code, message: o.message } };

// ---- A: in this browser ------------------------------------------------------------------------------------------

type Item = { key: string; label: string; open: (who: Name) => Opened; members: Name[] };

function items(run: Run): Item[] {
  const out: Item[] = [];
  for (const e of run.epochs) {
    out.push({
      key: `key${e.epoch}`,
      label: `Epoch ${e.epoch} room key (sealed to ${e.members.length})`,
      open: (who) => openKeyAs(run, who, e),
      members: e.members,
    });
    for (const p of run.posts.filter((x) => x.epoch === e.epoch))
      out.push({
        key: `msg${p.id.slice(0, 8)}`,
        label: `Message in epoch ${e.epoch}: “${p.text.slice(0, 34)}…”`,
        open: (who) => openPostAs(run, who, p),
        members: e.members,
      });
  }
  return out;
}

function Cell({ o, shouldOpen }: { o: Opened; shouldOpen: boolean }) {
  const ok = o.opened === shouldOpen;
  return (
    <span className={s.cell}>
      <StatusChip status={ok ? "ok" : "danger"}>{o.opened ? "Opens" : "Refused"}</StatusChip>
      {!o.opened ? <span className={s.codeLine}>{o.code}</span> : null}
    </span>
  );
}

function Matrix({ run }: { run: Run }) {
  const rows = items(run);
  return (
    <ul className={s.matrix} aria-label="Who can open what" data-testid="matrix">
      <li className={s.head}>
        <span />
        {NAMES.map((n) => (
          <span key={n}>{n}</span>
        ))}
      </li>
      {rows.map((it) => (
        <li key={it.key}>
          <span className={s.label}>{it.label}</span>
          {NAMES.map((n) => (
            <span key={n} className={s.mcell} data-who={n}>
              <span className={s.sub}>{n}</span>
              <Cell o={it.open(n)} shouldOpen={it.members.includes(n)} />
            </span>
          ))}
        </li>
      ))}
    </ul>
  );
}

function CleoTries({ run }: { run: Run }) {
  const second = run.posts[1];
  const last = run.epochs[run.epochs.length - 1];
  if (!second || !last) return null;
  const cleo = personOf(run, "Cleo");
  const kept = [...cleo.keys.keys()].join(", ");
  const rows: { id: string; label: string; asIf: string; o: Opened }[] = [
    {
      id: "key",
      label: "Open the epoch 2 room key with her own sealing key",
      asIf: "the key is sealed to Ana and Ben only",
      o: openKeyAs(run, "Cleo", last),
    },
    {
      id: "held",
      label: "Open the epoch 2 message with the room keys she holds",
      asIf: `she holds the key of epoch ${kept} only`,
      o: openPostAs(run, "Cleo", second),
    },
    {
      id: "forced",
      label: "Use her epoch 1 key on the epoch 2 message anyway",
      asIf: "her old key, whatever epoch the message names",
      o: openPostForcing(run, second, cleo.keys.get(1n) as Uint8Array),
    },
    {
      id: "relabel",
      label: "Relabel the message as epoch 1, so her key is looked up",
      asIf: "the epoch number in the message's header changed from 2 to 1",
      o: openPostRelabelled(run, "Cleo", second, 1),
    },
  ];
  return (
    <div className={s.result} data-testid="cleo-tries" aria-live="polite">
      <h4>What Cleo tries, with every key she has</h4>
      <ul className={s.attempts} aria-label="Cleo's attempts">
        {rows.map((r) => (
          <li key={r.id}>
            <b>{r.label}</b>
            <span className={s.small}>{r.asIf}</span>
            <Verdict outcome={asVerdict(r.o)} />
          </li>
        ))}
      </ul>
      <p className={s.small}>
        She still opens the epoch 1 message, as the table shows: she was a member then, and removing her does not take
        back what she already could read. It decides what comes next.
      </p>
    </div>
  );
}

function BrowserRun() {
  const [run, setRun] = useState<Run | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const stage = !run ? 0 : run.epochs.length === 1 ? (run.posts.length === 0 ? 1 : 2) : run.posts.length < 2 ? 3 : 4;

  const step = (name: string, fn: () => Run) => {
    setBusy(name);
    later(() => {
      try {
        setRun(fn());
      } finally {
        setBusy(null);
      }
    });
  };

  const steps: { n: number; label: string; icon: "plus" | "send" | "trash"; go: () => void }[] = [
    { n: 1, label: "Start the room", icon: "plus", go: () => step("1", startRun) },
    { n: 2, label: "Ana writes (epoch 1)", icon: "send", go: () => step("2", () => post(run as Run, "Ana", FIRST)) },
    { n: 3, label: "Remove Cleo", icon: "trash", go: () => step("3", () => remove(run as Run, "Cleo")) },
    {
      n: 4,
      label: "Ana writes again (epoch 2)",
      icon: "send",
      go: () => step("4", () => post(run as Run, "Ana", SECOND)),
    },
  ];

  return (
    <div className={s.panel} data-testid="rooms-browser">
      <h3>A. Run it here, with three people made in this browser</h3>
      <Tags where={["browser"]} />
      <p>
        Ana, Ben and Cleo are throwaway accounts made on this page. The steps below call the functions{" "}
        <code>rooms/engine.ts</code> calls to start a room, change who is in it, send a message and open one (they live
        in <code>rooms/crypto.ts</code>): QoreSeal seals each epoch&apos;s room key to that epoch&apos;s members and to
        nobody else, and each message is signed by its author and sealed under the epoch&apos;s key. What is left out is
        what needs the network: reading people&apos;s keys from QoreChain, storing blobs on our server, and recording
        the epoch on the registry. Part B has all of that.
      </p>
      <ol className={s.stepsList} aria-label="Steps">
        {steps.map((st) => (
          <li key={st.n}>
            <Button
              variant={stage + 1 === st.n ? "cord" : "line"}
              icon={st.icon}
              busy={busy === String(st.n)}
              disabled={busy !== null || stage + 1 !== st.n}
              onClick={st.go}
            >
              {st.n}. {st.label}
            </Button>
            {stage >= st.n ? <StatusChip status="ok">Done</StatusChip> : null}
          </li>
        ))}
        {run ? (
          <li>
            <Button variant="quiet" size="sm" icon="refresh" disabled={busy !== null} onClick={() => setRun(null)}>
              Start over
            </Button>
          </li>
        ) : null}
      </ol>
      {run ? (
        <>
          <ul className={s.people} aria-label="The three people">
            {run.people.map((p) => (
              <li key={p.name} data-testid={`person-${p.name}`}>
                <KeyKnot
                  fingerprint={sha256Hex(p.account.seal.mlkemPublicKey)}
                  size={44}
                  label={`Knot of ${p.name}'s sealing key`}
                />
                <span>
                  <b>{p.name}</b>
                  <span className={s.small}>
                    {p.name === "Ana" ? "owner" : "member"}
                    {stage >= 3 && p.name === "Cleo" ? ", removed" : ""}
                  </span>
                  <span className={s.small}>holds the key of epoch {[...p.keys.keys()].join(" and ") || "none"}</span>
                </span>
              </li>
            ))}
          </ul>
          <dl className={s.facts}>
            {run.epochs.map((e) => (
              <div key={e.epoch}>
                <dt>Epoch {e.epoch} on the registry would hold</dt>
                <dd>
                  <code>{short(e.membershipHash, 10, 6)}</code> for {e.members.join(", ")}
                </dd>
              </div>
            ))}
          </dl>
          <Matrix run={run} />
          <p className={s.small}>
            Green is what should happen: the people in an epoch open it, and a removed person is refused.
          </p>
          {stage === 4 ? <CleoTries run={run} /> : null}
        </>
      ) : (
        <p className={s.empty}>
          <Icon name="users" size={22} />
          <br />
          Start the room to see who can open what.
        </p>
      )}
    </div>
  );
}

// ---- B: the recorded run on testnet --------------------------------------------------------------------------------

type Loaded = { rec: RecordFile; chain: Awaited<ReturnType<typeof readChainFacts>> };

async function loadAll(): Promise<Loaded> {
  const rec = await loadRecord();
  return { rec, chain: await readChainFacts(rec) };
}

function RecordedRun({ attempt, retry }: { attempt: number; retry: () => void }) {
  const read = useCallback(loadAll, []);
  const st = useRead(read, attempt);
  const [tried, setTried] = useState<ReturnType<typeof tries> | null>(null);

  return (
    <div className={s.panel} data-testid="rooms-recorded">
      <h3>B. The same, as it happened on QoreChain testnet</h3>
      <Tags where={["chain", "browser"]} />
      <p>
        A room was really created on MizuhikiRegistry for three throwaway accounts, one was removed, and the key was
        rotated on chain, each step signed with ML-DSA-87 and checked by the contract. This is the record of that run.
        Your browser reads the room back from both QoreChain nodes and compares it with the record, then lets you try to
        open the next message as the removed member.
      </p>
      {st.s === "loading" ? (
        <Skeleton lines={5} height={220} />
      ) : st.s === "offline" ? (
        <Unreachable what="QoreChain" onRetry={retry} />
      ) : st.s === "failed" ? (
        <p className={s.bad} role="alert">
          {st.why}
        </p>
      ) : (
        <RecordedBody rec={st.v.rec} chain={st.v.chain} tried={tried} setTried={setTried} />
      )}
    </div>
  );
}

function RecordedBody({
  rec,
  chain,
  tried,
  setTried,
}: {
  rec: RecordFile;
  chain: Loaded["chain"];
  tried: ReturnType<typeof tries> | null;
  setTried: (t: ReturnType<typeof tries>) => void;
}) {
  const checks = checkRecord(rec, chain);
  const allOk = checks.every((c) => c.ok);
  const [e1, e2] = rec.epochs;
  const rid = rec.roomIdBytes32 as `0x${string}`;
  const call = encodeFunctionData({ abi: mizuhikiRegistryAbi, functionName: "rooms", args: [rid] });
  const curl = `curl -s ${NETWORK.evmRpc} -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":"${rec.registry}","data":"${call}"},"latest"]}'`;
  const matched = checks.filter((c) => c.ok).length;
  const refusedN = tried ? tried.attacks.filter((a) => !a.outcome.opened).length : 0;
  return (
    <>
      <Tiles
        items={[
          {
            label: "Epoch the chain holds",
            value: String(chain.room.epoch),
            good: chain.room.epoch === BigInt(e2.epoch),
          },
          { label: "People the key is sealed to", value: `${e2.members.length} of ${e1.members.length}`, good: null },
          { label: "Record matches QoreChain", value: `${matched} of ${checks.length}`, good: allOk },
          {
            label: "Cleo's attempts refused",
            value: tried ? `${refusedN} of ${tried.attacks.length}` : "not run",
            good: tried ? refusedN === tried.attacks.length : null,
          },
        ]}
      />
      <Timeline rec={rec} />
      <dl className={s.facts}>
        <div>
          <dt>Room</dt>
          <dd>
            <code>{short(rec.roomId, 14, 6)}</code>
          </dd>
        </div>
        <div>
          <dt>People</dt>
          <dd>
            {rec.people.map((p, i) => (
              <span key={p.name}>
                {i > 0 ? ", " : ""}
                <a className={s.link} href={explorerAddress(p.address)} target="_blank" rel="noreferrer">
                  {p.name} <Icon name="share" size={12} />
                </a>
              </span>
            ))}
          </dd>
        </div>
        <div>
          <dt>Read</dt>
          <dd>
            {chain.check.nodes === 2 ? "on both QoreChain nodes" : "on one node"}, block{" "}
            {chain.check.height.toLocaleString("en-US")}
          </dd>
        </div>
      </dl>

      <ul className={s.checks} aria-label="The record against QoreChain" data-testid="record-checks">
        {checks.map((c) => (
          <li key={c.id}>
            <StatusChip status={c.ok ? "ok" : "danger"}>{c.ok ? "Matches" : "DOES NOT MATCH"}</StatusChip>
            <span>
              <b>{c.label}.</b> {c.detail}.
            </span>
          </li>
        ))}
      </ul>
      <StatusChip status={allOk ? "ok" : "danger"}>
        {allOk ? "The record is what QoreChain holds" : "The record does not match QoreChain"}
      </StatusChip>
      <CurlRow label="Read the room's record on QoreChain yourself (epoch, hashes)" command={curl} />

      <div className={s.row}>
        <Button
          variant="cord"
          icon="key"
          disabled={!allOk}
          onClick={() => setTried(tries(rec, chain.authorKey.publicKey ?? null))}
        >
          Try it as Cleo, with her keys
        </Button>
      </div>
      <p className={s.small}>
        Cleo&apos;s sealing key and the room key of epoch 1 she kept are published in the record on purpose (the
        accounts are throwaway). Ana&apos;s and Ben&apos;s sealing keys are there too, so you can see the same message
        open for them.
      </p>
      {tried ? (
        <div className={s.result} aria-live="polite" data-testid="recorded-tries">
          <h4>Controls: these must open</h4>
          <ul className={s.attempts} aria-label="Controls">
            {tried.controls.map((t) => (
              <li key={t.id} data-testid={`try-${t.id}`}>
                <b>{t.label}</b>
                <Verdict outcome={asVerdict(t.outcome)} shouldOpen />
              </li>
            ))}
          </ul>
          <h4>Cleo&apos;s attempts: these must be refused</h4>
          <ul className={s.attempts} aria-label="Cleo's attempts on the recorded room">
            {tried.attacks.map((t) => (
              <li key={t.id} data-testid={`try-${t.id}`}>
                <b>{t.label}</b>
                <span className={s.small}>{t.asIf}</span>
                <Verdict outcome={asVerdict(t.outcome)} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <details className={s.bytes}>
        <summary>The record&apos;s bytes</summary>
        <p className={s.small}>
          Epoch 2&apos;s key envelope is {fromBase64Url(e2.envelope).length.toLocaleString("en-US")} bytes, the message{" "}
          {fromBase64Url(rec.messages[1].blob).length.toLocaleString("en-US")} bytes. The whole record is{" "}
          <a href="/evidence/room-removal.json">room-removal.json</a>.
        </p>
      </details>
      <p className={s.small}>
        What this record does not show:
        {rec.notRecorded.map((n) => ` ${n}`).join("")} It is one run, and it is a recording: the live room cannot be
        changed from this page.
      </p>
    </>
  );
}

export function RoomsSection({ attempt, retry }: { attempt: number; retry: () => void }) {
  return (
    <Section
      id="rooms"
      jp="へや"
      title="Remove a member: the next message does not open for them"
      lead={
        <>
          A room has one key for each stretch of its life, called an epoch. Whenever someone is removed, a new key is
          made and sealed to the people who are left. The removed person keeps what they could already read, and has no
          way to open anything after. Two things below: the run here, in your browser, and the same thing as it really
          happened on QoreChain.
        </>
      }
      where={["browser", "chain"]}
    >
      <BrowserRun />
      <RecordedRun attempt={attempt} retry={retry} />
    </Section>
  );
}
