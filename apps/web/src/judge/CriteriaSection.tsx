"use client";
/**
 * Section 6: the five judging criteria, each with where to check it in about a minute and its honest limit. The text is
 * the table in README.md ("For judges"), word for word (criteria.ts, held to the README by a unit test).
 */
import { Section } from "./parts";
import { CRITERIA, type Piece } from "./criteria";
import s from "./judge.module.css";

function Pieces({ pieces }: { pieces: readonly Piece[] }) {
  return (
    <>
      {pieces.map((p, i) => {
        if (typeof p === "string") return p;
        const external = /^https?:/.test(p.href);
        const label = p.code ? <code>{p.text}</code> : p.text;
        return (
          <a key={i} href={p.href} className={s.inline} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
            {label}
          </a>
        );
      })}
    </>
  );
}

export function CriteriaSection() {
  return (
    <Section
      id="criteria"
      jp="ものさし"
      title="The five criteria, and where to check each"
      lead={
        <>
          The same table as the{" "}
          <a
            className={s.inline}
            href="https://github.com/xaorao/mizuhiki#for-judges-each-criterion-checked-in-about-a-minute"
            target="_blank"
            rel="noreferrer"
          >
            README
          </a>
          : what is scored, where to check it in about a minute, and the honest limit of what that check shows.
        </>
      }
      where={[]}
    >
      <ul className={s.criteria} aria-label="Judging criteria" data-testid="criteria">
        <li className={s.head}>
          <span>Criterion</span>
          <span>Check it here, in about a minute</span>
          <span>Honest limit</span>
        </li>
        {CRITERIA.map((c) => (
          <li key={c.name} data-testid="criterion">
            <span className={s.crit}>
              <b>{c.name}</b>
              <span className={s.weight}>{c.weight} points</span>
            </span>
            <span className={s.cell}>
              <span className={s.sub}>Check it here, in about a minute</span>
              <span>
                <Pieces pieces={c.check} />
              </span>
              {c.here.length ? (
                <span className={s.here}>
                  On this page:{" "}
                  {c.here.map((h, i) => (
                    <span key={h.href}>
                      {i > 0 ? ", " : ""}
                      <a className={s.inline} href={h.href}>
                        {h.text}
                      </a>
                    </span>
                  ))}
                </span>
              ) : null}
            </span>
            <span className={s.cell}>
              <span className={s.sub}>Honest limit</span>
              <span>
                <Pieces pieces={c.limit} />
              </span>
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}
