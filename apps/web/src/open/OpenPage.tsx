"use client";
/**
 * /open: collect what was sealed to a QoreChain address that has no Mizuhiki account (ARCHITECTURE 8s, W7.3). The
 * holder proves the address with a wallet's message signature (QoreX `signArbitrary`: secp256k1 and ML-DSA-87, checked
 * by our server against the key on chain), sees what is waiting, and saves each item as its QoreSeal v1 envelope,
 * byte for byte. It is opened wherever the address's ML-KEM-1024 secret key lives; never on our server.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Button, Kicker, LockLine, Oops, StatusChip, Wordmark } from "@mizuhiki/ui";
import { NETWORK, isNodesDisagree, isUnreachable, pqKeyOnChain } from "@mizuhiki/chain";
import { Purpose, verifyRecord, type Signed } from "@mizuhiki/core";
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
          QoreX was not found in this browser. Install it from QoreChain, or open this page in the QoreX app&rsquo;s
          browser. A Mizuhiki account reads its items in its{" "}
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

function Waiting({ signed, onOut }: { signed: SignedIn; onOut: () => void }) {
  const [rows, setRows] = useState<InboxRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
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
                </small>
              </span>
              <Button
                variant="line"
                size="sm"
                icon="download"
                busy={saving === r.envelope}
                onClick={() => void save(r)}
              >
                Save sealed file
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className={o.facts}>
        <p>
          Each file is a QoreSeal v1 envelope, sealed with ML-KEM-1024 to the key your address registered on QoreChain.
          Open it with that key in any QoreSeal app: chain <code>{NETWORK.chainId}</code>, purpose{" "}
          <code>{Purpose.message}</code>.
        </p>
        <p>
          QoreX can sign you in here but cannot open sealed files yet: it offers pages no way to use its decryption key.
          Until it does, open them with the QoreSeal library, or in Mizuhiki&rsquo;s inbox (&ldquo;Open a sealed
          file&rdquo;) on an account that holds the key.
        </p>
      </div>
      <LockLine>Mizuhiki stores these sealed and cannot read them.</LockLine>
    </>
  );
}
