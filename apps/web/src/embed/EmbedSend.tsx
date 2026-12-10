"use client";
/**
 * "Seal to @name from anywhere", the frame (Win plan W2.4). Another website's `embed/send.js` opens this page in an
 * iframe, so the checks, the keys and the sealing all run here, on our origin: the website around it never sees what
 * is typed, the file, or the sealed bytes. The work is the shared library's (`@mizuhiki/send`): the same chain
 * checks the public page makes, then the same seal and drop as the Message sheet, for an anonymous sender.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Avatar,
  Button,
  Icon,
  LockLine,
  Musubi,
  Oops,
  Readers,
  Receipt,
  SealDone,
  SealFailed,
  SealMoment,
  TextArea,
  TextField,
  useToast,
  type SealStep,
} from "@mizuhiki/ui";
import {
  SEND_STEP_LABEL,
  SendError,
  asSendError,
  keysCheckedLine,
  resolveRecipient,
  resolveServed,
  sendSealed,
  type Receipt as SendReceipt,
  type Recipient,
  type Served,
  type SendStep,
} from "@mizuhiki/send";
import { api } from "@/lib/api";
import { fmtBytes } from "@/public/MessageSheet";
import p from "@/public/public.module.css";
import s from "./embed.module.css";

const MB = 1024 * 1024;

type Phase =
  | { at: "checking" }
  | { at: "unavailable"; error: SendError }
  | { at: "compose" }
  | { at: "sealing" }
  | { at: "done"; receipt: SendReceipt; what: string }
  | { at: "failed"; error: SendError };

/** Tells the website that opened this frame that the person is done (it closes its dialog). Carries nothing else. */
function askParentToClose(): boolean {
  if (window.parent === window) return false;
  window.parent.postMessage({ mizuhiki: "send", type: "close" }, "*");
  return true;
}

/** What this site's server found when it looked the page up (as the public page does): the browser checks it. */
export type Lookup =
  { state: "ok"; served: Served } | { state: "invalid" | "missing" | "moved" | "error"; message: string };

const problemOf = (name: string, l: Exclude<Lookup, { state: "ok" }>): SendError =>
  new SendError(
    l.state === "invalid" ? "usage" : l.state === "error" ? "retry" : "not-found",
    l.state === "missing"
      ? `There is no Mizuhiki page called @${name}. Nothing was sent.`
      : l.state === "moved"
        ? `@${name} no longer points at that page. Nothing was sent.`
        : `${l.message} Nothing was sent.`,
  );

