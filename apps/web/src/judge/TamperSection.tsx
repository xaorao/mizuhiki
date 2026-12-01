"use client";
/**
 * Section 4: change one byte of a sealed item, open it with a key that is not a reader, replay it for another use.
 * All of it runs in this browser, on `sealItem` and `openItem`, the product's own calls (tamper.ts).
 */
import { useEffect, useRef, useState } from "react";
import { Button, KeyKnot, StatusChip, TextArea } from "@mizuhiki/ui";
import { generateSealKeys } from "@qorechain/qoreseal";
import { CurlRow, Section, Verdict, type Outcome } from "./parts";
import {
  KINDS,
  flipByte,
  idOf,
  makeSample,
  regionAt,
  regionsOf,
  replaysFor,
  sweepEveryByte,
  tryOpen,
  type Attempt,
  type Sample,
  type SampleKind,
  type Sweep,
} from "./tamper";
import { hexGroups } from "./bytes";
import s from "./judge.module.css";

/** An attempt, in the words /judge shows it in. */
export function outcomeOf(a: Attempt): Outcome {
  return a.opened
    ? { opened: true, text: a.text }
    : { opened: false, product: { code: a.code, message: a.message }, qoreseal: a.qoreseal };
}

const MIN_CHARS = 4;
const DEFAULT_TEXT = "Hello Aria. This note was sealed on the check-it-yourself page.";
const n = (x: number) => x.toLocaleString("en-US");

interface ByteRun {
  at: number;
  region: string;
  was: string;
  now: string;
  idBefore: string;
  idAfter: string;
  attempts: { who: string; attempt: Attempt }[];
}

