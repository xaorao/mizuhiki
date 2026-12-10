"use client";
/**
 * Reply sealed, forward, or a new sealed message (spec 5.8). All are signed with the owner's keys and sealed to the
 * recipient and to the owner, so the sent copy opens on any of the owner's devices. A forward re-seals the file keys;
 * the sealed pieces are reused, not uploaded again. A forward or a new message may go to an @name or to any QoreChain
 * address (W7.3): one with no Mizuhiki card gets it sealed to the ML-KEM-1024 key it registered on QoreChain, and
 * collects it at /open with its wallet.
 */
import { useState } from "react";
import {
  Button,
  Oops,
  Readers,
  Receipt,
  SealDone,
  SealFailed,
  SealMoment,
  Sheet,
  TextArea,
  TextField,
  type SealStep,
} from "@mizuhiki/ui";
import { normalizeNameInput } from "@mizuhiki/core";
import { parseAddress } from "@qorechain/qoresign";
import type { Account } from "@/account/AccountProvider";
import { SEND_STEP_LABEL, keyCheckLine, sendSealed, type SendResult, type SendStep } from "@/lib/send";
import type { InboxRow, OpenedMessage } from "./model";
import type { SenderCheck } from "./useInbox";
import s from "./inbox.module.css";
import { ownerOfName } from "@mizuhiki/chain";
import { failureText } from "@/lib/failure";
import { clipAtWord } from "@/lib/clipText";

export type ComposeMode = { kind: "reply"; to: string; toLabel: string } | { kind: "forward" } | { kind: "new" };

/** A short form of an address for headings and receipts. */
const shortAddress = (a: string) => `${a.slice(0, 10)}…${a.slice(-6)}`;

