"use client";
/**
 * 404 on a public page's address: no page at this name, or an item (form, product, file request) the page does not
 * have. Said from the URL, since a not-found page receives no params: an item points back to the page; a missing page
 * offers the name, which sign-up checks again.
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Musubi } from "@mizuhiki/ui";
import s from "@/landing/notfound.module.css";

export default function PageNotFound() {
  const path = usePathname();
  const m = /^\/(?:@|p\/)([^/]+)(\/.+)?$/.exec(path);
  const name = m?.[1] ? decodeURIComponent(m[1]).toLowerCase() : "";
  const item = !!m?.[2];
  return (
    <main className={s.wrap}>
      <Musubi face={item ? "worried" : "sleepy"} size={150} bob />
      <p className={s.jp} lang="ja">
        {item ? "あれ？" : "おやすみ中"}
      </p>
      <h1 className={s.title}>{item ? `@${name} has nothing at this link.` : `There is no page at @${name}.`}</h1>
      <p className={s.sub}>
        {item
          ? "It may have been taken down, renamed, or the link was mistyped. Nothing was sent anywhere."
          : "If someone sent you here, ask them for their new link. The name may also be free to claim."}
      </p>
      <div className={s.row}>
        {item ? (
          <Link className={s.cord} href={`/@${name}`}>
            Go to @{name}
          </Link>
        ) : (
          <Link className={s.cord} href={`/signup?name=${encodeURIComponent(name)}`}>
            See if @{name} is free
          </Link>
        )}
        <Link className={s.line} href="/">
          Go to Mizuhiki
        </Link>
      </div>
    </main>
  );
}
