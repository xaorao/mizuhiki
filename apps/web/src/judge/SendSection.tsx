"use client";
/**
 * Section 1: send @aria a real sealed message through the public page's own send path (`sendSealed`, the function the
 * message sheet calls), then ask our API for the copy it stored under the id on the receipt and show those bytes.
 */
import { useCallback, useState } from "react";
import { Button, Icon, LockLine, Oops, Readers, Receipt, Skeleton, StatusChip, TextArea } from "@mizuhiki/ui";
import { API_URL, api } from "@/lib/api";
import { SEND_STEP_LABEL, SendFailure, keyCheckLine, sendSealed, type SendResult } from "@/lib/send";
import { verifyPage } from "@/public/verifyPage";
import { failureText } from "@/lib/failure";
import { hexGroups, TRACE_WINDOW } from "./bytes";
import { useRead } from "./hooks";
import { CurlRow, Section, Unreachable } from "./parts";
import { analyseStored, passLabelsFor } from "./stored";
import type { Served } from "./lies";
import s from "./judge.module.css";

const NAME = "aria";
export const MIN_CHARS = TRACE_WINDOW;
const DEFAULT_TEXT = "Hello Aria. This note was sealed on the check-it-yourself page.";

interface Sent {
  result: SendResult;
  text: string;
  at: Date;
}

const bits = (n: number) => n.toFixed(2);

function Stored({ sent, aria }: { sent: Sent; aria: Served }) {
  const read = useCallback(() => api.blob(sent.result.hash), [sent.result.hash]);
  const [attempt, setAttempt] = useState(0);
  const st = useRead(read, attempt);
  const url = `${API_URL}/blobs/${sent.result.hash}`;
  return (
    <div className={s.panel} aria-live="polite" data-testid="stored">
      <h3>What our server stored</h3>
      {st.s === "loading" ? (
        <Skeleton lines={4} height={200} />
      ) : st.s !== "ok" ? (
        <>
          <p className={s.bad}>
            {st.s === "offline" ? "Our server could not be reached for its copy." : st.why} Your message was stored:
            only the look at it failed.
          </p>
          <Button size="sm" variant="line" icon="refresh" onClick={() => setAttempt((x) => x + 1)}>
            Fetch it again
          </Button>
        </>
      ) : (
        <StoredBytes bytes={st.v} sent={sent} url={url} aria={aria} />
      )}
    </div>
  );
}

function StoredBytes({ bytes, sent, url, aria }: { bytes: Uint8Array; sent: Sent; url: string; aria: Served }) {
  const a = analyseStored(bytes, sent.text, sent.result.hash);
  const passes = passLabelsFor(aria.record.body, sent.at);
  const plainBytes = new TextEncoder().encode(sent.text).length;
  return (
    <>
      <p className={s.small}>
        Fetched just now from <code>GET /blobs/{sent.result.hash.slice(0, 12)}…</code>, the id on your receipt:{" "}
        <b>{a.size.toLocaleString("en-US")} bytes</b>, shown whole as hex.
      </p>
      <pre className={s.hex} tabIndex={0} aria-label="The bytes our server stored, as hex" data-testid="stored-hex">
        {hexGroups(bytes)}
      </pre>
      <ul className={s.checks} aria-label="What your browser found in those bytes">
        <li>
          <StatusChip status={a.hashMatches ? "ok" : "danger"}>
            {a.hashMatches ? "It is the copy you sealed" : "It is NOT the copy you sealed"}
          </StatusChip>
          <span>
            Its SHA-256, computed here, is <code>{a.sha256.slice(0, 16)}…</code>
            {a.hashMatches ? ", the id on your receipt." : ", not the id on your receipt."}
          </span>
        </li>
        <li>
          {a.trace === "too-short" ? (
            <StatusChip status="info">Message too short to search for</StatusChip>
          ) : a.trace === null ? (
            <StatusChip status="ok">No trace of your message</StatusChip>
          ) : (
            <StatusChip status="danger">Your message is in there</StatusChip>
          )}
          <span>
            {a.trace === "too-short"
              ? `A message under ${TRACE_WINDOW} bytes would turn up in noise by chance.`
              : a.trace === null
                ? `Searched for your ${plainBytes} bytes, and for every ${TRACE_WINDOW}-byte run of them.`
                : `A run of it sits at byte ${a.trace.at}.`}
          </span>
        </li>
        <li>
          <StatusChip status={a.entropy.stored > 7.5 ? "ok" : "danger"}>Looks like noise</StatusChip>
          <span>
            {bits(a.entropy.stored)} of 8 bits per byte. Your own message, as it was typed: {bits(a.entropy.plain)}.
          </span>
        </li>
        <li>
          <StatusChip status={a.stranger.opened ? "danger" : "ok"}>
            {a.stranger.opened ? "A stranger's key opened it" : "A stranger's key does not open it"}
          </StatusChip>
          <span>Tried a key made in your browser a moment ago: “{a.stranger.message}”</span>
        </li>
        {a.header ? (
          <li>
            <StatusChip status={a.header.readers === 1 + passes.length ? "ok" : "danger"}>
              {a.header.readers === 1 + passes.length
                ? "Readers match her signed page"
                : "More or fewer readers than her page names"}
            </StatusChip>
            <span>
              Its header, which anyone can read: sealed to {a.header.readers}{" "}
              {a.header.readers === 1 ? "reader" : "readers"},{" "}
              {a.header.anonymous ? "with no hints about who they are" : "named"}. Her signed page names{" "}
              {1 + passes.length}: her own key
              {passes.length > 0
                ? ` and ${passes.length === 1 ? "a pass key" : "pass keys"} she authorised (${passes.map((l) => `“${l}”`).join(", ")}).`
                : "."}
            </span>
          </li>
        ) : null}
      </ul>
      <CurlRow label="Fetch the same bytes yourself" command={`curl -s ${url} | xxd -p | head -n 6`} />
      <p className={s.small}>
        What this does not show: that nobody holds Aria&apos;s recovery phrase. It shows our copy is sealed, is exactly
        what your browser made, and does not open to any key but hers.
      </p>
    </>
  );
}