function ByteResult({ r, bytes }: { r: ByteRun; bytes: number }) {
  return (
    <div className={s.result} aria-live="polite" data-testid="byte-result">
      <p className={s.changed}>
        <b>What was changed.</b> Byte {n(r.at)} of {n(bytes)}, in the part called “{r.region}”, went from{" "}
        <code>{r.was}</code> to <code>{r.now}</code>: one bit.
      </p>
      <div className={s.knots} aria-label="The item's knot before and after the change">
        <figure>
          <KeyKnot fingerprint={r.idBefore} size={64} label="Knot of the sealed item as sealed" />
          <figcaption>
            As sealed
            <code>{r.idBefore.slice(0, 16)}…</code>
          </figcaption>
        </figure>
        <figure>
          <KeyKnot fingerprint={r.idAfter} size={64} label="Knot of the item with one byte changed" />
          <figcaption>
            One bit changed
            <code>{r.idAfter.slice(0, 16)}…</code>
          </figcaption>
        </figure>
      </div>
      <ul className={s.attempts} aria-label="Opening the changed copy">
        {r.attempts.map((a) => (
          <li key={a.who}>
            <b>{a.who}</b>
            <Verdict outcome={outcomeOf(a.attempt)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function SweepResult({ sweep }: { sweep: Sweep }) {
  const ok = sweep.opened === 0;
  return (
    <div className={s.result} aria-live="polite" data-testid="sweep-result">
      <StatusChip status={ok ? "ok" : "danger"}>
        {ok
          ? `All ${n(sweep.total)} one-byte changes were refused`
          : `${n(sweep.opened)} of ${n(sweep.total)} changed copies OPENED: this would be a bug`}
      </StatusChip>
      <p className={s.small}>
        Each byte of the envelope was changed on its own, one bit, and the copy was opened with reader 1&apos;s key. By
        the product&apos;s own code:{" "}
        {Object.entries(sweep.byCode)
          .sort((a, b) => b[1] - a[1])
          .map(([c, k]) => `${n(k)} ${c}`)
          .join(", ")}
        . Opened: {n(sweep.opened)}.
      </p>
      <ul className={s.regions} aria-label="Result by part of the envelope">
        {sweep.byRegion.map(({ region, tried, refused }) => (
          <li key={region.id}>
            <span>{region.label}</span>
            <span className={s.small}>
              bytes {n(region.from)}–{n(region.to - 1)}
            </span>
            <span>
              {n(refused)} of {n(tried)} refused
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TamperSection({ fromPart1 }: { fromPart1: string | null }) {
  const [kind, setKind] = useState<SampleKind>("message");
  const [text, setText] = useState(DEFAULT_TEXT);
  const [sample, setSample] = useState<Sample | null>(null);
  const [sealing, setSealing] = useState(false);
  const [at, setAt] = useState(1700);
  const [byteRun, setByteRun] = useState<ByteRun | null>(null);
  const [stranger, setStranger] = useState<Attempt | null>(null);
  const [replays, setReplays] = useState<{ id: string; title: string; asIf: string; attempt: Attempt }[] | null>(null);
  const [sweep, setSweep] = useState<Sweep | null>(null);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const stop = useRef(false);
  useEffect(
    () => () => {
      stop.current = true;
    },
    [],
  );

  const regions = sample ? regionsOf(sample.sealed.envelope) : [];
  const size = sample?.sealed.envelope.length ?? 0;
  const region = sample ? regionAt(regions, at) : undefined;
  const tooShort = text.trim().length < MIN_CHARS;

  const seal = () => {
    setSealing(true);
    // Let the button show its busy state before the (synchronous) sealing blocks the thread.
    setTimeout(() => {
      const next = makeSample(kind, text.trim());
      setSample(next);
      setByteRun(null);
      setStranger(null);
      setReplays(null);
      setSweep(null);
      setProgress(null);
      const cipher = regionsOf(next.sealed.envelope).find((r) => r.id === "cipher");
      setAt(cipher ? cipher.from + 5 : 0);
      setSealing(false);
    }, 20);
  };

  const changeByte = () => {
    if (!sample) return;
    const env = sample.sealed.envelope;
    const bad = flipByte(env, at);
    const hex = (x: number) => x.toString(16).padStart(2, "0");
    setByteRun({
      at,
      region: region?.label ?? "the envelope",
      was: `0x${hex(env[at] ?? 0)}`,
      now: `0x${hex(bad[at] ?? 0)}`,
      idBefore: idOf(env),
      idAfter: idOf(bad),
      attempts: [
        { who: "Reader 1's key", attempt: tryOpen(sample, bad, { keys: sample.readers[0] }) },
        { who: "Reader 2's key", attempt: tryOpen(sample, bad, { keys: sample.readers[1] }) },
      ],
    });
  };

  const runSweep = async () => {
    if (!sample) return;
    stop.current = false;
    setSweep(null);
    setProgress([0, sample.sealed.envelope.length]);
    const r = await sweepEveryByte(
      sample,
      (d, t) => setProgress([d, t]),
      () => stop.current,
    );
    setProgress(null);
    if (r) setSweep(r);
  };

  const useStranger = () => {
    if (sample) setStranger(tryOpen(sample, sample.sealed.envelope, { keys: generateSealKeys() }));
  };

  const replay = () => {
    if (!sample) return;
    setReplays(
      replaysFor(sample).map((r) => ({
        id: r.id,
        title: r.title,
        asIf: r.asIf,
        attempt: tryOpen(sample, sample.sealed.envelope, r.how),
      })),
    );
  };

  const control1 = sample ? tryOpen(sample, sample.sealed.envelope, { keys: sample.readers[0] }) : null;
  const control2 = sample ? tryOpen(sample, sample.sealed.envelope, { keys: sample.readers[1] }) : null;

  return (
    <Section
      id="tamper"
      jp="いじる"
      title="Change one byte, use the wrong key, replay it"
      lead={
        <>
          Aria&apos;s copy from part 1 opens only for her, so refusing it would prove nothing about a changed byte. So
          this part seals something here, with <code>sealItem</code>, the call every send in the product makes, for two
          readers whose keys this browser holds. First you see that it opens. Then it is changed, opened by a key that
          is not a reader, and replayed for another use, and QoreSeal says why each time, in its own words.
        </>
      }
      where={["browser"]}
    >
      <div className={s.panel}>
        <h3>1. Seal something here</h3>
        <fieldset className={s.choice}>
          <legend>What is sealed</legend>
          {(Object.keys(KINDS) as SampleKind[]).map((k) => (
            <label key={k}>
              <input
                type="radio"
                name="tamper-kind"
                checked={kind === k}
                onChange={() => setKind(k)}
                disabled={sealing}
              />
              <span>
                {KINDS[k].label}
                <small>{KINDS[k].blurb}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <div className={s.full}>
          <TextArea
            label="The text to seal"
            value={text}
            maxLength={300}
            rows={2}
            onChange={(e) => setText(e.target.value)}
            hint={`At least ${MIN_CHARS} characters.`}
            disabled={sealing}
          />
        </div>
        <div className={s.row}>
          <Button icon="lock" variant="cord" busy={sealing} disabled={tooShort} onClick={seal}>
            {sample ? "Seal it again" : "Seal it here"}
          </Button>
          {fromPart1 && fromPart1 !== text ? (
            <Button variant="line" size="sm" icon="send" onClick={() => setText(fromPart1)}>
              Use the message from part 1
            </Button>
          ) : null}
        </div>
        {sample && control1 && control2 ? (
          <div className={s.result} data-testid="sample" aria-live="polite">
            <p className={s.small}>
              Sealed to 2 readers: <b>{n(size)} bytes</b>, id <code>{idOf(sample.sealed.envelope).slice(0, 16)}…</code>,
              purpose <code>{sample.purpose}</code>
              {sample.context ? (
                <>
                  , context <code>{sample.context}</code>
                </>
              ) : (
                ", no context"
              )}
              .
            </p>
            <ul className={s.attempts} aria-label="The untouched copy">
              <li>
                <b>Reader 1&apos;s key</b>
                <Verdict outcome={outcomeOf(control1)} shouldOpen />
              </li>
              <li>
                <b>Reader 2&apos;s key</b>
                <Verdict outcome={outcomeOf(control2)} shouldOpen />
              </li>
            </ul>
            <details className={s.bytes}>
              <summary>The sealed bytes, as hex</summary>
              <pre className={s.hex} tabIndex={0} aria-label="The sealed bytes as hex">
                {hexGroups(sample.sealed.envelope)}
              </pre>
            </details>
          </div>
        ) : null}
      </div>

      <ol className={[s.attacks, s.tamperGrid].join(" ")} aria-label="Things to try">
        <li className={[s.panel, s.attack].join(" ")} data-testid="try-byte">
          <h3>2. Change one byte</h3>
          <p>
            One bit of one byte of the sealed envelope is flipped, and the copy is opened with each reader&apos;s own
            key.
          </p>
          <label className={s.byteField}>
            <span>Byte number, 0 to {sample ? n(size - 1) : "…"}</span>
            <input
              type="number"
              min={0}
              max={Math.max(0, size - 1)}
              value={at}
              disabled={!sample}
              onChange={(e) =>
                setAt(Math.min(Math.max(0, Math.floor(Number(e.target.value) || 0)), Math.max(0, size - 1)))
              }
            />
          </label>
          <p className={s.small}>
            {region ? `That byte is in “${region.label}”: ${region.what}.` : "Seal something first."}
          </p>
          {sample ? (
            <div className={s.chips} role="group" aria-label="Pick a part of the envelope">
              {regions
                .filter((r) => r.id !== "count" && !r.id.startsWith("hint"))
                .map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className={region?.id === r.id ? s.chipOn : s.chip}
                    aria-pressed={region?.id === r.id}
                    onClick={() => setAt(Math.floor((r.from + r.to) / 2))}
                  >
                    {r.label}
                  </button>
                ))}
            </div>
          ) : null}
          <div className={s.row}>
            <Button variant="cord" icon="alert" disabled={!sample} onClick={changeByte}>
              Change it and try to open
            </Button>
          </div>
          {byteRun ? <ByteResult r={byteRun} bytes={size} /> : null}
          <div className={s.sweep}>
            <p className={s.small}>
              Or try every byte, one after another: {sample ? n(size) : "all"} copies, each opened with reader 1&apos;s
              key. It takes a few seconds.
            </p>
            <div className={s.row}>
              <Button
                variant="line"
                icon="search"
                disabled={!sample || progress !== null}
                busy={progress !== null}
                onClick={() => void runSweep()}
              >
                Try every byte
              </Button>
              {progress ? (
                <Button
                  variant="quiet"
                  size="sm"
                  onClick={() => {
                    stop.current = true;
                  }}
                >
                  Stop
                </Button>
              ) : null}
            </div>
            {progress ? (
              <p className={s.steps} role="status">
                <span className={s.spin} aria-hidden="true" /> {n(progress[0])} of {n(progress[1])}…
              </p>
            ) : null}
            {sweep ? <SweepResult sweep={sweep} /> : null}
          </div>
        </li>

        <li className={[s.panel, s.attack].join(" ")} data-testid="try-stranger">
          <h3>3. A key that is not a reader</h3>
          <p>
            A new ML-KEM-1024 and X25519 key is made in your browser just now and used to open the untouched copy. The
            envelope names no readers, so QoreSeal tries every entry and none opens.
          </p>
          <Button variant="cord" icon="key" disabled={!sample} onClick={useStranger}>
            Try a stranger&apos;s key
          </Button>
          {stranger ? (
            <div className={s.result} aria-live="polite" data-testid="stranger-result">
              <Verdict outcome={outcomeOf(stranger)} />
            </div>
          ) : null}
        </li>

        <li className={[s.panel, s.attack].join(" ")} data-testid="try-replay">
          <h3>4. Replay it for another use</h3>
          <p>
            Reader 1&apos;s own, correct key, with one thing about the use changed: the purpose, the network or the
            context. Purpose, chain id and context are part of what the item was sealed for.
          </p>
          <Button variant="cord" icon="refresh" disabled={!sample} onClick={replay}>
            Replay it {sample ? replaysFor(sample).length : 5} ways
          </Button>
          {replays ? (
            <ul className={s.attempts} aria-label="Replays" data-testid="replay-result">
              {replays.map((r) => (
                <li key={r.id}>
                  <b>{r.title}</b>
                  <span className={s.small}>{r.asIf}</span>
                  <Verdict outcome={outcomeOf(r.attempt)} />
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      </ol>
      <CurlRow
        label="Run the same refusals from the repository"
        command="pnpm exec vitest run --project unit packages/core/test/openitem.test.ts"
      />
      <p className={s.note}>
        Nothing is sent anywhere in this part. Not shown: a refusal of Aria&apos;s own stored copy, which needs her key,
        and the same one-byte test on the room key envelopes, which is in part 5.
      </p>
    </Section>
  );
}
