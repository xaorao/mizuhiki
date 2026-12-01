"use client";
import { useEffect, useState } from "react";
import { isUnreachable } from "@mizuhiki/chain";

/** A read that is loading, done, could not be made because something was unreachable, or failed for real. */
export type Load<T> = { s: "loading" } | { s: "ok"; v: T } | { s: "offline" } | { s: "failed"; why: string };

/** Run `read` once per attempt; network trouble and real failures are told apart (as on /onchain). */
export function useRead<T>(read: () => Promise<T>, attempt: number): Load<T> {
  const [st, setSt] = useState<Load<T>>({ s: "loading" });
  useEffect(() => {
    let live = true;
    setSt({ s: "loading" });
    read().then(
      (v) => live && setSt({ s: "ok", v }),
      (e: unknown) =>
        live && setSt(isUnreachable(e) ? { s: "offline" } : { s: "failed", why: (e as Error).message || "It failed." }),
    );
    return () => {
      live = false;
    };
  }, [read, attempt]);
  return st;
}
