"use client";
/**
 * The question asked when only one of QoreChain's two public nodes answers (ARCHITECTURE 8k). Who owns a name and
 * which keys an account uses are read on both nodes and compared; with one node there is nothing to compare against,
 * so the browser goes on with that node alone only on a clear yes. The yes is for that missing node only and holds
 * ten minutes in this tab; work nobody is watching (a guardian's hand-over pass) never uses one node.
 */
import { useEffect, useRef, useState } from "react";
import { setOneNodeConsent } from "@mizuhiki/chain/hooks";
import { Button, LockLine, Sheet } from "@mizuhiki/ui";
import p from "@/passes/passes.module.css";
import { framed } from "@/lib/framed";

const HOLD_MS = 10 * 60_000;

export function OneNodeConsent() {
  const [missing, setMissing] = useState<string | null>(null);
  /** When a yes for each missing node runs out. */
  const okUntil = useRef(new Map<string, number>());
  /**
   * One open question per missing node: reads that hit the same outage share its answer, and an answer about one
   * node never answers a read where the other is the one missing. Questions about different nodes are asked in turn.
   */
  const pending = useRef(new Map<string, { promise: Promise<boolean>; resolve: (yes: boolean) => void }>());
  const shown = useRef<string | null>(null);

  useEffect(() => {
    // In another site's frame the question is never asked: with one node there is nothing to compare, so it is a no.
    if (framed()) return;
    const showNext = () => {
      const next = pending.current.keys().next();
      shown.current = next.done ? null : next.value;
      setMissing(shown.current);
    };
    setOneNodeConsent((q) => {
      if (Date.now() < (okUntil.current.get(q.missing) ?? 0)) return Promise.resolve(true);
      const open = pending.current.get(q.missing);
      if (open) return open.promise;
      let resolve: (yes: boolean) => void = () => undefined;
      const promise = new Promise<boolean>((r) => {
        resolve = r;
      });
      pending.current.set(q.missing, { promise, resolve });
      if (shown.current === null) showNext();
      return promise;
    });
    const all = pending.current;
    return () => {
      setOneNodeConsent(undefined);
      for (const q of all.values()) q.resolve(false);
      all.clear();
    };
  }, []);

  const close = (yes: boolean) => {
    const node = shown.current;
    if (!node) return;
    if (yes) okUntil.current.set(node, Date.now() + HOLD_MS);
    pending.current.get(node)?.resolve(yes);
    pending.current.delete(node);
    const next = pending.current.keys().next();
    shown.current = next.done ? null : next.value;
    setMissing(shown.current);
  };

  return (
    <Sheet
      open={missing !== null}
      onClose={() => close(false)}
      title="Only one QoreChain node answered"
      history={false}
    >
      {missing ? (
        <div className={p.form}>
          <p>
            This browser reads who owns a name and which keys an account uses from QoreChain&apos;s two public nodes,
            and compares their answers. {missing.charAt(0).toUpperCase() + missing.slice(1)} did not answer just now, so
            there is nothing to compare against.
          </p>
          <p>
            You can go on with the other node&apos;s answer alone. It is still read by this browser, not by Mizuhiki,
            and a message&apos;s receipt will say it was checked on one node. Or wait a moment and try again.
          </p>
          <div className={p.actions}>
            <Button variant="quiet" onClick={() => close(false)}>
              Wait
            </Button>
            <Button icon="check" onClick={() => close(true)}>
              Go on with one node
            </Button>
          </div>
          <LockLine>A yes holds for 10 minutes in this tab, while {missing} is not answering.</LockLine>
        </div>
      ) : null}
    </Sheet>
  );
}
