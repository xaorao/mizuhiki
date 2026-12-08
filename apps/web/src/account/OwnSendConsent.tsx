"use client";
/**
 * The one place the app asks before an action is sent from the owner's own account (ARCHITECTURE 8j). Mizuhiki's
 * relay normally sends contract actions; when it answers that it cannot (this copy runs none, it is busy, or a limit
 * is reached), the owner may send that one step from their own account, as a hybrid-signed native transaction
 * (ARCHITECTURE 8s). It costs them a network fee, so it is sent only on a clear yes here, with the cost.
 */
import { useEffect, useRef, useState } from "react";
import { setOwnSendConsent, type OwnSendQuestion } from "@mizuhiki/chain/hooks";
import { Button, LockLine, Sheet, ToggleRow } from "@mizuhiki/ui";
import p from "@/passes/passes.module.css";

export function OwnSendConsent() {
  const [q, setQ] = useState<OwnSendQuestion | null>(null);
  const [dontAsk, setDontAsk] = useState(false);
  const answer = useRef<((yes: boolean) => void) | null>(null);
  // "Don't ask again" holds for a copy with no relay at all, and only until this tab closes.
  const noRelayOk = useRef(false);

  useEffect(() => {
    setOwnSendConsent((question) => {
      if (question.code === "RELAY_OFF" && noRelayOk.current) return Promise.resolve(true);
      // One question at a time: an earlier one still open is answered no.
      answer.current?.(false);
      return new Promise<boolean>((resolve) => {
        answer.current = resolve;
        setDontAsk(false);
        setQ(question);
      });
    });
    return () => {
      setOwnSendConsent(undefined);
      answer.current?.(false);
    };
  }, []);

  const close = (yes: boolean) => {
    if (yes && dontAsk && q?.code === "RELAY_OFF") noRelayOk.current = true;
    answer.current?.(yes);
    answer.current = null;
    setQ(null);
  };

  return (
    <Sheet open={q !== null} onClose={() => close(false)} title="Send this step yourself?" history={false}>
      {q ? (
        <div className={p.form}>
          <p>{q.why}</p>
          {q.sent === "unknown" ? (
            <p>
              You can send this same signed step from your own account. If the relay&apos;s copy lands first, yours is
              refused before anything is opened, or fails and costs only its fee: a signed step can take effect once.
            </p>
          ) : null}
          <p>
            Sending it yourself sends this one step from your account, signed with both your keys. It costs up to about
            0.2 test QOR in network fees each time, usually about 0.1.
          </p>
          <p className={p.hint}>
            Nothing is opened on your account: a stolen classical key alone still cannot send anything for you.
          </p>
          {q.code === "RELAY_OFF" ? (
            <ToggleRow
              title="Don't ask again in this tab"
              detail="This copy of Mizuhiki runs no relay, so every on-chain step goes this way."
              checked={dontAsk}
              onChange={setDontAsk}
            />
          ) : null}
          <div className={p.actions}>
            <Button variant="quiet" onClick={() => close(false)}>
              Not now
            </Button>
            <Button icon="send" onClick={() => close(true)}>
              Send it myself
            </Button>
          </div>
          <LockLine>Signed with your post-quantum key, as every step is.</LockLine>
        </div>
      ) : null}
    </Sheet>
  );
}
