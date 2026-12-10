"use client";
/**
 * /open: collect what was sealed to a QoreChain address that has no Mizuhiki account (ARCHITECTURE 8s, W7.3, W8.2).
 * The holder proves the address with a wallet's message signature (QoreX `signArbitrary`: secp256k1 and ML-DSA-87,
 * checked by our server against the key on chain) and sees what is waiting. With a reader key (12 words kept by the
 * holder, its card signed by the wallet) items sealed to it open here, files included, in this browser only. Items
 * sealed to the address's on-chain ML-KEM-1024 key alone are saved as their QoreSeal v1 envelope, byte for byte, to
 * open wherever that key lives. Never on our server.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button, Kicker, LockLine, Oops, StatusChip, Wordmark } from "@mizuhiki/ui";
import { NETWORK, isNodesDisagree, isUnreachable, pqKeyOnChain, type ReaderCard } from "@mizuhiki/chain";
import type { MessageSignature } from "@qorechain/qoresign";
import { FileItem } from "@/inbox/Detail";
import { openRowWith, type Opened } from "@/inbox/model";
import { ReaderKeyPanel } from "./ReaderKeyPanel";
import { holds, readerCardOf, readerKeyFrom, readerKeyOf, type ReaderKey } from "./readerKey";
import type { SealKeyPair } from "@qorechain/qoreseal";
import {
  Purpose,
  envelopeFacts,
  isValidPhrase,
  normalizePhrase,
  openItem,
  verifyRecord,
  type Signed,
} from "@mizuhiki/core";
import { getQorexNative } from "@qorechain/qorex-types";
import { api } from "@/lib/api";
import { cardOrNull } from "@/lib/send";
import { failureText } from "@/lib/failure";
import type { InboxRow } from "@/inbox/model";
import s from "@/recovery/recovery.module.css";
import o from "./open.module.css";

type SignedIn = { address: string; token: string; mizuhiki: boolean };

/** The message signature QoreX returns (QoreSign message-signing-v1; it also carries Keplr's two fields). */
interface WalletSignature {
  signatureType: "ml-dsa-87-hybrid" | "secp256k1";
  classical: { keyType: "secp256k1" | "eth_secp256k1"; publicKey: string; signature: string };
  pq?: { algorithmId: number; signature: string };
}
type SignArbitrary = (chainId: string, signer: string, data: string) => Promise<WalletSignature>;

function qorexSigner() {
  const q = getQorexNative();
  return q?.capabilities.includes("signArbitrary") ? q : undefined;
}

export function OpenPage() {
  const [signed, setSigned] = useState<SignedIn | null>(null);
  return (
    <div className={s.shell}>
      <main className={s.card}>
        <Wordmark size={20} href="/" />
        <Kicker>ひらく</Kicker>
        <h1>Collect what was sealed to your address</h1>
        {signed ? (
          <Waiting
            signed={signed}
            onOut={() => {
              // End the session on the server too, not only on this page.
              void api.post("/auth/logout", {}, { token: signed.token }).catch(() => undefined);
              setSigned(null);
            }}
          />
        ) : (
          <SignIn onSigned={setSigned} />
        )}
      </main>
    </div>
  );
}

