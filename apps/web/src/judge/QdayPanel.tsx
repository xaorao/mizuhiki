"use client";
/**
 * /judge section 3, step 4: open its mail with the stolen key (ARCHITECTURE 8s, W7.2). The throwaway account's X25519
 * secret, the classical half of its sealing key, is published; its ML-KEM-1024 secret is not. A line the visitor writes
 * is sealed here two ways: classically (X25519, HKDF-SHA-256, AES-256-GCM) and as every Mizuhiki item (QoreSeal hybrid,
 * to the ML-KEM-1024 key read from both QoreChain nodes). With the stolen half the classical copy opens; QoreSeal's own
 * `open` refuses the Mizuhiki envelope. The same is then run on an envelope our server has held for the account.
 */
import { useState } from "react";
import { Button, StatusChip, TextArea } from "@mizuhiki/ui";
import {
  Purpose,
  breakWithClassicalHalf,
  fromUtf8,
  openItem,
  bytesOfHex,
  classicalOpen,
  classicalSeal,
  hexOf,
  sealItem,
  sha256Hex,
  utf8,
  type BreakAttempt,
  type ClassicalSealed,
} from "@mizuhiki/core";
import { NETWORK, kemKeyChecked } from "@mizuhiki/chain";
import { generateSealKeys, recipientOf } from "@qorechain/qoreseal";
import { api } from "@/lib/api";
import { failureText } from "@/lib/failure";
import { CurlRow } from "./parts";
import { STOLEN } from "./thief";
import s from "./judge.module.css";

const SEALING = STOLEN.sealing;
const stolenX25519 = () => bytesOfHex(SEALING.x25519SecretKey);
const snippet = (b: Uint8Array) => `${hexOf(b.slice(0, 18))}…`;

type Sealed = { classical: ClassicalSealed; envelope: Uint8Array; hash: string; block: string; kem: Uint8Array };
type Broken = { classical: string | null; classicalError: string | null; hybrid: BreakAttempt; control: boolean };

/** The account's ML-KEM-1024 public key from both nodes; it must be the one the published file names. */
async function accountKem(): Promise<{ key: Uint8Array; block: string }> {
  const { value: kem, check } = await kemKeyChecked(STOLEN.address);
  if (!kem.publicKey || sha256Hex(kem.publicKey) !== SEALING.mlKem1024PublicKeySha256)
    throw new Error("QoreChain holds another sealing key for this account than the published one.");
  return { key: kem.publicKey, block: check.height.toLocaleString("en-US") };
}

/**
 * The control: a throwaway key pair whose both halves this page holds. Its envelope opens with both and is refused
 * with the X25519 half alone, which shows the refusal is the missing ML-KEM-1024 secret and not a broken envelope.
 */
function controlHolds(line: string): boolean {
  const k = generateSealKeys();
  const env = sealItem({ purpose: Purpose.message, readers: [recipientOf(k)], plaintext: utf8(line) });
  const both = openItem({ purpose: Purpose.message, envelope: env.envelope, keys: k });
  const half = breakWithClassicalHalf({
    envelope: env.envelope,
    purpose: Purpose.message,
    x25519SecretKey: k.x25519SecretKey,
    mlkemPublicKey: k.mlkemPublicKey,
  });
  return fromUtf8(both) === line && !half.opened;
}

