"use client";
/**
 * Pay from Keplr or Leap (Win plan W2.2). The wallet makes the classical signature; QoreChain also needs an ML-DSA-87
 * one, which this page makes from a recovery code the person keeps (QoreChain's official wallet adapter; see
 * packages/chain/src/extwallet.ts). This step gets the account ready to pay:
 *
 *   connect the wallet, then
 *   - no QOR yet: say so, with the faucet;
 *   - a key is registered: ask for the recovery code that made it and check it is that key;
 *   - no key yet: make a recovery code, show it once, and register the key with one transaction the wallet signs.
 *
 * The code and the key stay in this tab's memory; nothing is stored or sent.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, CopyValue, Oops, TextField } from "@mizuhiki/ui";
import {
  NETWORK,
  accountInfo,
  connectExtWallet,
  extKeyFromCode,
  extPqState,
  newRecoveryCode,
  registerPqKeyViaWallet,
  type ExtSession,
} from "@mizuhiki/chain";
import { EXT_NAMES, extProvider, type ExtLink, type ExtWalletId } from "@/lib/pay";
import { failureText } from "@/lib/failure";
import s from "./ExtWalletGate.module.css";

type Step =
  | { k: "connecting" }
  | { k: "failed"; message: string }
  | { k: "nofunds"; session: ExtSession }
  | { k: "code"; session: ExtSession; registered: Uint8Array }
  | { k: "setup"; session: ExtSession; code: string | null }
  | { k: "registering"; session: ExtSession };

export function ExtWalletGate({
  id,
  onReady,
}: {
  id: ExtWalletId;
  /** The account can pay: the wallet, its classical key and the post-quantum key from the code. */
  onReady: (link: ExtLink) => void;
}) {
  const who = EXT_NAMES[id];
  const [step, setStep] = useState<Step>({ k: "connecting" });
  const [typed, setTyped] = useState("");
  const [codeError, setCodeError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const inspect = useCallback(async (session: ExtSession) => {
    if (!(await accountInfo(session.address)).exists) return setStep({ k: "nofunds", session });
    const pq = await extPqState(session.address);
    setStep(
      pq.state === "has" ? { k: "code", session, registered: pq.publicKey } : { k: "setup", session, code: null },
    );
  }, []);

  const connect = useCallback(async () => {
    setStep({ k: "connecting" });
    setProblem(null);
    const wallet = extProvider(id);
    if (!wallet) return setStep({ k: "failed", message: `${who} was not found in this browser. Nothing was sent.` });
    try {
      const session = await connectExtWallet(wallet);
      if (alive.current) await inspect(session);
    } catch (e) {
      if (alive.current)
        setStep({ k: "failed", message: failureText(e, `${who} could not be connected. Nothing was sent.`) });
    }
  }, [id, who, inspect]);
  useEffect(() => {
    void connect();
  }, [connect]);

  const submitCode = async (session: ExtSession, registered: Uint8Array) => {
    const wallet = extProvider(id);
    if (!wallet) return;
    setBusy(true);
    setCodeError(undefined);
    try {
      const key = await extKeyFromCode(typed.trim(), session.address, registered);
      setTyped("");
      onReady({ id, wallet, session, key });
    } catch (e) {
      setCodeError(failureText(e, "That code did not work."));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const makeCode = async (session: ExtSession) => {
    setBusy(true);
    try {
      setSaved(false);
      setStep({ k: "setup", session, code: await newRecoveryCode() });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const register = async (session: ExtSession, code: string) => {
    const wallet = extProvider(id);
    if (!wallet) return;
    setProblem(null);
    setStep({ k: "registering", session });
    try {
      const key = await extKeyFromCode(code, session.address);
      await registerPqKeyViaWallet(wallet, session, key);
      if (alive.current) onReady({ id, wallet, session, key });
    } catch (e) {
      if (alive.current) {
        setProblem(failureText(e, `The key could not be registered. Nothing was lost; try again.`));
        setStep({ k: "setup", session, code });
      }
    }
  };

  if (step.k === "connecting")
    return (
      <div className={s.gate} aria-live="polite">
        <div className={s.wait}>
          <span className={s.spin} aria-hidden="true" />
          <p>Approve the connection in {who}. This page asks it to add QoreChain testnet and to show your account.</p>
        </div>
      </div>
    );

  if (step.k === "failed")
    return (
      <div className={s.gate}>
        <Oops
          title={`${who} did not connect`}
          action={
            <Button size="sm" variant="line" icon="refresh" onClick={() => void connect()}>
              Try again
            </Button>
          }
        >
          {step.message}
        </Oops>
      </div>
    );

  if (step.k === "nofunds")
    return (
      <div className={s.gate}>
        <h3>This {who} account has no test QOR yet</h3>
        <p>
          QoreChain testnet does not know it until it receives some, and it needs a little for the network fee. Get test
          QOR from the{" "}
          <a href={NETWORK.faucet} target="_blank" rel="noreferrer">
            faucet
          </a>{" "}
          for <b>{step.session.address}</b>, then check again.
        </p>
        <div className={s.row}>
          <Button
            variant="line"
            icon="refresh"
            onClick={() => {
              setStep({ k: "connecting" });
              void inspect(step.session).catch((e: unknown) =>
                setStep({ k: "failed", message: failureText(e, "QoreChain could not be reached. Try again.") }),
              );
            }}
          >
            Check again
          </Button>
        </div>
      </div>
    );

  if (step.k === "code") {
    const { session, registered } = step;
    return (
      <form
        className={s.gate}
        onSubmit={(e) => {
          e.preventDefault();
          void submitCode(session, registered);
        }}
      >
        <h3>Your recovery code</h3>
        <p>
          This {who} account has a post-quantum key on QoreChain. Type the recovery code that made it. It stays in this
          tab and is sent nowhere. Without it, this account cannot pay from here: use QoreX or another account.
        </p>
        <TextField
          label="Recovery code"
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value);
            setCodeError(undefined);
          }}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          placeholder="QRC1-…"
          error={codeError}
        />
        <Button type="submit" variant="line" icon="key" busy={busy} disabled={!typed.trim() || busy}>
          Use this code
        </Button>
      </form>
    );
  }

  if (step.k === "registering")
    return (
      <div className={s.gate} aria-live="polite">
        <div className={s.wait}>
          <span className={s.spin} aria-hidden="true" />
          <p>
            Approve the one-time registration in {who}. It is a small transaction that costs a few hundredths of a QOR.
          </p>
        </div>
      </div>
    );

  // setup
  const { session, code } = step;
  return (
    <div className={s.gate}>
      <h3>One-time setup for post-quantum protection</h3>
      <p>
        QoreChain wants two signatures on every transaction. {who} makes one. This page makes the other, from a recovery
        code that only you keep. You write the code down, then {who} asks you to approve one small transaction that
        registers it for{" "}
        <b>
          {session.address.slice(0, 12)}…{session.address.slice(-6)}
        </b>
        .
      </p>
      {code === null ? (
        <Button variant="line" icon="key" busy={busy} onClick={() => void makeCode(session)}>
          Make my recovery code
        </Button>
      ) : (
        <>
          <div className={s.codeBox} data-testid="recovery-code">
            <CopyValue value={code} label="Recovery code" />
          </div>
          <p>
            Keep it somewhere safe, apart from your {who} recovery phrase. This page cannot show it again, and without
            it this account cannot pay from here.
          </p>
          <label className={s.saved}>
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I have saved this
            code.
          </label>
          {problem ? <Oops title="Not registered">{problem}</Oops> : null}
          <Button variant="cord" icon="check" disabled={!saved} onClick={() => void register(session, code)}>
            Register in {who}
          </Button>
        </>
      )}
    </div>
  );
}
