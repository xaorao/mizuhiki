"use client";
/**
 * The visitor's private status link, shown on the receipt (ARCHITECTURE 8n). The key that opens replies is in the
 * link's fragment and was made in this browser; Mizuhiki never sees it and cannot recover it, so the card says to keep
 * the link, and offers copy, save and open.
 */
import { useEffect, useRef } from "react";
import { Button, Icon, ButtonLink, useToast } from "@mizuhiki/ui";
import { downloadBytes } from "@/lib/download";
import type { StatusWhat } from "./model";
import s from "./replies.module.css";

export function StatusLinkCard({
  url,
  first,
  handle,
  what = "message",
  warn,
  onKept,
}: {
  url: string;
  /** The recipient's first name, for the copy. */
  first: string;
  /** "@name" of the page it was sent to. */
  handle: string;
  /** What was sent: a message, files for a request, or answers to a form. */
  what?: StatusWhat;
  /** Closing was tried before the link was kept: say what would be lost. */
  warn: boolean;
  /** The link was copied, saved or opened. */
  onKept: () => void;
}) {
  const toast = useToast();
  // The warning appears after Done, which sits below the card: bring it into view so it is not missed.
  const alertRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (warn) alertRef.current?.scrollIntoView({ block: "center" });
  }, [warn]);
  const copy = () =>
    void navigator.clipboard.writeText(url).then(
      () => {
        onKept();
        toast.show("Status link copied");
      },
      () => toast.show("Copy is not allowed here. Select the link and copy it by hand.", { tone: "error" }),
    );
  const save = () => {
    const text = [
      "Mizuhiki private status link",
      `To: ${handle}`,
      `Made: ${new Date().toISOString()}`,
      "",
      `Open this link to see that ${first} received your ${what} and to read a reply.`,
      "Anyone who has it can read the reply, so keep it private. Mizuhiki cannot recover it if it is lost:",
      "the key that opens replies is inside the link, and it never reaches our server.",
      "",
      url,
      "",
    ].join("\n");
    downloadBytes(new TextEncoder().encode(text), "mizuhiki-status-link.txt", "text/plain");
    onKept();
  };
  return (
    <section className={[s.linkCard, warn ? s.linkWarn : ""].join(" ")} aria-label="Your private status link">
      <div className={s.linkHead}>
        <Icon name="link" size={20} /> Your private status link
      </div>
      <p>
        Open it later to see that {first} received your {what}, and to read {first}&apos;s reply if there is one. Only
        you have the key to the reply.
      </p>
      <div className={s.linkUrl} data-testid="status-link">
        {url}
      </div>
      <div className={s.linkActions}>
        <Button variant="cord" icon="copy" onClick={copy}>
          Copy link
        </Button>
        <Button variant="line" icon="download" onClick={save}>
          Save
        </Button>
        <ButtonLink variant="line" icon="eye" href={url} target="_blank" rel="noreferrer" onClick={onKept}>
          Open
        </ButtonLink>
      </div>
      {warn ? (
        <p className={s.linkNote} role="alert" ref={alertRef}>
          <Icon name="alert" size={14} />
          <span>
            <b>You have not copied or saved this link yet.</b> If you close now, you cannot see the status or read a
            reply. Copy or save it, or press Done again to leave without it.
          </span>
        </p>
      ) : null}
      <p className={s.linkNote}>
        <Icon name="info" size={14} />
        <span>
          Keep this link. We cannot get it back: its key is in the link and never reaches our server. Anyone who has it
          can read the reply.
        </span>
      </p>
    </section>
  );
}