export function QdayPanel() {
  const [line, setLine] = useState("Meet at the north gate at 7. Bring the signed copy.");
  const [sealed, setSealed] = useState<Sealed | null>(null);
  const [broken, setBroken] = useState<Broken | null>(null);
  const [harvest, setHarvest] = useState<BreakAttempt | "gone" | null>(null);
  const [busy, setBusy] = useState<"seal" | "break" | "harvest" | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const seal = async () => {
    setBusy("seal");
    setErr(null);
    setBroken(null);
    try {
      const kem = await accountKem();
      const x25519PublicKey = bytesOfHex(SEALING.x25519PublicKey);
      const env = sealItem({
        purpose: Purpose.message,
        readers: [{ mlkemPublicKey: kem.key, x25519PublicKey }],
        plaintext: utf8(line),
      });
      setSealed({
        classical: await classicalSeal(line, x25519PublicKey),
        envelope: env.envelope,
        hash: env.hash,
        block: kem.block,
        kem: kem.key,
      });
    } catch (e) {
      setErr(failureText(e, "It could not be sealed here. Nothing was sent."));
    } finally {
      setBusy(null);
    }
  };

  const breakIt = async () => {
    if (!sealed) return;
    setBusy("break");
    let classical: string | null = null;
    let classicalError: string | null = null;
    try {
      classical = await classicalOpen(sealed.classical, stolenX25519());
    } catch (e) {
      classicalError = (e as Error).message || "it did not open";
    }
    const hybrid = breakWithClassicalHalf({
      envelope: sealed.envelope,
      purpose: Purpose.message,
      x25519SecretKey: stolenX25519(),
      mlkemPublicKey: sealed.kem,
      chainId: NETWORK.chainId,
    });
    setBroken({ classical, classicalError, hybrid, control: controlHolds(line) });
    setBusy(null);
  };

  const tryHarvest = async () => {
    const h = SEALING.harvest;
    setBusy("harvest");
    setErr(null);
    try {
      const [bytes, kem] = await Promise.all([api.blob(h.envelope), accountKem()]);
      setHarvest(
        breakWithClassicalHalf({
          envelope: bytes,
          purpose: Purpose.message,
          x25519SecretKey: stolenX25519(),
          mlkemPublicKey: kem.key,
          chainId: NETWORK.chainId,
        }),
      );
    } catch (e) {
      const gone = (e as { status?: number }).status === 404;
      if (gone) setHarvest("gone");
      else setErr(failureText(e, "The stored envelope could not be fetched. Try again."));
    } finally {
      setBusy(null);
    }
  };

  const held = broken ? !broken.hybrid.opened : null;
  return (
    <section className={[s.panel, s.attack].join(" ")} data-testid="attack-qday" aria-labelledby="qday-h">
      <h3 id="qday-h">4. Open its mail with the stolen key</h3>
      <p>
        A quantum computer breaks X25519 the same way it breaks the signing key above. This account&apos;s X25519
        secret, the classical half of its sealing key, is published in the same file; its ML-KEM-1024 secret is not.
        Write a line: this browser seals it to the account two ways, then tries both with the stolen half.
      </p>
      <div className={s.fill}>
        <TextArea label="A line to seal" value={line} onChange={(e) => setLine(e.target.value)} maxLength={500} />
      </div>
      <div className={s.row}>
        <Button
          variant="cord"
          icon="lock"
          busy={busy === "seal"}
          disabled={!line.trim() || !!busy}
          onClick={() => void seal()}
        >
          Seal it both ways
        </Button>
        <Button
          variant="cord"
          icon="key"
          busy={busy === "break"}
          disabled={!sealed || !!busy}
          onClick={() => void breakIt()}
        >
          Break the classical key
        </Button>
      </div>
      {err ? (
        <p className={s.bad} role="alert">
          {err}
        </p>
      ) : null}
      {sealed ? (
        <dl className={s.facts} data-testid="qday-sealed">
          <div>
            <dt>Classical (X25519 + AES-256-GCM)</dt>
            <dd>
              <code>{snippet(sealed.classical.ciphertext)}</code>
            </dd>
          </div>
          <div>
            <dt>Mizuhiki (ML-KEM-1024 + X25519)</dt>
            <dd>
              <code>{snippet(sealed.envelope)}</code>, {sealed.envelope.length.toLocaleString("en-US")} bytes, key read
              on both nodes at block {sealed.block}
            </dd>
          </div>
        </dl>
      ) : null}
      {broken ? (
        <div className={s.result} aria-live="polite" data-testid="qday-result">
          <StatusChip status={broken.classical !== null ? "danger" : "neutral"}>
            {broken.classical !== null ? "Classical copy: opened with the stolen key" : "Classical copy: not opened"}
          </StatusChip>
          {broken.classical !== null ? (
            <p className={s.chainWords}>
              <b>The thief reads: </b>
              {broken.classical}
            </p>
          ) : (
            <p className={s.small}>{broken.classicalError}</p>
          )}
          <StatusChip status={held ? "ok" : "danger"}>
            {held ? "Mizuhiki envelope: refused by QoreSeal" : "Mizuhiki envelope OPENED: this would be a bug"}
          </StatusChip>
          <p className={s.chainWords}>
            <b>QoreSeal says: </b>
            <code>{broken.hybrid.code}</code> {broken.hybrid.message}
          </p>
          <StatusChip status={broken.control ? "ok" : "danger"}>
            {broken.control
              ? "Control: a throwaway key's envelope opens with both halves, and not with X25519 alone"
              : "Control failed: this result proves nothing"}
          </StatusChip>
          <p className={s.small}>
            Its key is made from both shared secrets. The stolen X25519 secret gives one; the other needs the
            ML-KEM-1024 secret, which no quantum algorithm is known to recover from the public key.
          </p>
        </div>
      ) : null}
      <h4 className={s.subhead}>Harvest now, decrypt later</h4>
      <p>
        An envelope our server has held for this account since{" "}
        {new Date(SEALING.harvest.storedAt).toLocaleDateString("en-GB")}, fetched the way anyone recording traffic
        could, then tried with the stolen half.
      </p>
      <Button
        variant="line"
        icon="download"
        busy={busy === "harvest"}
        disabled={!!busy}
        onClick={() => void tryHarvest()}
      >
        Try the stored envelope
      </Button>
      {harvest === "gone" ? (
        <p className={s.small}>That envelope has passed its 30-day keep; the setup script stores a new one.</p>
      ) : harvest ? (
        <div className={s.result} aria-live="polite" data-testid="qday-harvest">
          <StatusChip status={harvest.opened ? "danger" : "ok"}>
            {harvest.opened ? "The stored envelope OPENED: this would be a bug" : "The stored envelope stays closed"}
          </StatusChip>
          <p className={s.chainWords}>
            <b>QoreSeal says: </b>
            <code>{harvest.code}</code> {harvest.message}
          </p>
        </div>
      ) : null}
      <CurlRow label="Run the same break on the stored envelope from your own machine" command="pnpm qday:check" />
    </section>
  );
}
