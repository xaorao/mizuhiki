"use client";
import { useState, type ReactNode } from "react";
import { Button, Icon, IconButton, Kicker } from "@mizuhiki/ui";
import s from "./judge.module.css";

/** Where each part of a row runs, so nobody has to guess what is a live call and what is local. */
export type Where = "browser" | "chain" | "api";
const WHERE: Record<Where, { icon: "desktop" | "link" | "inbox"; text: string }> = {
  browser: { icon: "desktop", text: "Runs in this browser" },
  chain: { icon: "link", text: "Live QoreChain call" },
  api: { icon: "inbox", text: "Calls our API" },
};

export function Tags({ where }: { where: Where[] }) {
  return (
    <ul className={s.tags} aria-label="Where this runs">
      {where.map((w) => (
        <li key={w} className={s.tag}>
          <Icon name={WHERE[w].icon} size={13} />
          {WHERE[w].text}
        </li>
      ))}
    </ul>
  );
}

export function Section({
  id,
  jp,
  title,
  lead,
  where,
  children,
}: {
  id: string;
  jp: string;
  title: string;
  lead: ReactNode;
  where: Where[];
  children: ReactNode;
}) {
  return (
    <section id={id} className={s.section} aria-labelledby={`${id}-h`}>
      <Kicker>{jp}</Kicker>
      <h2 id={`${id}-h`}>{title}</h2>
      <p className={s.lead}>{lead}</p>
      <Tags where={where} />
      {children}
    </section>
  );
}

export function Unreachable({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className={s.offline} role="status">
      <span>{what} could not be reached just now, so this part is not shown. Nothing on this page is made up.</span>
      <Button size="sm" variant="line" icon="refresh" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/** A command a judge can run on their own machine to see the same thing, with a copy button. */
export function CurlRow({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <p className={s.curlLabel}>{label}</p>
      <div className={s.curl}>
        <code tabIndex={0} aria-label={label}>
          {command}
        </code>
        <IconButton
          icon={copied ? "check" : "copy"}
          size="sm"
          variant="quiet"
          label={`Copy: ${label}`}
          onClick={() => {
            navigator.clipboard.writeText(command).then(
              () => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              },
              () => undefined,
            );
          }}
        />
      </div>
    </>
  );
}