export function SendSection({
  aria,
  attempt,
  retry,
  onSent,
}: {
  aria: Served;
  attempt: number;
  retry: () => void;
  onSent?: (text: string) => void;
}) {
  const check = useCallback(() => verifyPage(NAME, aria).then(() => true as const), [aria]);
  const page = useRead(check, attempt);
  const [text, setText] = useState(DEFAULT_TEXT);
  const [phase, setPhase] = useState<"compose" | "sending" | "done">("compose");
  const [step, setStep] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  const display = aria.record.body.displayName || NAME;
  const first = display.split(" ")[0] ?? display;
  const tooShort = text.trim().length < MIN_CHARS;

  const send = async () => {
    setPhase("sending");
    setFailure(null);
    setStep("Reading the sealing key from QoreChain");
    try {
      const result = await sendSealed({
        to: { address: aria.registry.owner, card: aria.card },
        text: text.trim(),
        contact: "",
        files: [],
        maxFileBytes: 0,
        onStep: (k) => setStep(SEND_STEP_LABEL[k]),
      });
      setSent({ result, text: text.trim(), at: new Date() });
      setPhase("done");
      onSent?.(text.trim());
    } catch (e) {
      setFailure(
        e instanceof SendFailure
          ? e.message
          : failureText(e, "This browser could not seal it. Nothing left your device."),
      );
      setPhase("compose");
    }
  };

  const composer =
    phase === "done" && sent ? (
      <div className={s.panel} data-testid="receipt">
        <h3>What you sent</h3>
        <p className={s.said}>
          <small>Plain text, on your device only</small>
          {sent.text}
        </p>
        <Receipt
          title={`Sealed for ${first}`}
          when={sent.at.toLocaleString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
          lines={[
            { term: "What", value: "Private message" },
            { term: "Readers", value: `${display} @${NAME}` },
            { term: "Sender", value: "Anonymous" },
            ...((c) => (c ? [{ term: "Keys checked", value: c }] : []))(keyCheckLine(sent.result.keyCheck)),
            { term: "On chain", value: "Nothing" },
            {
              term: "Kept until",
              value: new Date(sent.result.expiresAt).toLocaleDateString("en-GB", {
                day: "numeric",
                month: "short",
                year: "numeric",
              }),
            },
          ]}
          hash={sent.result.hash}
        />
        <Button
          variant="line"
          icon="send"
          onClick={() => {
            setSent(null);
            setPhase("compose");
          }}
        >
          Send another
        </Button>
      </div>
    ) : (
      <form
        className={s.panel}
        onSubmit={(e) => {
          e.preventDefault();
          if (!tooShort && phase === "compose" && page.s === "ok") void send();
        }}
      >
        <h3>
          Write to {display} <span lang="ja">@{NAME}</span>
        </h3>
        {page.s === "loading" ? (
          <p className={s.steps}>
            <span className={s.spin} aria-hidden="true" /> Checking @{NAME}&apos;s key on QoreChain…
          </p>
        ) : page.s === "ok" ? (
          <StatusChip status="ok">This page really is @{NAME}&apos;s, checked on QoreChain just now</StatusChip>
        ) : page.s === "offline" ? (
          <Unreachable what="QoreChain" onRetry={retry} />
        ) : (
          <Oops title="This page could not be verified">{page.why} Nothing can be sent from here.</Oops>
        )}
        <Readers readers={[{ label: `${display} @${NAME}` }]} />
        <TextArea
          label={`Message to ${first}`}
          value={text}
          maxLength={500}
          rows={3}
          onChange={(e) => setText(e.target.value)}
          hint={`At least ${MIN_CHARS} characters, so the search for traces below means something.`}
          disabled={phase === "sending"}
        />
        {failure ? <Oops title="Not sent">{failure}</Oops> : null}
        {phase === "sending" ? (
          <p className={s.steps} role="status">
            <span className={s.spin} aria-hidden="true" /> {step}…
          </p>
        ) : null}
        <Button
          type="submit"
          variant="cord"
          size="lg"
          icon="lock"
          busy={phase === "sending"}
          disabled={tooShort || page.s !== "ok"}
        >
          Seal and send to @{NAME}
        </Button>
        <LockLine>
          Sealed in this browser with {first}&apos;s key from QoreChain. This is a real send: it lands in her demo
          inbox.
        </LockLine>
      </form>
    );

  return (
    <Section
      id="send"
      jp="おくる"
      title="Send Aria a sealed message, then look at what our server got"
      lead={
        <>
          This is the public page&apos;s own send path. Your browser checks @{NAME}&apos;s page on QoreChain, reads her
          sealing key from both QoreChain nodes, seals your text to it and uploads the sealed copy. Then it asks our
          server for the copy it stored, by the id on your receipt, and shows you the bytes.
        </>
      }
      where={["chain", "browser", "api"]}
    >
      <div className={s.split}>
        {composer}
        {sent ? (
          <Stored sent={sent} aria={aria} />
        ) : (
          <div className={s.panel}>
            <h3>What our server stored</h3>
            <p className={s.empty}>
              <Icon name="lock" size={22} />
              <br />
              Send a message and the bytes our server holds for it appear here.
            </p>
          </div>
        )}
      </div>
    </Section>
  );
}