export function ComposeSheet({
  mode,
  account,
  original,
  onClose,
  onSent,
}: {
  mode: ComposeMode;
  account: Account;
  /** The message replied to or forwarded; none for a new message. */
  original?: { row: InboxRow; opened: OpenedMessage | undefined; check: SenderCheck };
  onClose: () => void;
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  const [toName, setToName] = useState("");
  const [toErr, setToErr] = useState<string | null>(null);
  const [phase, setPhase] = useState<"compose" | "sealing" | "done" | "failed">("compose");
  const [steps, setSteps] = useState<SealStep[]>([]);
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState<{ r: SendResult; label: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const resolveTarget = async (): Promise<{ address: string; label: string; bare: boolean } | null> => {
    if (mode.kind === "reply") return { address: mode.to, label: mode.toLabel, bare: false };
    const raw = toName.trim();
    // Any QoreChain address, as qor1… or 0x… (W7.3).
    // A name may start with "0x" or "qor1" too: only something longer than any name (30) is read as an address.
    if (/^(qor1|0x)/i.test(raw) && raw.length > 30) {
      let address: string;
      try {
        address = parseAddress(/^0x/i.test(raw) ? raw : raw.toLowerCase()).bech32;
      } catch {
        setToErr("That is not a QoreChain address. Check it and try again.");
        return null;
      }
      if (address === account.owner.address) {
        setToErr("That is you. Pick someone else.");
        return null;
      }
      return { address, label: shortAddress(address), bare: true };
    }
    const name = normalizeNameInput(raw);
    if (!name) {
      setToErr("Type an @name, or a QoreChain address (qor1… or 0x…).");
      return null;
    }
    try {
      // The owner of a name is read from QoreChain, not taken from our server.
      const owner = await ownerOfName(name);
      if (!owner) {
        setToErr(
          /^(qor1|0x)/i.test(raw)
            ? `Nobody has @${name}, and it is too short to be a QoreChain address (those are 42 characters or more). Check it.`
            : `Nobody has @${name}. Check the spelling.`,
        );
        return null;
      }
      if (owner === account.owner.address) {
        setToErr("That is you. Pick someone else.");
        return null;
      }
      return { address: owner, label: `@${name}`, bare: false };
    } catch (e) {
      setToErr(failureText(e, "That name could not be checked. Nothing was sent."));
      return null;
    }
  };

  const send = async () => {
    setToErr(null);
    setError(null);
    if (mode.kind !== "forward" && !text.trim()) {
      setError(
        mode.kind === "reply"
          ? "Write your reply first. Nothing has left your device."
          : "Write your message first. Nothing has left your device.",
      );
      return;
    }
    const target = await resolveTarget();
    if (!target) return;
    const order: SendStep[] = ["keys", "seal", "sign", "stamp", "send"];
    setSteps(order.map((k) => ({ label: SEND_STEP_LABEL[k], state: "waiting" })));
    setProgress(0.02);
    setPhase("sealing");
    const row = original?.row;
    const opened = original?.opened;
    const check = original?.check;
    try {
      const r = await sendSealed({
        to: { address: target.address, card: null, bare: target.bare },
        kind: mode.kind === "reply" ? "reply" : "message",
        ref: mode.kind === "reply" && row?.envelope ? `re:${row.envelope}` : undefined,
        text: mode.kind === "forward" ? (opened?.text ?? "") : text,
        contact: mode.kind === "forward" ? (opened?.contact ?? "") : "",
        files: [],
        sealedFiles: mode.kind === "forward" ? opened?.files : undefined,
        extra:
          mode.kind === "reply"
            ? {
                ...(row?.envelope ? { inReplyTo: row.envelope } : {}),
                ...(opened?.text ? { quote: clipAtWord(opened.text, 280) } : {}),
              }
            : mode.kind === "forward"
              ? {
                  forwardedBy: account.owner.address,
                  originalFrom: row?.sender && check === "verified" ? row.sender.address : "anonymous",
                  ...(text.trim() ? { forwardNote: text.trim() } : {}),
                }
              : {},
        maxFileBytes: 2 * 1024 * 1024 * 1024,
        signer: account,
        onStep: (k, p) => {
          const idx = order.indexOf(k);
          setSteps(
            order.map((x, i) => ({
              label: SEND_STEP_LABEL[x],
              state: i < idx ? "done" : i === idx ? "running" : "waiting",
            })),
          );
          setProgress(p);
        },
      });
      setSteps(order.map((x) => ({ label: SEND_STEP_LABEL[x], state: "done" })));
      setProgress(1);
      setResult({ r, label: target.label });
      setPhase("done");
      onSent();
    } catch (e) {
      setFailure(failureText(e, "Nothing left your device."));
      setPhase("failed");
    }
  };

  const title =
    mode.kind === "reply"
      ? `Reply to ${mode.toLabel}`
      : mode.kind === "forward"
        ? "Forward sealed"
        : "New sealed message";
  return (
    <Sheet
      open
      onClose={() => phase !== "sealing" && onClose()}
      title={phase === "done" ? "Sealed and sent" : title}
      dismissable={phase !== "sealing"}
    >
      {phase === "compose" ? (
        <form
          className={s.compose}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          {mode.kind !== "reply" ? (
            <TextField
              label={mode.kind === "forward" ? "Forward to" : "To"}
              value={toName}
              onChange={(e) => {
                setToName(e.target.value);
                setToErr(null);
              }}
              error={toErr ?? undefined}
              hint={
                mode.kind === "forward"
                  ? "An @name, or any QoreChain address (qor1… or 0x…). It is re-sealed to their key; files come along."
                  : "An @name, or any QoreChain address (qor1… or 0x…) with its keys on QoreChain."
              }
              placeholder="@name or qor1…"
              autoComplete="off"
              spellCheck={false}
              autoFocus
            />
          ) : (
            <Readers readers={[{ label: mode.toLabel }, { label: "you" }]} />
          )}
          {original?.opened?.text && mode.kind === "reply" ? (
            <blockquote className={s.quote}>{clipAtWord(original.opened.text, 280)}</blockquote>
          ) : null}
          <TextArea
            label={mode.kind === "forward" ? "Add a note (optional)" : mode.kind === "reply" ? "Your reply" : "Message"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={20000}
            autoFocus={mode.kind === "reply"}
          />
          {error ? <Oops title="Nothing to seal yet">{error}</Oops> : null}
          <p className={s.signedNote}>Signed with your post-quantum key, so they can check it came from you.</p>
          <Button type="submit" variant="cord" size="lg" full icon="lock">
            {mode.kind === "forward" ? "Seal and forward" : mode.kind === "reply" ? "Seal and reply" : "Seal and send"}
          </Button>
        </form>
      ) : null}
      {phase === "sealing" ? <SealMoment steps={steps} progress={progress} /> : null}
      {phase === "done" && result ? (
        <SealDone
          headline={`Sealed for ${result.label} and you.`}
          extra={
            result.r.mode === "mlkem" || result.r.mode === "reader" ? (
              <p className={s.signedNote}>
                They collect it at {typeof window === "undefined" ? "" : window.location.host}/open with their wallet.
              </p>
            ) : undefined
          }
          onDone={onClose}
          receipt={
            <Receipt
              title={
                mode.kind === "forward" ? "Forward sealed" : mode.kind === "reply" ? "Reply sealed" : "Message sealed"
              }
              when={new Date().toLocaleString("en-GB", {
                day: "numeric",
                month: "short",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}
              lines={[
                { term: "To", value: result.label },
                { term: "Readers", value: `${result.label} and you` },
                { term: "Sender", value: "Signed with your key" },
                {
                  term: "Sealed with",
                  value:
                    result.r.mode === "mlkem"
                      ? "ML-KEM-1024 alone, to the key this address registered on QoreChain"
                      : result.r.mode === "reader"
                        ? "ML-KEM-1024 and X25519, to the reader card this address signed with its QoreChain keys"
                        : "ML-KEM-1024 and X25519, to their Mizuhiki card",
                },
                ...((c) => (c ? [{ term: "Keys checked", value: c }] : []))(keyCheckLine(result.r.keyCheck)),
                { term: "On chain", value: "Nothing" },
              ]}
              hash={result.r.hash}
            />
          }
        />
      ) : null}
      {phase === "failed" && failure ? (
        <SealFailed
          title="Not sent."
          detail={failure}
          onClose={onClose}
          onRetry={() => setPhase("compose")}
          retryLabel="Back to editing"
        />
      ) : null}
    </Sheet>
  );
}
