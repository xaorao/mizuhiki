"use client";
/**
 * One room on this device: its server record, its opened lines, the derived
 * state, live updates, and the chores an admin's device does on its own
 * (changing the key after someone left; letting invites in when approval is off).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "@/account/AccountProvider";
import { readRoom } from "@mizuhiki/chain";
import { membershipHash, roomIdBytes32 } from "@mizuhiki/core";
import { API_URL } from "@/lib/api";
import {
  epochMembers,
  admitWaiting,
  provenRequests,
  markRead,
  rotateAfterLeave,
  syncRoom,
  withToken,
  type JoinRequest,
  type Line,
  type RoomDetail,
} from "./engine";
import { derive, snippetOf, type Derived } from "./derive";
import { publishSummary } from "./summaries";
import { failureText } from "@/lib/failure";

export type Tokened = ReturnType<typeof withToken>;

/**
 * One live socket per tab, shared by every room screen in it. It carries no
 * content, only "something new" with a kind; subscribers decide what to reload.
 */
/** Which requests, at which key period, a proved list belongs to. */
const requestsKey = (detail: RoomDetail, requests: JoinRequest[]) =>
  `${String(detail.epoch)}|${requests.map((q) => `${q.address}:${q.at}`).join(",")}`;

/** A failed admin chore (a key change after someone left, letting people in) is tried again after this long. */
const CHORE_RETRY_MS = 30_000;

const listeners = new Set<(kind: string) => void>();
const liveness = new Set<(on: boolean) => void>();
let socket: { ws: WebSocket | null; stop: boolean; retry?: ReturnType<typeof setTimeout> } | null = null;
let isLive = false;

function openSocket(token: () => Promise<string>) {
  const state: NonNullable<typeof socket> = { ws: null, stop: false };
  socket = state;
  const connect = async () => {
    const t = await token().catch(() => null);
    if (state.stop || !t) return;
    const ws = new WebSocket(`${API_URL.replace(/^http/, "ws")}/owner/events`);
    state.ws = ws;
    ws.onopen = () => ws.send(t);
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as { type: string; kind?: string };
      if (msg.type === "ready") {
        isLive = true;
        for (const f of liveness) f(true);
      }
      if (msg.type === "new" && msg.kind) for (const f of listeners) f(msg.kind);
    };
    ws.onclose = () => {
      isLive = false;
      for (const f of liveness) f(false);
      if (!state.stop) state.retry = setTimeout(() => void connect(), 5000);
    };
  };
  void connect();
}

export function useRoomEvents(onEvent: (kind: string) => void): boolean {
  const { token } = useAccount();
  const [live, setLive] = useState(isLive);
  const cb = useRef(onEvent);
  cb.current = onEvent;
  useEffect(() => {
    const f = (k: string) => cb.current(k);
    listeners.add(f);
    liveness.add(setLive);
    if (!socket) openSocket(token);
    return () => {
      listeners.delete(f);
      liveness.delete(setLive);
      if (listeners.size === 0 && socket) {
        socket.stop = true;
        clearTimeout(socket.retry);
        socket.ws?.close();
        socket = null;
      }
    };
  }, [token]);
  return live;
}

/** Collapse a burst of events into one call after a short pause. */
export function useDebounced(fn: () => void, ms = 350): () => void {
  const t = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const f = useRef(fn);
  f.current = fn;
  useEffect(() => () => clearTimeout(t.current), []);
  return useCallback(() => {
    clearTimeout(t.current);
    t.current = setTimeout(() => f.current(), ms);
  }, [ms]);
}

export interface RoomState {
  detail: RoomDetail | null;
  lines: Line[];
  derived: Derived | null;
  /** Pending join requests proved on this device (provenRequests); only these can be approved or let in. */
  requests: JoinRequest[];
  /** Pending requests that could not be proved (no valid signatures, or QoreChain unreadable just now). */
  hiddenRequests: number;
  loading: boolean;
  error: string | null;
  live: boolean;
  /** What the device is doing on its own, said plainly while it runs. */
  chore: string | null;
  /**
   * The member list from the server checked against the room's record on QoreChain:
   * "ok" when the hash matches, "mismatch" when it does not (shown to the person), "unknown" while checking
   * or when there is nothing to check (someone no longer in the room).
   */
  chainCheck: "ok" | "mismatch" | "unknown";
  /** A token-bearing account for engine calls. */
  acct: () => Promise<Tokened>;
  reload: () => Promise<void>;
}

