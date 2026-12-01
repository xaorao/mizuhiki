"use client";
/**
 * Before the relay (ARCHITECTURE 8j) the app opened a two-hour access window on the owner's account for its contract
 * actions. A window still open from then is the one thing a stolen classical key could spend from, so when an
 * account unlocks on a copy that runs a relay, it is closed, once, with the owner's post-quantum key.
 */
import { useEffect } from "react";
import { useToast } from "@mizuhiki/ui";
import { api } from "@/lib/api";
import { useAccount } from "./AccountProvider";

export function OldWindowCloser() {
  const { account } = useAccount();
  const toast = useToast();
  const owner = account?.owner;
  useEffect(() => {
    if (!owner) return;
    const run: { stopped: boolean } = { stopped: false };
    const stopped = () => run.stopped;
    void (async () => {
      const relay = await api.get<{ enabled: boolean }>("/relay");
      if (!relay.enabled || stopped()) return;
      // Loaded here, only for an unlocked account that runs a relay: a visitor's page never needs QoreChain's code for it.
      const { closeWindow, readWindow } = await import("@mizuhiki/chain");
      const w = await readWindow(owner.address);
      if (stopped() || !w.live || w.remainingTxs === 0n) return;
      await closeWindow(owner);
      if (!stopped()) toast.show("Closed an access window an older version of Mizuhiki left open on your account.");
    })().catch(() => undefined); // checked again at the next unlock; Settings shows any window still open
    return () => {
      run.stopped = true;
    };
  }, [owner, toast]);
  return null;
}
