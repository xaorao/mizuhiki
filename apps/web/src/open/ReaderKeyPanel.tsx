"use client";
/**
 * The reader key at /open (ARCHITECTURE 8s, W8.2): make one from 12 words and have the wallet sign its card, bring it
 * back on another device with the words, or replace it. The flows are the buyer key's (shop/buyer/SealTo.tsx): words
 * shown once with a PDF, three of them typed back, then the wallet's signature.
 */
import { useState } from "react";
import { Button, Oops, StatusChip, TextField, useToast } from "@mizuhiki/ui";
import { isPhraseWord, isValidPhrase, normalizePhrase } from "@mizuhiki/core";
import { readerCardHolds, type ReaderCard } from "@mizuhiki/chain";
import type { MessageSignature } from "@qorechain/qoresign";
import { buildBuyerKeySheet } from "@/lib/pdfs";
import { downloadBytes } from "@/lib/download";
import { SITE_HOST } from "@/lib/site";
import { failureText } from "@/lib/failure";
import { pickPositions } from "@/shop/buyer/SealTo";
import s from "@/shop/buyer/buyer.module.css";
import o from "./open.module.css";
import { newReaderKey, publishReaderCard, readerKeyFrom, rememberReaderKey, type ReaderKey } from "./readerKey";

type Sign = (text: string) => Promise<MessageSignature>;

export function ReaderKeyPanel({
  address,
  card,
  local,
  sign,
  onChange,
}: {
  address: string;
  card: ReaderCard | null;
  local: ReaderKey | null;
  sign: Sign;
  onChange: (card: ReaderCard, key: ReaderKey) => void;
}) {
  const ready = !!card && !!local && readerCardHolds(card, local.keys);
  const [flow, setFlow] = useState<"idle" | "new" | "restore">(card && !ready ? "restore" : "idle");
  if (ready && flow === "idle")
    return (
      <div className={o.reader} data-testid="reader-ready">
        <StatusChip status="ok">Your reader key is in force here</StatusChip>
        <p className={o.hint}>
          Made{" "}
          {new Date(card.issuedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })} and
          signed by your wallet. Messages and files sealed to it open below, on this device.
        </p>
        <button type="button" className={o.link} onClick={() => setFlow("new")}>
          Make a new reader key
        </button>
      </div>
    );
  if (flow === "new")
    return (
      <div className={o.reader}>
        <NewReaderKey
          address={address}
          replacing={!!card}
          sign={sign}
          onDone={(c, k) => {
            setFlow("idle");
            onChange(c, k);
          }}
          onBack={() => setFlow(card ? (ready ? "idle" : "restore") : "idle")}
        />
      </div>
    );
  if (flow === "restore" && card)
    return (
      <div className={o.reader}>
        <RestoreReaderKey
          address={address}
          card={card}
          onDone={(k) => {
            setFlow("idle");
            onChange(card, k);
          }}
          onNew={() => setFlow("new")}
        />
      </div>
    );
  return (
    <div className={o.reader} data-testid="reader-none">
      <p className={s.subHead}>Read them here</p>
      <p className={o.hint}>
        QoreX keeps its own keys to itself, so this page makes a reader key for you: 12 words that stay with you, and a
        card your wallet signs naming the key. Senders check that card against your address&rsquo;s keys on QoreChain
        and seal to it, files included. Nothing is sent on chain and nothing costs anything.
      </p>
      <Button variant="cord" icon="key" onClick={() => setFlow("new")}>
        Make my reader key
      </Button>
    </div>
  );
}