export function EmbedSend({ name, lookup }: { name: string; lookup: Lookup }) {
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>({ at: "checking" });
  const [to, setTo] = useState<Recipient | null>(null);
  const [text, setText] = useState("");
  const [contact, setContact] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [steps, setSteps] = useState<SealStep[]>([]);
  const [progress, setProgress] = useState(0);
  const [retention, setRetention] = useState<number | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const ctl = useRef<AbortController | null>(null);

  // Escape closes the dialog also when focus is in this frame (the website's own Escape cannot see keys pressed here).
  // Not while the item is being sealed: that is the Cancel button's to stop.
  const sealing = phase.at === "sealing";
  // Whether another website opened this page in a frame (read after load: a server render knows nothing of it).
  const [framed, setFramed] = useState(false);
  useEffect(() => setFramed(window.parent !== window), []);
  useEffect(() => {
    if (sealing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") askParentToClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sealing]);

  const check = useCallback(
    async (life: { alive: boolean }, first: boolean) => {
      // The first look is the one this site's server already made; a second is the browser's own.
      if (first && lookup.state !== "ok") {
        setPhase({ at: "unavailable", error: problemOf(name, lookup) });
        return;
      }
      setPhase({ at: "checking" });
      try {
        const r =
          first && lookup.state === "ok"
            ? await resolveServed(api, name, lookup.served)
            : await resolveRecipient(api, name);
        if (!life.alive) return;
        setTo(r);
        setPhase({ at: "compose" });
      } catch (e) {
        if (life.alive)
          setPhase({
            at: "unavailable",
            error: asSendError(e, "This could not be checked against QoreChain. Nothing was sent."),
          });
      }
    },
    [name, lookup],
  );
  useEffect(() => {
    const life = { alive: true };
    void check(life, true);
    api
      .get<{ retentionDays: number }>("/drop/config")
      .then((c) => life.alive && setRetention(c.retentionDays))
      .catch(() => undefined);
    return () => {
      life.alive = false;
    };
  }, [check]);

  if (phase.at === "checking")
    return (
      <Frame>
        <div className={s.checking} role="status">
          <Musubi face="cover" size={96} />
          <p>
            Checking @{name} on QoreChain
            <span className="sr-only">. Please wait.</span>
          </p>
          <LockLine>Their keys are read from the chain, not from us.</LockLine>
        </div>
      </Frame>
    );

  if (phase.at === "unavailable")
    return (
      <Frame>
        <Oops title={`Cannot send to @${name}`}>{phase.error.message}</Oops>
        <div className={s.actions}>
          {phase.error.kind === "retry" ? (
            <Button variant="cord" icon="arrow" onClick={() => void check({ alive: true }, false)}>
              Check again
            </Button>
          ) : null}
          {framed ? (
            <Button variant="line" onClick={askParentToClose}>
              Close
            </Button>
          ) : null}
        </div>
      </Frame>
    );

  const recipient = to;
  if (!recipient) return null;
  const first = (recipient.displayName || recipient.name).split(" ")[0] ?? recipient.name;
  const maxBytes = recipient.limits.maxFileMB * MB;

  const addFiles = (list: FileList | File[]) => {
    const next = [...files];
    const problems: string[] = [];
    for (const f of Array.from(list)) {
      if (f.size > maxBytes) problems.push(`“${f.name}” is larger than ${fmtBytes(maxBytes)}.`);
      else if (next.some((x) => x.name === f.name && x.size === f.size)) problems.push(`“${f.name}” is already added.`);
      else next.push(f);
    }
    setFiles(next);
    setError(problems.length ? `${problems.join(" ")} Nothing has left your device.` : null);
  };

  const reset = () => {
    setPhase({ at: "compose" });
    setText("");
    setContact("");
    setFiles([]);
    setError(null);
  };

  const send = async () => {
    const order: SendStep[] = ["keys", ...(files.length ? (["files"] as const) : []), "seal", "stamp", "send"];
    setSteps(order.map((k) => ({ label: SEND_STEP_LABEL[k], state: "waiting" })));
    setProgress(0.02);
    setPhase({ at: "sealing" });
    ctl.current = new AbortController();
    try {
      const receipt = await sendSealed({
        api,
        to: recipient,
        text,
        contact,
        files: files.map((f) => ({ name: f.name, type: f.type, source: f })),
        signal: ctl.current.signal,
        onStep: (k, pr) => {
          const idx = order.indexOf(k);
          setSteps(
            order.map((x, i) => ({
              label: SEND_STEP_LABEL[x],
              state: i < idx ? "done" : i === idx ? "running" : "waiting",
            })),
          );
          setProgress(pr);
        },
      });
      setSteps(order.map((x) => ({ label: SEND_STEP_LABEL[x], state: "done" })));
      setProgress(1);
      setPhase({
        at: "done",
        receipt,
        what: files.length
          ? text.trim()
            ? `Private message, ${files.length} ${files.length === 1 ? "file" : "files"}`
            : `${files.length} ${files.length === 1 ? "file" : "files"}`
          : "Private message",
      });
    } catch (e) {
      setPhase({
        at: "failed",
        error: asSendError(e, "This browser could not seal it. Nothing left your device. Reload and try again."),
      });
    }
  };

  if (phase.at === "sealing")
    return (
      <Frame>
        <SealMoment steps={steps} progress={progress} />
        <Button variant="ghost" full onClick={() => ctl.current?.abort()}>
          Cancel
        </Button>
      </Frame>
    );

  if (phase.at === "done") {
    const r = phase.receipt;
    return (
      <Frame>
        <SealDone
          headline={`Stored for ${first}, sealed.`}
          onDone={() => {
            if (!askParentToClose()) reset();
          }}
          onCopy={() => {
            const t = `Mizuhiki seal receipt\nTo: @${r.to.name}\nWhat: ${phase.what}\nSender: anonymous\nKeys checked: ${keysCheckedLine(r.keysChecked)}\nEnvelope: ${r.hash}\nStored until: ${r.expiresAt}`;
            void navigator.clipboard.writeText(t).then(
              () => toast.show("Receipt copied"),
              () => toast.show("Copy is not allowed here", { tone: "error" }),
            );
          }}
          receipt={
            <Receipt
              title={`Sealed for ${first}`}
              when={new Date().toLocaleString("en-GB", {
                day: "numeric",
                month: "short",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}
              lines={[
                { term: "What", value: phase.what },
                { term: "Readers", value: `${recipient.displayName} @${recipient.name}` },
                { term: "Sender", value: "Anonymous" },
                { term: "Keys checked", value: keysCheckedLine(r.keysChecked) },
                { term: "On chain", value: "Nothing" },
                {
                  term: "Kept until",
                  value: new Date(r.expiresAt).toLocaleDateString("en-GB", {
                    day: "numeric",
                    month: "short",
                    year: "numeric",
                  }),
                },
              ]}
              hash={r.hash}
              knotNote={`The same knot shows on ${first}'s copy when they open it. Compare the digits too.`}
            />
          }
          extra={
            <Button variant="ghost" full icon="send" onClick={reset}>
              Send another
            </Button>
          }
        />
      </Frame>
    );
  }

  if (phase.at === "failed")
    return (
      <Frame>
        <SealFailed
          title="Not sent."
          detail={phase.error.message}
          onClose={() => {
            if (!askParentToClose()) reset();
          }}
          onRetry={() => void send()}
        />
      </Frame>
    );

  // compose
  return (
    <Frame>
      <form
        className={p.msg}
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim() && files.length === 0) {
            setError("Write a note or add a file. Nothing has left your device.");
            return;
          }
          void send();
        }}
        onDragOver={(e) => {
          if (!recipient.limits.allowFiles) return;
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          if (!recipient.limits.allowFiles) return;
          e.preventDefault();
          setDrag(false);
          addFiles(e.dataTransfer.files);
        }}
      >
        <div className={s.head}>
          <Avatar name={recipient.displayName} size={44} />
          <div>
            <h1>Send {first} something private</h1>
            <p>@{recipient.name}</p>
          </div>
        </div>
        <Readers readers={[{ label: `${recipient.displayName} @${recipient.name}` }]} />
        <p className={p.bubble}>
          {recipient.limits.greeting || `Hi, I'm ${first}. Anything you send here is sealed to me.`}
        </p>
        <TextArea
          label="Message"
          hideLabel
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={20000}
          placeholder={`Write something only ${first} can read`}
          autoFocus
        />
        {recipient.limits.allowFiles ? (
          <>
            {files.length ? (
              <ul className={p.files}>
                {files.map((f, i) => (
                  <li key={`${f.name}-${f.size}-${i}`}>
                    <Icon name="file" size={16} />
                    <span>
                      {f.name} · {fmtBytes(f.size)}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${f.name}`}
                      onClick={() => setFiles(files.filter((_, j) => j !== i))}
                    >
                      <Icon name="x" size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <button
              type="button"
              className={[p.drop, drag ? p.dropOn : ""].join(" ")}
              onClick={() => input.current?.click()}
            >
              <Icon name="upload" size={18} />
              <span>
                Drop or tap to add files · <span style={{ whiteSpace: "nowrap" }}>up to {fmtBytes(maxBytes)} each</span>
              </span>
            </button>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              aria-label="Add files"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </>
        ) : null}
        <TextField
          label="Your name or how to reach you (optional)"
          value={contact}
          maxLength={200}
          onChange={(e) => setContact(e.target.value)}
          hint={`Sealed with your message. Only ${first} sees it.`}
        />
        {error ? <Oops title="Nothing to seal yet">{error}</Oops> : null}
        <LockLine>
          Sealed on this device, in this frame, not by the website around it. Only {first} can open it.
        </LockLine>
        {retention ? (
          <p className={p.expiry}>
            <Icon name="clock" size={14} /> We delete the sealed copy after {retention} days. Anything on chain stays.
          </p>
        ) : null}
        <Button type="submit" variant="cord" size="lg" full icon="lock">
          Seal and send
        </Button>
      </form>
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className={s.stage}>
      <main className={s.main}>{children}</main>
    </div>
  );
}