function SignIn({ onSigned }: { onSigned: (s: SignedIn) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Looked for after the first paint: the server cannot know, and the two renders must match. QoreX may also
  // announce itself a moment after the page loads.
  const [wallet, setWallet] = useState<boolean | null>(null);
  useEffect(() => {
    const look = () => setWallet(!!qorexSigner());
    look();
    const t = setTimeout(look, 1500);
    return () => clearTimeout(t);
  }, []);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      const q = qorexSigner();
      if (!q) throw new Error("QoreX was not found in this browser, or it cannot sign messages yet.");
      await q.enable(NETWORK.chainId);
      const { bech32Address: address } = await q.getKey(NETWORK.chainId);
      const c = await api.post<{ message: string; nonce: string }>("/auth/message/challenge", { address });
      const signature = await (q.signArbitrary as unknown as SignArbitrary)(NETWORK.chainId, address, c.message);
      const v = await api.post<{ token: string; address: string }>("/auth/message/verify", {
        nonce: c.nonce,
        signature: {
          signatureType: signature.signatureType,
          classical: signature.classical,
          ...(signature.pq ? { pq: signature.pq } : {}),
        },
      });
      const mizuhiki = await cardOrNull(v.address).then((c) => c !== null);
      onSigned({ address: v.address, token: v.token, mizuhiki });
    } catch (e) {
      const msg = (e as Error).message;
      setErr(
        /reject|denied|cancel/i.test(msg)
          ? "You cancelled in the wallet. Nothing was signed."
          : failureText(e, "The wallet could not sign in. Nothing was signed."),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p>
        Someone sealed a message to your QoreChain address. Sign in with your wallet to see it: a one-line sentence,
        signed with your classical and post-quantum keys, checked against the key your address has on QoreChain. It
        costs nothing and sends nothing.
      </p>
      {err ? <Oops title="Not signed in">{err}</Oops> : null}
      <Button
        variant="cord"
        size="lg"
        full
        icon="key"
        busy={busy}
        disabled={wallet === false && !busy}
        onClick={() => void go()}
      >
        {busy ? "Waiting for QoreX" : "Sign in with QoreX"}
      </Button>
      {wallet === false ? (
        <p className={o.hint}>
          QoreX was not found in this browser.{" "}
          <a href="https://qorechain.io/help/qorex" target="_blank" rel="noreferrer" className={o.link}>
            Get QoreX
          </a>{" "}
          for Chrome, Firefox or Safari, or open this page in the QoreX app&rsquo;s browser. Keplr and Leap sign with
          the classical key only, and this sign-in also needs the post-quantum half QoreChain checks, so they cannot
          sign in here. A Mizuhiki account reads its items in its{" "}
          <Link href="/login" className={o.link}>
            inbox
          </Link>
          .
        </p>
      ) : null}
      <LockLine>Nothing sealed is opened here. Each item stays sealed to your key until you open it.</LockLine>
    </>
  );
}

type Check = "verified" | "failed" | "unknown";

/**
 * Who signed an item, said only as far as this browser checked it: the sender's signature record against their
 * ML-DSA-87 key on QoreChain, as the inbox does. Our server's word alone is never shown as a signature.
 */
async function checkSender(r: InboxRow, to: string): Promise<Check> {
  const sig = r.senderSig as Signed<{ envelope: string; to: string; at: string }> | null;
  if (!sig || !r.envelope) return "unknown";
  try {
    if (sig.body.envelope !== r.envelope || sig.body.to !== to) return "failed";
    if (r.sender && sig.signer !== r.sender.address) return "failed";
    const pq = await pqKeyOnChain(sig.signer);
    if (!pq.registered || !pq.publicKey || !pq.possessionProven) return "failed";
    verifyRecord(sig, { kind: "sender", signer: sig.signer, pqPublicKey: pq.publicKey });
    return "verified";
  } catch (e) {
    return isUnreachable(e) || isNodesDisagree(e) ? "unknown" : "failed";
  }
}

function senderLine(r: InboxRow, _to: string, c: Check | undefined): string {
  if (!r.senderSig || !r.sender) return " · sender not named";
  const who = r.sender.name ? `@${r.sender.name}` : r.sender.address;
  if (c === "verified") return ` · signed by ${who}, checked on QoreChain here`;
  if (c === "failed") return " · a sender signature that does not check out: treat it as unsigned";
  return " · checking the sender's signature…";
}

/** The wallet's message signing, for the reader card: QoreX `signArbitrary` as this address. */
function walletSign(address: string) {
  return async (text: string): Promise<MessageSignature> => {
    const q = qorexSigner();
    if (!q) throw new Error("QoreX was not found in this browser, or it cannot sign messages yet.");
    const sig = await (q.signArbitrary as unknown as SignArbitrary)(NETWORK.chainId, address, text);
    return {
      signatureType: sig.signatureType,
      classical: sig.classical,
      ...(sig.pq ? { pq: sig.pq } : {}),
    };
  };
}

type OpenState = { s: "busy" } | { s: "open"; item: Opened } | { s: "failed"; why: string };

function Waiting({ signed, onOut }: { signed: SignedIn; onOut: () => void }) {
  const [rows, setRows] = useState<InboxRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  // The reader key (W8.2): the card in force, and the words this browser keeps for this address.
  const [reader, setReader] = useState<{ card: ReaderCard | null; local: ReaderKey | null } | null>(null);
  const [readerErr, setReaderErr] = useState<string | null>(null);
  const [opened, setOpened] = useState<Record<string, OpenState>>({});
  // Items sealed to an earlier reader key open with that key's 12 words, typed here and kept nowhere.
  const [earlier, setEarlier] = useState<Record<string, boolean>>({});
  const loadReader = useCallback(() => {
    setReaderErr(null);
    Promise.all([readerCardOf(signed.address), readerKeyOf(signed.address)])
      .then(([card, local]) => setReader({ card, local }))
      .catch((e: unknown) =>
        setReaderErr(failureText(e, "Your reader key could not be looked up. Reload to try again.")),
      );
  }, [signed.address]);
  useEffect(() => {
    if (!signed.mizuhiki) loadReader();
  }, [loadReader, signed.mizuhiki]);
  const ready = !!reader && holds(reader.card, reader.local);
  // Which items this reader key opens: tried here, in this browser. Others were sealed to an older reader key or to the
  // on-chain ML-KEM key alone, and are saved instead.
  const [modes, setModes] = useState<Record<string, "mine" | "older" | "mlkem">>({});
  useEffect(() => {
    if (!ready || !rows) return;
    let live = true;
    for (const r of rows)
      if (r.envelope && !(r.id in modes))
        void api
          .blob(r.envelope)
          .then((b) => {
            const mode = envelopeFacts(b).mode;
            let kind: "mine" | "older" | "mlkem" = "mlkem";
            if (mode === "hybrid" && reader.local) {
              try {
                openItem({ purpose: Purpose.message, envelope: b, keys: reader.local.keys });
                kind = "mine";
              } catch {
                kind = "older";
              }
            }
            if (live) setModes((m) => ({ ...m, [r.id]: kind }));
          })
          .catch(() => undefined);
    return () => {
      live = false;
    };
    // `modes` only grows; reading it here must not start the fetches again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, rows]);
  const open = async (r: InboxRow) => {
    if (!reader?.local) return;
    setOpened((x) => ({ ...x, [r.id]: { s: "busy" } }));
    try {
      const item = await openRowWith(reader.local.keys, { ...r, kind: "message" });
      setOpened((x) => ({ ...x, [r.id]: { s: "open", item } }));
    } catch {
      setOpened((x) => ({
        ...x,
        [r.id]: {
          s: "failed",
          why: "This one is not sealed to your reader key: it was sealed before you made it, or to your address's key on QoreChain. Save the sealed file instead.",
        },
      }));
    }
  };
  useEffect(() => {
    if (!rows) return;
    for (const r of rows) void checkSender(r, signed.address).then((c) => setChecks((x) => ({ ...x, [r.id]: c })));
  }, [rows, signed.address]);
  useEffect(() => {
    let live = true;
    api
      .get<{ rows: InboxRow[] }>("/owner/inbox?box=inbox", { token: signed.token })
      .then((r) => live && setRows(r.rows.filter((x) => x.envelope && x.type === "envelope")))
      .catch(
        (e: unknown) => live && setErr(failureText(e, "What is waiting could not be listed. Reload to try again.")),
      );
    return () => {
      live = false;
    };
  }, [signed.token]);
  const save = async (r: InboxRow) => {
    if (!r.envelope) return;
    setSaving(r.envelope);
    try {
      const bytes = await api.blob(r.envelope);
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/octet-stream" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${r.envelope.slice(0, 16)}.qseal`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setErr(failureText(e, "That item could not be saved. Try again."));
    } finally {
      setSaving(null);
    }
  };
  return (
    <>
      <p className={o.who}>
        Signed in as <code>{signed.address}</code>{" "}
        <button type="button" className={o.link} onClick={onOut}>
          Not you?
        </button>
      </p>
      {signed.mizuhiki ? (
        <p>
          This address has a Mizuhiki account: its items open in its{" "}
          <Link href="/login" className={o.link}>
            inbox
          </Link>
          , on a device where you unlock it.
        </p>
      ) : null}
      {!signed.mizuhiki && reader ? (
        <ReaderKeyPanel
          address={signed.address}
          card={reader.card}
          local={reader.local}
          sign={walletSign(signed.address)}
          onChange={(card, local) => setReader({ card, local })}
        />
      ) : null}
      {readerErr ? <Oops title="Reader key not looked up">{readerErr}</Oops> : null}
      {err ? <Oops title="Not listed">{err}</Oops> : null}
      {rows === null && !err ? <p>Looking for what was sealed to you…</p> : null}
      {rows && rows.length === 0 ? <StatusChip status="neutral">Nothing is waiting for this address</StatusChip> : null}
      {rows && rows.length > 0 ? (
        <ul className={o.list} aria-label="Sealed to you">
          {rows.map((r) => (
            <li key={r.id}>
              <span>
                <b>Sealed message</b>
                <small>
                  {new Date(r.at).toLocaleString("en-GB", {
                    day: "numeric",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                  {" · "}
                  {(r.size / 1024).toFixed(1)} KB
                  {senderLine(r, signed.address, checks[r.id])}
                  {ready && modes[r.id] === "mlkem" ? " · sealed to your on-chain key: save it to open" : ""}
                  {ready && modes[r.id] === "older" ? " · sealed to an earlier reader key" : ""}
                </small>
              </span>
              <span className={o.actions}>
                {ready && modes[r.id] === "mine" && opened[r.id]?.s !== "open" ? (
                  <Button
                    variant="cord"
                    size="sm"
                    icon="eye"
                    busy={opened[r.id]?.s === "busy"}
                    onClick={() => void open(r)}
                  >
                    Open
                  </Button>
                ) : null}
                {ready && modes[r.id] === "older" && opened[r.id]?.s !== "open" && !earlier[r.id] ? (
                  <Button
                    variant="line"
                    size="sm"
                    icon="key"
                    onClick={() => setEarlier((x) => ({ ...x, [r.id]: true }))}
                  >
                    Open with earlier words
                  </Button>
                ) : null}
                <Button
                  variant="line"
                  size="sm"
                  icon="download"
                  busy={saving === r.envelope}
                  onClick={() => void save(r)}
                >
                  Save sealed file
                </Button>
              </span>
              {earlier[r.id] && opened[r.id]?.s !== "open" ? (
                <EarlierWords
                  onCancel={() => setEarlier((x) => ({ ...x, [r.id]: false }))}
                  open={async (keys) => {
                    const item = await openRowWith(keys, { ...r, kind: "message" });
                    setOpened((x) => ({ ...x, [r.id]: { s: "open", item } }));
                  }}
                />
              ) : null}
              {((st) =>
                st?.s === "open" ? (
                  <OpenedItem item={st.item} />
                ) : st?.s === "failed" ? (
                  <p className={o.hint} role="status">
                    {st.why}
                  </p>
                ) : null)(opened[r.id])}
            </li>
          ))}
        </ul>
      ) : null}
      <div className={o.facts}>
        <p>
          Items sealed to your reader key open here, in this browser: ML-KEM-1024 and X25519, to the two keys your
          wallet signed. Each one is also a QoreSeal v1 envelope you can save: chain <code>{NETWORK.chainId}</code>,
          purpose <code>{Purpose.message}</code>.
        </p>
        <p>
          Items sealed to the ML-KEM-1024 key your address registered on QoreChain open wherever that key lives: QoreX
          offers pages no way to use its decryption key, so save them and open them with the QoreSeal library, or in
          Mizuhiki&rsquo;s inbox (&ldquo;Open a sealed file&rdquo;) on an account that holds the key.
        </p>
      </div>
      <LockLine>Mizuhiki stores these sealed and cannot read them.</LockLine>
    </>
  );
}

/** What an item said, opened in this browser with the reader key. */
function OpenedItem({ item }: { item: Opened }) {
  if (item.kind !== "message")
    return <p className={o.hint}>This item opened, but it is not a message this page shows.</p>;
  return (
    <div className={o.opened} data-testid="opened-item">
      {item.text ? <p className={o.text}>{item.text}</p> : null}
      {item.contact ? (
        <p className={o.hint}>
          Reply to: <code>{item.contact}</code>
        </p>
      ) : null}
      {item.files.length > 0 ? (
        <ul className={o.files} aria-label="Files">
          {item.files.map((f) => (
            <FileItem key={f.chunks[0] ?? f.name} f={f} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The 12 words of an earlier reader key, for one item: checked here, used once, kept nowhere. */
function EarlierWords({ open, onCancel }: { open: (keys: SealKeyPair) => Promise<void>; onCancel: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const valid = normalizePhrase(text).split(" ").length === 12 && isValidPhrase(text);
  return (
    <form
      className={o.earlier}
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        setBusy(true);
        setErr(null);
        open(readerKeyFrom(text).keys)
          .catch(() => setErr("These words do not open this item. It was sealed to another key."))
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor="earlier-words" className={o.hint}>
        The 12 words of the reader key you had when this was sent. They stay on this page and are not kept.
      </label>
      <textarea
        id="earlier-words"
        rows={2}
        value={text}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        placeholder="word word word …"
      />
      {err ? (
        <p className={o.hint} role="alert">
          {err}
        </p>
      ) : null}
      <span className={o.actions}>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="cord" size="sm" icon="eye" busy={busy} disabled={!valid}>
          Open
        </Button>
      </span>
    </form>
  );
}
