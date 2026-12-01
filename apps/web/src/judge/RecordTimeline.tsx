"use client";
/**
 * The recorded room run as it happened, in order, with the transaction behind each step that was one: what the record
 * says, nothing added. Beside it, the four numbers a judge wants first.
 */
import { Icon } from "@mizuhiki/ui";
import { explorerTx } from "@mizuhiki/chain";
import { fromBase64Url } from "@mizuhiki/core";
import type { RecordFile } from "./roomsRecord";
import s from "./judge.module.css";

const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;

export function Timeline({ rec }: { rec: RecordFile }) {
  const [e1, e2] = rec.epochs;
  const [m1, m2] = rec.messages;
  const size = (b64: string) => `${fromBase64Url(b64).length.toLocaleString("en-US")} bytes`;
  const steps: { id: string; text: string; tx?: string }[] = [
    {
      id: "create",
      text: `Ana creates the room for Ana, Ben and Cleo. Epoch 1's key is sealed to all three (${size(e1.envelope)}).`,
      tx: e1.txHash,
    },
    { id: "m1", text: `Ana writes in epoch 1: a sealed message of ${size(m1.blob)}, signed by her ML-DSA-87 key.` },
    {
      id: "remove",
      text: `Ana removes Cleo. Epoch 2's key is new and random, sealed to Ana and Ben only (${size(e2.envelope)}), and the registry records epoch 2 with the member list without Cleo.`,
      tx: e2.txHash,
    },
    { id: "m2", text: `Ana writes in epoch 2: a sealed message of ${size(m2.blob)}.` },
  ];
  return (
    <ol className={s.timeline} aria-label="What happened, in order" data-testid="timeline">
      {steps.map((st) => (
        <li key={st.id}>
          <span>{st.text}</span>
          {st.tx ? (
            <a className={s.link} href={explorerTx(st.tx)} target="_blank" rel="noreferrer">
              <code>{short(st.tx)}</code> <Icon name="share" size={12} />
            </a>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

export interface Score {
  label: string;
  value: string;
  good: boolean | null;
}

/** Big numbers, as the page has them before and after the attempts are run. */
export function Tiles({ items }: { items: Score[] }) {
  return (
    <ul className={s.tiles} aria-label="The run in four numbers" data-testid="tiles">
      {items.map((t) => (
        <li key={t.label}>
          <span className={s.small}>{t.label}</span>
          <b className={t.good === null ? "" : t.good ? s.tileOk : s.tileBad}>{t.value}</b>
        </li>
      ))}
    </ul>
  );
}
