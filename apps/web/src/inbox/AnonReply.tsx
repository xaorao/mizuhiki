"use client";
/**
 * Answering an anonymous sender who left a private status link (ARCHITECTURE 8n): a message, files uploaded to a file
 * request, or the answers to a form. The sheet seals the reply to the reply key inside the item, signs it with the
 * owner's keys and posts it; the thread shows the replies already sent (sealed to the owner too, so they open here).
 * Used where the owner reads those items: the inbox, and the response panel of a form's results.
 */
import { useEffect, useState } from "react";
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
  type SealStep,
} from "@mizuhiki/ui";
import type { Account } from "@/account/AccountProvider";
import { ownReplies, sendAnonymousReply } from "@/replies/model";
import { SEND_STEP_LABEL, type SendStep } from "@/lib/send";
import { failureText } from "@/lib/failure";
import { clipAtWord } from "@/lib/clipText";
import { when } from "./Inbox";
import s from "./inbox.module.css";

/** Replies already sent to an anonymous sender's private link, opened with the owner's own key (sealed to it too). */
export function AnonThread({
  account,
  token,
  envelope,
  replyTo,
  version,
}: {
  account: Account;
  token: () => Promise<string>;
  envelope: string;
  replyTo: unknown;
  /** Changes when a reply was just sent, so the thread reads the list again. */
  version: number;
}) {
  const [items, setItems] = useState<{ hash: string; at: string; text: string }[] | "failed">([]);
  useEffect(() => {
    let live = true;
    void token()
      .then((t) => ownReplies(account, t, { envelope, replyTo }))
      .then(
        (r) => live && setItems(r),
        () => live && setItems("failed"),
      );
    return () => {
      live = false;
    };
  }, [account, token, envelope, replyTo, version]);
  if (items === "failed") return <p className={s.noReply}>Your earlier replies could not be opened here just now.</p>;
  if (!items.length) return null;
  return (
    <div className={s.thread}>
      {items.map((r) => (
        <div key={r.hash} className={s.mine}>
          <small>You replied · {when(r.at)}</small>
          <p>{r.text}</p>
        </div>
      ))}
    </div>
  );
}

/** The reply sheet: write, seal to the sender's reply key and to the owner, sign, post. */
export function AnonReplySheet({
  account,
  token,
  envelope,
  replyTo,
  quote,
  onClose,
  onSent,
}: {
  account: Account;
  token: () => Promise<string>;
  /** The hash of the item being answered (a message, an upload or a form answer). */
  envelope: string | null;
  /** The reply address read out of that item. */
  replyTo: unknown;
  /** What the sender wrote, shown above the reply and quoted in it; empty when there is no text (files, form answers). */
  quote: string;
  onClose: () => void;
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<"compose" | "sealing" | "done" | "failed">("compose");
  const [steps, setSteps] = useState<SealStep[]>([]);
  const [progress, setProgress] = useState(0);
  const [sentHash, setSentHash] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    setError(null);
    if (!text.trim()) {
      setError("Write your reply first. Nothing has left your device.");
      return;
    }
    const order: SendStep[] = ["seal", "sign", "send"];
    setSteps(order.map((k) => ({ label: SEND_STEP_LABEL[k], state: "waiting" })));
    setProgress(0.1);
    setPhase("sealing");
    try {
      if (!envelope || replyTo === undefined) throw new Error("This message did not leave a way to reply.");
      setSteps(order.map((k, i) => ({ label: SEND_STEP_LABEL[k], state: i === 0 ? "running" : "waiting" })));
      const t = await token();
      setProgress(0.5);
      const r = await sendAnonymousReply({ account, token: t, original: { envelope, text: quote, replyTo }, text });
      setSteps(order.map((x) => ({ label: SEND_STEP_LABEL[x], state: "done" })));
      setProgress(1);
      setSentHash(r.hash);
      setPhase("done");
      onSent();
    } catch (e) {
      setFailure(failureText(e, "Nothing was sent."));
      setPhase("failed");
    }
  };

  return (
    <Sheet
      open
      onClose={() => phase !== "sealing" && onClose()}
      title={phase === "done" ? "Sealed and sent" : "Reply to the sender"}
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
          <Readers readers={[{ label: "the sender" }, { label: "you" }]} />
          <p className={s.signedNote}>
            They left a private link instead of an account. Your reply is sealed to a key only they hold, and they read
            it on that link.
          </p>
          {quote ? <blockquote className={s.quote}>{clipAtWord(quote, 280)}</blockquote> : null}
          <TextArea
            label="Your reply"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={20000}
            autoFocus
          />
          {error ? <Oops title="Nothing to seal yet">{error}</Oops> : null}
          <p className={s.signedNote}>Signed with your post-quantum key, so they can check it came from you.</p>
          <Button type="submit" variant="cord" size="lg" full icon="lock">
            Seal and reply
          </Button>
        </form>
      ) : null}
      {phase === "sealing" ? <SealMoment steps={steps} progress={progress} /> : null}
      {phase === "done" && sentHash ? (
        <SealDone
          headline="Sealed for the sender and you."
          onDone={onClose}
          receipt={
            <Receipt
              title="Reply sealed"
              when={new Date().toLocaleString("en-GB", {
                day: "numeric",
                month: "short",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}
              lines={[
                { term: "To", value: "the sender" },
                { term: "Readers", value: "the sender and you" },
                { term: "Sender", value: "Signed with your key" },
                { term: "On chain", value: "Nothing" },
              ]}
              hash={sentHash}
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
