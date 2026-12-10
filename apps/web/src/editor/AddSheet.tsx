"use client";
/**
 * The Add sheet (Linktree's today): one search-or-paste field, big tiles for
 * the most used blocks, a categories rail and the list. Pasting a link turns
 * it straight into a Link block.
 */
import { useMemo, useState } from "react";
import Link from "next/link";
import { Icon, Sheet } from "@mizuhiki/ui";
import { newId, type Block } from "@mizuhiki/core";
import { CATALOG, CATEGORIES, displayHost, displayUrl, linkFromPaste, titleFromUrl, type Category } from "./blocks";
import s from "./editor.module.css";

const TILES = ["message", "pay", "link", "text"] as const;

export function AddSheet({
  open,
  onClose,
  onAdd,
  firstName,
}: {
  open: boolean;
  onClose: () => void;
  onAdd: (b: Block) => void;
  firstName: string;
}) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<Category>("suggested");
  const pasted = linkFromPaste(q);
  const list = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (term && !pasted) return CATALOG.filter((c) => `${c.title} ${c.detail}`.toLowerCase().includes(term));
    return CATALOG.filter((c) => c.categories.includes(cat));
  }, [q, cat, pasted]);
  const add = (b: Block) => {
    onAdd(b);
    setQ("");
    onClose();
  };
  return (
    <Sheet open={open} onClose={onClose} title="Add" wide>
      <form
        className={s.addSearch}
        onSubmit={(e) => {
          e.preventDefault();
          if (pasted)
            add({
              id: newId(),
              type: "link",
              on: true,
              archived: false,
              title: titleFromUrl(pasted),
              subtitle: "",
              url: pasted.toString(),
            });
          else if (list[0]) add(list[0].make({ firstName }));
        }}
      >
        <Icon name="search" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Paste a link or search"
          aria-label="Paste a link or search"
          autoFocus
        />
      </form>
      {pasted ? (
        <button
          type="button"
          className={s.pasteHit}
          onClick={() =>
            add({
              id: newId(),
              type: "link",
              on: true,
              archived: false,
              title: titleFromUrl(pasted),
              subtitle: "",
              url: pasted.toString(),
            })
          }
        >
          <Icon name="link" />
          <span>
            <b>
              {pasted.protocol === "mailto:"
                ? `Add an email link to ${displayUrl(pasted)}`
                : `Add a link to ${displayHost(pasted).replace(/^www\./, "")}`}
            </b>
            <small>{displayUrl(pasted)}</small>
          </span>
          <Icon name="plus" />
        </button>
      ) : null}
      {!q ? (
        <div className={s.tiles}>
          {TILES.map((t) => {
            const c = CATALOG.find((x) => x.type === t);
            if (!c) return null;
            return (
              <button key={t} type="button" className={s.addTile} onClick={() => add(c.make({ firstName }))}>
                <span className={s.addTileIcon}>
                  <Icon name={c.icon} size={22} />
                </span>
                <b>{c.title}</b>
              </button>
            );
          })}
        </div>
      ) : null}
      <div className={s.addBody}>
        {!q ? (
          <nav className={s.cats} aria-label="Categories">
            {CATEGORIES.map((c) => (
              <button key={c.id} type="button" aria-pressed={cat === c.id} onClick={() => setCat(c.id)}>
                <Icon name={c.icon} size={18} />
                {c.label}
              </button>
            ))}
          </nav>
        ) : null}
        <ul className={s.catalog}>
          {list.map((c) => (
            <li key={c.type}>
              <button type="button" onClick={() => add(c.make({ firstName }))}>
                <span className={s.addTileIcon}>
                  <Icon name={c.icon} size={20} />
                </span>
                <span>
                  <b>{c.title}</b>
                  <small>{c.detail}</small>
                </span>
                <Icon name="chev" />
              </button>
            </li>
          ))}
          {list.length === 0 && !pasted ? (
            <li className={s.noHit}>
              {elsewhere(q) ? (
                <>
                  {elsewhere(q)?.what} are made in{" "}
                  <Link href={elsewhere(q)?.href ?? "/app"} className={s.noHitLink}>
                    {elsewhere(q)?.page}
                  </Link>
                  ; each one can then be added to your page from there.
                </>
              ) : (
                <>Nothing matches “{q}”. Try another word, or paste a link.</>
              )}
            </li>
          ) : null}
        </ul>
      </div>
    </Sheet>
  );
}

/** Things with a page of their own in the app: a search for them points there rather than to nothing (QA round 2). */
function elsewhere(q: string): { what: string; page: string; href: string } | null {
  const w = q.trim().toLowerCase();
  if (w.length < 3) return null;
  const places = [
    { words: ["form", "survey", "question"], what: "Forms", page: "Forms", href: "/app/forms" },
    { words: ["invoice", "bill"], what: "Invoices", page: "Invoices", href: "/app/invoices" },
    { words: ["room", "group", "chat"], what: "Rooms", page: "Rooms", href: "/app/rooms" },
    { words: ["shop", "product", "store", "sell"], what: "Products", page: "Shop", href: "/app/shop" },
    { words: ["request", "upload"], what: "File requests", page: "File requests", href: "/app/requests" },
    { words: ["capsule"], what: "Capsules", page: "Capsules", href: "/app/capsules" },
  ];
  return places.find((p) => p.words.some((x) => x.startsWith(w) || w.startsWith(x))) ?? null;
}