function NewReaderKey({
  address,
  replacing,
  sign,
  onDone,
  onBack,
}: {
  address: string;
  replacing: boolean;
  sign: Sign;
  onDone: (card: ReaderCard, key: ReaderKey) => void;
  onBack: () => void;
}) {
  const toast = useToast();
  const [key] = useState(() => newReaderKey());
  const [stage, setStage] = useState<"show" | "check">("show");
  const [positions] = useState(pickPositions);
  const [typed, setTyped] = useState<string[]>(["", "", ""]);
  const [busy, setBusy] = useState<"pdf" | "sign" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const words = key.phrase.split(" ");
  const allRight = positions.every((p, i) => normalizePhrase(typed[i] ?? "") === words[p]);
  if (stage === "show")
    return (
      <>
        <p className={s.subHead}>{replacing ? "Your new reader key" : "Your reader key"}</p>
        <p className={s.fine}>
          These 12 words open what is sealed to you here. Write them down or save the PDF. They are shown once and never
          sent anywhere.
          {replacing ? " Items sealed to your old key still need your old words." : ""}
        </p>
        <ol className={s.words} aria-label="Your 12 words">
          {words.map((w, i) => (
            <li key={i}>
              <span>{i + 1}</span>
              <b>{w}</b>
            </li>
          ))}
        </ol>
        <div className={s.rowWrap}>
          <Button
            variant="line"
            icon="download"
            busy={busy === "pdf"}
            onClick={() => {
              setBusy("pdf");
              void buildBuyerKeySheet({
                phrase: key.phrase,
                fingerprint: key.keys.x25519PublicKey
                  .reduce((h, b) => h + b.toString(16).padStart(2, "0"), "")
                  .slice(0, 32),
                shop: "",
                site: SITE_HOST,
                createdAt: new Date(),
                readerFor: address,
              })
                .then((b) => downloadBytes(b, "mizuhiki-reader-key.pdf"))
                .catch(() =>
                  toast.show("The PDF could not be made here. Write the words down instead.", { tone: "error" }),
                )
                .finally(() => setBusy(null));
            }}
          >
            Save as PDF
          </Button>
          <Button variant="cord" iconRight="arrow" onClick={() => setStage("check")}>
            I saved them
          </Button>
        </div>
        <button type="button" className={s.linkBtn} onClick={onBack}>
          Back
        </button>
      </>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!allRight) return;
        setBusy("sign");
        setErr(null);
        publishReaderCard(address, key, sign)
          .then(async (card) => {
            await rememberReaderKey(address, key).catch(() =>
              toast.show("This browser would not keep the key; your words still open everything.", { tone: "error" }),
            );
            onDone(card, key);
          })
          .catch((x: unknown) => {
            const msg = (x as Error).message;
            setErr(
              /reject|denied|cancel/i.test(msg)
                ? "You cancelled in the wallet. Nothing was signed or stored."
                : failureText(x, "The card could not be stored. Nothing changed."),
            );
          })
          .finally(() => setBusy(null));
      }}
      className={s.checkWords}
    >
      <p className={s.subHead}>Check your words</p>
      <p className={s.fine}>Type these words from your list, then sign the card with QoreX.</p>
      <div className={s.checkGrid}>
        {positions.map((p, i) => {
          const v = typed[i] ?? "";
          const bad = v.trim() !== "" && normalizePhrase(v) !== words[p];
          return (
            <TextField
              key={p}
              label={`Word ${p + 1}`}
              value={v}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => setTyped((t) => t.map((x, j) => (j === i ? e.target.value : x)))}
              error={bad ? (isPhraseWord(v) ? "Not the word in that place." : "Not one of the 12 words.") : undefined}
              ok={!bad && v.trim() !== "" ? "Right" : undefined}
            />
          );
        })}
      </div>
      {err ? <Oops title="No card yet">{err}</Oops> : null}
      <div className={s.rowWrap}>
        <Button variant="ghost" icon="back" onClick={() => setStage("show")}>
          Show the words
        </Button>
        <Button type="submit" variant="cord" icon="key" busy={busy === "sign"} disabled={!allRight}>
          {busy === "sign" ? "Waiting for QoreX" : "Sign the card with QoreX"}
        </Button>
      </div>
    </form>
  );
}

function RestoreReaderKey({
  address,
  card,
  onDone,
  onNew,
}: {
  address: string;
  card: ReaderCard;
  onDone: (k: ReaderKey) => void;
  onNew: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const words = normalizePhrase(text) ? normalizePhrase(text).split(" ") : [];
  const unknown = words.filter((w) => !isPhraseWord(w));
  const valid = words.length === 12 && isValidPhrase(text);
  const hint =
    unknown.length > 0
      ? `Not a key word: ${unknown.slice(0, 3).join(", ")}`
      : words.length > 0 && words.length !== 12
        ? `${words.length} words so far. A reader key has 12.`
        : words.length === 12 && !valid
          ? "These are real words, but not in a valid order."
          : null;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        const k = readerKeyFrom(text);
        if (!readerCardHolds(card, k.keys)) {
          setErr("These words are not the reader key in force for this address. Check them, or make a new key.");
          return;
        }
        setBusy(true);
        setErr(null);
        void rememberReaderKey(address, k)
          .catch(() => undefined)
          .then(() => onDone(k))
          .finally(() => setBusy(false));
      }}
      className={s.checkWords}
      data-testid="reader-restore"
    >
      <p className={s.subHead}>Use my reader key</p>
      <p className={s.fine}>
        This address has a reader key, made on another device or before this browser forgot it. Type its 12 words to
        open what is sealed to it here.
      </p>
      <label className={s.wordsLabel} htmlFor="reader-words">
        Your 12 words, in order
      </label>
      <textarea
        id="reader-words"
        className={s.wordsInput}
        rows={3}
        value={text}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          setErr(null);
        }}
        aria-invalid={hint || err ? true : undefined}
        aria-describedby="reader-words-msg"
        placeholder="word word word …"
      />
      {err ? (
        <Oops title="Not this key">{err}</Oops>
      ) : (
        <p id="reader-words-msg" className={hint ? s.bad : valid ? s.good : s.fine} aria-live="polite">
          {hint ?? (valid ? "Real words, in a valid order" : "Checked on this device; never sent anywhere.")}
        </p>
      )}
      <div className={s.rowWrap}>
        <Button variant="ghost" onClick={onNew}>
          Make a new reader key
        </Button>
        <Button type="submit" variant="cord" icon="key" busy={busy} disabled={!valid}>
          Use these words
        </Button>
      </div>
    </form>
  );
}