export function useRoom(roomId: string): RoomState {
  const { account, token } = useAccount();
  const [detail, setDetail] = useState<RoomDetail | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [requests, setRequests] = useState<JoinRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chore, setChore] = useState<string | null>(null);
  const busy = useRef(false);
  const again = useRef(false);
  const choring = useRef(false);
  // A reload asked for while one runs is folded into one more pass.
  const pendingReload = useCallback(() => again.current, []);

  const acct = useCallback(async () => {
    if (!account) throw new Error("Unlock your account first.");
    return withToken(account, await token());
  }, [account, token]);

  const reload = useCallback(async () => {
    if (busy.current) {
      again.current = true;
      return;
    }
    busy.current = true;
    try {
      do {
        again.current = false;
        const a = await acct();
        const r = await syncRoom(a, roomId);
        setDetail(r.detail);
        setLines(r.lines);
        setRequests(r.requests);
        setError(null);
      } while (pendingReload());
    } catch (e) {
      setError(failureText(e, "This room could not be opened. Try again."));
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [acct, roomId, pendingReload]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const soon = useDebounced(() => void reload());
  const live = useRoomEvents((kind) => {
    if (kind === "room" || kind === "roomreq") soon();
  });

  const derived = useMemo(() => (detail ? derive(lines, detail.members, detail.epochs) : null), [detail, lines]);

  // Join requests are shown, approved and let in only once proved on this device (provenRequests): the server's list
  // alone is never enough. Background work, so never on one node and never a question.
  const [proven, setProven] = useState<{
    ok: JoinRequest[];
    auto: JoinRequest[];
    history: "share" | "hide";
    hidden: number;
    key: string;
  }>({ ok: [], auto: [], history: "hide", hidden: 0, key: "" });
  useEffect(() => {
    if (!detail || !derived) return;
    const key = requestsKey(detail, requests);
    if (proven.key === key) return;
    let alive = true;
    provenRequests(roomId, detail, derived, requests, { oneNode: "never" }).then(
      (r) => {
        if (alive) setProven({ ok: r.proven, auto: r.auto, history: r.historyDefault, hidden: r.unproven.length, key });
      },
      () => {
        // QoreChain could not be read just now: nothing is shown as proved, and the next refresh checks again.
        if (alive) setProven({ ok: [], auto: [], history: "hide", hidden: requests.length, key: "" });
      },
    );
    return () => {
      alive = false;
    };
  }, [detail, derived, requests, roomId, proven.key]);

  // The room list does not reopen the room that is open here; this screen hands it the summary.
  useEffect(() => {
    if (!derived || !detail) return;
    const last = [...derived.items].reverse().find((i) => i.type === "message");
    publishSummary(roomId, {
      lastSeq: derived.lastSeq.toString(),
      name: derived.info.name,
      type: derived.info.type,
      photo: derived.info.photo,
      preview: last?.type === "message" ? { author: last.author, text: snippetOf(last.body) } : null,
    });
  }, [derived, detail, roomId]);

  // Mark what is on screen as read.
  const lastSeq = derived?.lastSeq ?? 0n;
  useEffect(() => {
    if (lastSeq > 0n && detail?.me.status === "active")
      void acct()
        .then((a) => markRead(a, roomId, lastSeq))
        .catch(() => undefined);
  }, [lastSeq, detail?.me.status, acct, roomId]);

  // Admin chores. They run once at a time and say what they are doing. One that fails is tried again after a pause,
  // not at once: an error that persists must not turn into a loop of requests.
  const choreRetryAt = useRef(0);
  const choreTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (choreTimer.current) clearTimeout(choreTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (!detail || !derived || choring.current || Date.now() < choreRetryAt.current) return;
    const admin = detail.me.status === "active" && (detail.me.role === "owner" || detail.me.role === "admin");
    if (!admin) return;
    // Letting people in without asking needs both the room's signed setting and QoreChain's newest approval note to
    // say so (provenRequests `auto`); the server's copy of the setting decides nothing. The proved list must also be the
    // one for these very requests: right after a change it can still describe the requests from before it.
    const waitingAuto =
      !derived.info.approval && proven.auto.length > 0 && proven.key === requestsKey(detail, requests);
    if (!detail.needsRotation && !waitingAuto) return;
    choring.current = true;
    void (async () => {
      let done = false;
      try {
        const a = await acct();
        if (detail.needsRotation) {
          setChore("Someone left. Changing the room key so they cannot read new messages…");
          await rotateAfterLeave(a, roomId);
        } else if (waitingAuto) {
          setChore(
            `Letting ${proven.auto.length === 1 ? "1 person" : `${proven.auto.length} people`} in from an invite link…`,
          );
          await admitWaiting(a, roomId, proven.history, proven.auto);
        }
        done = true;
      } catch (e) {
        setError(failureText(e, "This room could not be opened. Try again."));
        choreRetryAt.current = Date.now() + CHORE_RETRY_MS;
        if (choreTimer.current) clearTimeout(choreTimer.current);
        choreTimer.current = setTimeout(() => void reload(), CHORE_RETRY_MS);
      } finally {
        setChore(null);
        choring.current = false;
        if (done) void reload();
      }
    })();
  }, [detail, derived, requests, proven.auto, proven.key, proven.history, acct, roomId, reload]);

  // Check the member list against QoreChain once per key period.
  const [chainCheck, setChainCheck] = useState<RoomState["chainCheck"]>("unknown");
  const checkedFor = useRef<string>("");
  useEffect(() => {
    if (detail?.me.status !== "active") {
      setChainCheck("unknown");
      return;
    }
    const active = epochMembers(detail);
    const key = `${detail.epoch}:${active
      .map((m) => m.address)
      .sort()
      .join(",")}`;
    if (checkedFor.current === key) return;
    let alive = true;
    // A check nobody asked for: never on one node, and never a question.
    void readRoom(roomIdBytes32(roomId), { oneNode: "never" }).then(
      (c) => {
        if (!alive) return;
        // QoreChain is ahead when another admin's change has not reached this server yet: check again on the next refresh.
        if (c.epoch !== BigInt(detail.epoch)) return setChainCheck("unknown");
        checkedFor.current = key;
        setChainCheck(
          c.membershipHash.toLowerCase() === membershipHash(roomId, c.epoch, active).toLowerCase() ? "ok" : "mismatch",
        );
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [detail, roomId]);

  return {
    detail,
    lines,
    derived,
    requests: proven.ok,
    hiddenRequests: proven.hidden,
    loading,
    error,
    live,
    chore,
    chainCheck,
    acct,
    reload,
  };
}
