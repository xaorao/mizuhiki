"use client";
/**
 * The visitor's private status page for a message sent without an account (ARCHITECTURE 8n). The key is in the link's
 * fragment, which browsers never send to a server: this page asks the server only for the status by its id, then opens
 * each reply here with the key and checks the owner's signature against QoreChain. It shows delivered, opened (only
 * while the owner allows it) and the owner's replies, and looks again every few seconds while it is open.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ButtonLink, Chip, Icon, Musubi, Skeleton, StatusChip, Wordmark } from "@mizuhiki/ui";
import { isNodesDisagree, isUnreachable } from "@mizuhiki/chain";
import { ApiFailure } from "@/lib/api";
import { failureText } from "@/lib/failure";
import { fetchStatus, openServedReply, readLink, statusWhat, type OpenedReply, type ServedStatus } from "./model";
import s from "./replies.module.css";

const POLL_MS = 15_000;

type Load =
  | { s: "loading" }
  | { s: "error"; title: string; detail: string; retry?: boolean }
  | { s: "ok"; status: ServedStatus; replies: OpenedReply[]; unopened: number; ownerName: string | null };

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function StatusPage({ id }: { id: string }) {
  const [load, setLoad] = useState<Load>({ s: "loading" });
  const link = useRef<ReturnType<typeof readLink> | null>(null);
  const opened = useRef(new Map<string, OpenedReply>());
  const ownerName = useRef<string | null | undefined>(undefined);
  const stopped = useRef(false);

  const refresh = useCallback(async () => {
    const l = link.current;
    if (!l || typeof l === "string") return;
    try {
      const status = await fetchStatus(id);
      // The server must name the account the link was made for: anything else is not this message's status.
      if (status.owner !== l.owner) {
        stopped.current = true;
        setLoad({
          s: "error",
          title: "This status is for a different page",
          detail:
            "The server's answer does not match the page this link was made for, so nothing was opened. Do not trust it.",
        });
        return;
      }
      let unopened = 0;
      for (const r of status.replies) {
        // A reply that checked out stays; one the owner's key could not be checked for is looked at again.
        const have = opened.current.get(r.hash);
        if (have && have.check !== "unknown") continue;
        try {
          opened.current.set(r.hash, await openServedReply(l, r));
        } catch {
          unopened++;
        }
      }
      if (ownerName.current === undefined) {
        ownerName.current = null;
        void import("@/rooms/engine").then(async ({ nameOf }) => {
          ownerName.current = await nameOf(l.owner).catch(() => null);
          setLoad((c) => (c.s === "ok" ? { ...c, ownerName: ownerName.current ?? null } : c));
        });
      }
      const replies = status.replies.flatMap((r) => opened.current.get(r.hash) ?? []);
      setLoad({ s: "ok", status, replies, unopened, ownerName: ownerName.current ?? null });
    } catch (e) {
      if (e instanceof ApiFailure && e.status === 404) {
        stopped.current = true;
        setLoad({
          s: "error",
          title: "There is nothing at this link",
          detail:
            "It may have expired: sealed copies and their status are deleted after a while, or the page's owner deleted them. Nothing was opened.",
        });
      } else if (isUnreachable(e) || isNodesDisagree(e) || e instanceof ApiFailure) {
        // Keep showing what is already on screen; only a first load has nothing to show.
        setLoad((c) =>
          c.s === "ok"
            ? c
            : {
                s: "error",
                retry: true,
                title: "The status could not be reached",
                detail: failureText(e, "Mizuhiki could not be reached. Check your connection and reload."),
              },
        );
      } else {
        setLoad({
          s: "error",
          retry: true,
          title: "This status could not be opened",
          detail: "Something went wrong on this device. Nothing was changed. Reload to try again.",
        });
      }
    }
  }, [id]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    // The key is in the fragment, and changing only the fragment (pasting the full link into this tab after opening a
    // keyless one) does not reload the page: read it again whenever it changes.
    const begin = () => {
      clearInterval(timer);
      opened.current.clear();
      ownerName.current = undefined;
      stopped.current = false;
      const l = readLink(id, window.location.hash);
      link.current = l;
      if (l === "no-key") {
        stopped.current = true;
        setLoad({
          s: "error",
          title: "This link is missing its key",
          detail:
            "Status links carry their key after the # sign, and it is what opens replies. Open the link exactly as you saved it. Nothing was opened.",
        });
        return;
      }
      if (l === "mismatch") {
        stopped.current = true;
        setLoad({
          s: "error",
          title: "This link is damaged",
          detail: "Its key and its address do not belong together, so it cannot be used. Nothing was opened.",
        });
        return;
      }
      setLoad({ s: "loading" });
      void refresh();
      timer = setInterval(() => {
        if (!stopped.current && document.visibilityState === "visible") void refresh();
      }, POLL_MS);
    };
    begin();
    window.addEventListener("hashchange", begin);
    return () => {
      window.removeEventListener("hashchange", begin);
      clearInterval(timer);
    };
  }, [id, refresh]);

  return (
    <div className={s.stage}>
      <header className={s.bar}>
        <Wordmark size={22} href="/" />
      </header>
      <main className={s.main}>
        {load.s === "loading" ? (
          <div className={s.paper} aria-busy="true">
            <p className={s.kicker}>Opening your status on this device…</p>
            <Skeleton lines={5} />
          </div>
        ) : load.s === "error" ? (
          <div className={[s.paper, s.center].join(" ")} role="alert">
            <Musubi face="worried" size={110} />
            <h1 className={s.errTitle}>{load.title}</h1>
            <p className={s.muted}>{load.detail}</p>
            <ButtonLink href="/" variant="ghost">
              What is Mizuhiki?
            </ButtonLink>
          </div>
        ) : (
          <StatusView load={load} />
        )}
      </main>
    </div>
  );
}

function StatusView({ load }: { load: Extract<Load, { s: "ok" }> }) {
  const { status, replies, ownerName } = load;
  const who = ownerName ? `@${ownerName}` : "the owner";
  const Who = who.charAt(0).toUpperCase() + who.slice(1);
  const openedLine = !status.openedShared
    ? { on: false, title: "Opened: not shown", detail: `${Who} keeps this private. Replies still arrive here.` }
    : status.opened
      ? { on: true, title: "Opened", detail: `${Who} opened it${status.openedAt ? ` ${when(status.openedAt)}` : ""}.` }
      : status.replies.length > 0
        ? // A reply shows it was read, even when it was opened while "opened" was not being shared.
          { on: true, title: "Replied", detail: `${Who} read it and replied below.` }
        : { on: false, title: "Not opened yet", detail: `You will see it here once ${who} opens it.` };
  return (
    <>
      <div className={s.paper}>
        <div>
          <p className={s.kicker}>PRIVATE STATUS · ステータス</p>
          <h1>
            Your {statusWhat(status.kind)} to {who}
          </h1>
        </div>
        <ol className={s.steps} aria-label="Status">
          <li className={[s.step, s.on].join(" ")}>
            <span className={s.dot}>
              <Icon name="check" size={16} />
            </span>
            <span>
              <b>Delivered</b>
              <small>
                Stored sealed on {when(status.deliveredAt)}. Only {who} can open it.
              </small>
            </span>
          </li>
          <li className={[s.step, openedLine.on ? s.on : s.off].join(" ")}>
            <span className={s.dot}>
              <Icon name={openedLine.on ? "eye" : "clock"} size={16} />
            </span>
            <span>
              <b>{openedLine.title}</b>
              <small>{openedLine.detail}</small>
            </span>
          </li>
          <li className={[s.step, replies.length ? s.on : s.off].join(" ")}>
            <span className={s.dot}>
              <Icon name="reply" size={16} />
            </span>
            <span>
              <b>
                {replies.length
                  ? replies.length === 1
                    ? "Replied"
                    : `${String(replies.length)} replies`
                  : "No reply yet"}
              </b>
              <small>
                {replies.length
                  ? "Opened here, on this device, with the key in your link."
                  : "If there is a reply, it appears here. This page looks again while it is open."}
              </small>
            </span>
          </li>
        </ol>
        {replies.length ? (
          <div className={s.thread} aria-label="Replies">
            {replies.map((r) => (
              <article key={r.hash} className={s.reply}>
                <div className={s.replyHead}>
                  <b>{who === "the owner" ? "Reply" : who}</b>
                  <time dateTime={r.at}>{when(r.at)}</time>
                  {r.check === "verified" ? (
                    <StatusChip status="ok">Verified</StatusChip>
                  ) : r.check === "unknown" ? (
                    <StatusChip status="wait">Not checked yet</StatusChip>
                  ) : (
                    <StatusChip status="danger">Signature did not check out</StatusChip>
                  )}
                </div>
                {r.check === "failed" ? null : <p>{r.text || "No text."}</p>}
                {r.check === "verified" ? (
                  <small className={s.muted}>
                    Signed with {who}&apos;s post-quantum key, checked against QoreChain just now.
                  </small>
                ) : r.check === "unknown" ? (
                  <small className={s.muted}>
                    QoreChain&apos;s nodes could not confirm the signer&apos;s key just now. It will be checked again.
                  </small>
                ) : (
                  <small className={s.muted}>
                    It opened with your key, but it is not signed with {who}&apos;s key on QoreChain, so its text is not
                    shown. Whoever wrote it is not {who}.
                  </small>
                )}
              </article>
            ))}
          </div>
        ) : null}
        {load.unopened ? (
          <p className={s.warnLine} role="status">
            <Icon name="alert" size={16} />
            <span>
              {load.unopened === 1 ? "One reply" : `${String(load.unopened)} replies`} could not be opened here. The
              sealed copy may have changed or expired.
            </span>
          </p>
        ) : null}
      </div>
      <p className={s.warnLine}>
        <Icon name="link" size={16} />
        <span>
          Anyone with this link can read the replies. Mizuhiki cannot: the key is in your link and never reaches us.
          This status ends on{" "}
          {new Date(status.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.
        </span>
      </p>
      <p className={s.live}>
        <Chip tone="matcha" icon="clock">
          Checking again every {POLL_MS / 1000} seconds
        </Chip>
      </p>
    </>
  );
}
