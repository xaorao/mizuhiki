"use client";
/**
 * Open a sealed file made by any QoreSeal v1 app (ARCHITECTURE 8s, W7.3): hybrid or ML-KEM-only, sealed to this
 * account's key, under the purpose the sender's app used. It is opened here with the account's keys; nothing is
 * uploaded and nothing leaves the device.
 */
import { useEffect, useMemo, useState } from "react";
import { Button, LockLine, Oops, Sheet, TextField } from "@mizuhiki/ui";
import { Purpose, envelopeFacts, openItem } from "@mizuhiki/core";
import type { Account } from "@/account/AccountProvider";
import { failureText } from "@/lib/failure";
import s from "./inbox.module.css";

type Opened = { text: string | null; bytes: Uint8Array };

/** Text when the bytes are readable UTF-8; a Mizuhiki message shows its words. */
function readable(bytes: Uint8Array): string | null {
  let t: string;
  try {
    t = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  try {
    const j = JSON.parse(t) as { kind?: unknown; text?: unknown };
    if (j.kind === "message" && typeof j.text === "string") return j.text;
  } catch {
    // plain text
  }
  return t;
}

export function OpenSealedSheet({ account, onClose }: { account: Account; onClose: () => void }) {
  const [file, setFile] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [purpose, setPurpose] = useState<string>(Purpose.message);
  const [err, setErr] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const facts = useMemo(() => {
    if (!file) return null;
    try {
      return envelopeFacts(file.bytes);
    } catch {
      return null;
    }
  }, [file]);
  const download = useMemo(() => (opened ? URL.createObjectURL(new Blob([opened.bytes as BlobPart])) : null), [opened]);
  useEffect(() => () => (download ? URL.revokeObjectURL(download) : undefined), [download]);

  const open = () => {
    if (!file) return;
    setErr(null);
    try {
      const bytes = openItem({ purpose: purpose.trim(), envelope: file.bytes, keys: account.keys.seal });
      setOpened({ text: readable(bytes), bytes });
    } catch (e) {
      setErr(failureText(e, "It did not open with this account's key. Nothing was changed."));
    }
  };

  return (
    <Sheet open onClose={onClose} title="Open a sealed file">
      <div className={s.compose}>
        <p>
          A QoreSeal file sealed to your key by another app, or one you downloaded. It opens on this device; nothing is
          uploaded.
        </p>
        <label className={s.filePick}>
          <span>Sealed file</span>
          <input
            type="file"
            aria-label="Sealed file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              setOpened(null);
              setErr(null);
              if (!f) return setFile(null);
              void f.arrayBuffer().then((b) => setFile({ name: f.name, bytes: new Uint8Array(b) }));
            }}
          />
        </label>
        {file && !facts ? <Oops title="Not a sealed file">{`${file.name} is not a QoreSeal envelope.`}</Oops> : null}
        {facts ? (
          <p className={s.signedNote}>
            {facts.mode === "mlkem"
              ? "Sealed with ML-KEM-1024 alone (to a key registered on QoreChain)."
              : "Sealed with ML-KEM-1024 and X25519."}{" "}
            {facts.readers === 1 ? "One reader." : `${facts.readers} readers.`}
          </p>
        ) : null}
        <TextField
          label="Purpose"
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
          hint="The label the sender's app sealed it under. Leave it as it is for a Mizuhiki message."
          spellCheck={false}
          autoComplete="off"
        />
        {err ? <Oops title="Not opened">{err}</Oops> : null}
        {opened ? (
          <div className={s.openedFile} aria-live="polite">
            {opened.text !== null ? (
              <pre aria-label="Opened text">{opened.text}</pre>
            ) : (
              <p>Opened: {opened.bytes.length.toLocaleString("en-US")} bytes that are not text.</p>
            )}
            {download ? (
              <a href={download} download={`${file?.name.replace(/\.qseal$/i, "") ?? "opened"}.opened`}>
                Save the opened file
              </a>
            ) : null}
          </div>
        ) : null}
        <Button variant="cord" size="lg" full icon="key" disabled={!facts || !purpose.trim()} onClick={open}>
          Open with my key
        </Button>
        <LockLine>Opened in this browser with your keys. Mizuhiki never sees the file or what is inside.</LockLine>
      </div>
    </Sheet>
  );
}
