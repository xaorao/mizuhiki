/** Block catalogue for the Add sheet, and pure edits on the draft's block list. */
import { newId, ROOM_ID_RE, type Block, type BlockType } from "@mizuhiki/core";
import { firstGrapheme, type IconName } from "@mizuhiki/ui";
import { hostToUnicode } from "@/lib/punycode";
import type { Draft } from "./state";

export type Category = "suggested" | "money" | "messages" | "links" | "text";
export const CATEGORIES: { id: Category; label: string; icon: IconName }[] = [
  { id: "suggested", label: "Suggested", icon: "sparkle" },
  { id: "money", label: "Money", icon: "coin" },
  { id: "messages", label: "Messages", icon: "mail" },
  { id: "links", label: "Links", icon: "link" },
  { id: "text", label: "Text", icon: "text" },
];

export interface CatalogItem {
  type: BlockType;
  title: string;
  detail: string;
  icon: IconName;
  categories: Category[];
  make: (ctx: { firstName: string }) => Block;
}

/** Block types whose feature exists today. Others join this list as their area is built. */
export const CATALOG: CatalogItem[] = [
  {
    type: "message",
    title: "Message or file drop",
    detail: "A private drop box: messages and files sealed to you",
    icon: "mail",
    categories: ["suggested", "messages"],
    make: ({ firstName }) => ({
      id: newId(),
      type: "message",
      on: true,
      archived: false,
      title: "Send me something private",
      subtitle: "Sealed on your device before it leaves",
      greeting: `Hi, I'm ${firstName}. Anything you send here is sealed to me.`,
      allowFiles: true,
      maxFileMB: 500,
    }),
  },
  {
    type: "pay",
    title: "Pay me",
    detail: "Any amount, with a note only you can read",
    icon: "coin",
    categories: ["suggested", "money"],
    make: ({ firstName }) => ({
      id: newId(),
      type: "pay",
      on: true,
      archived: false,
      title: `Pay ${firstName}`,
      subtitle: "Any amount, with a sealed note",
      tokens: ["fUSD", "QOR"],
      presets: [],
      tip: false,
      thanks: "",
    }),
  },
  {
    type: "link",
    title: "Link",
    detail: "Any website, shown as a button",
    icon: "link",
    categories: ["suggested", "links"],
    make: () => ({
      id: newId(),
      type: "link",
      on: false,
      archived: false,
      title: "New link",
      subtitle: "",
      url: "https://",
    }),
  },
  {
    type: "text",
    title: "Text",
    detail: "A short note on your page",
    icon: "text",
    categories: ["text"],
    make: () => ({ id: newId(), type: "text", on: false, archived: false, title: "A note", subtitle: "", body: "" }),
  },
  {
    type: "capsule",
    title: "Leave me a sealed note",
    detail: "A public note box for capsules",
    icon: "hour",
    categories: ["messages"],
    make: () => ({
      id: newId(),
      type: "capsule",
      on: false,
      archived: false,
      title: "Leave me a sealed note",
      subtitle: "Opens only when I choose",
    }),
  },
  {
    type: "collection",
    title: "Collection",
    detail: "Group blocks under a heading",
    icon: "folder",
    categories: ["links", "text"],
    make: () => ({ id: newId(), type: "collection", on: true, archived: false, title: "New collection", subtitle: "" }),
  },
];

/** A block is publishable when its required fields are complete. */
export function blockProblem(b: Block): string | undefined {
  if (!b.title.trim()) return "Add a title";
  if (b.type === "link") return linkProblem(b.url);
  if (b.type === "text" && !b.body.trim()) return "Write the text";
  if (b.type === "pay" && b.tokens.length === 0) return "Pick at least one token";
  // A room from the first contract release: that room no longer exists, so its button cannot go on the page.
  if (b.type === "room" && !ROOM_ID_RE.test(b.roomId)) return "This room no longer exists. Remove this block";
  return undefined;
}

const EMAIL_RE = /^[^\s@,;:<>()[\]"]+@[^\s@,;:<>()[\]"]+\.[^\s@,;:<>()[\]".]+$/;

/** The addresses an email link writes to: "mailto:a@x.org,b@y.org?subject=Hi" holds two. */
function mailtoAddresses(u: URL): string[] {
  let to = u.pathname;
  try {
    to = decodeURIComponent(to);
  } catch {
    return [];
  }
  return to.split(",").map((a) => a.trim());
}

/** What a Link block's address still needs: a web address (http or https) or an email link (mailto:). */
export function linkProblem(url: string): string | undefined {
  const text = url.trim();
  if (EMAIL_RE.test(text)) return "For an email address, start it with mailto:";
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return "Add the full link, starting with https://";
  }
  if (u.protocol === "mailto:") {
    const to = mailtoAddresses(u);
    return to.length > 0 && to.every((a) => EMAIL_RE.test(a))
      ? undefined
      : "Add the email address after mailto:, like mailto:you@example.com";
  }
  if ((u.protocol === "https:" || u.protocol === "http:") && u.hostname !== "") return undefined;
  return "Add the full link, starting with https://";
}

export const mapBlocks = (d: Draft, fn: (bs: Block[]) => Block[]): Draft => ({
  ...d,
  manifest: { ...d.manifest, blocks: fn(d.manifest.blocks) },
});
export const updateBlock = (d: Draft, id: string, patch: Partial<Block>): Draft =>
  mapBlocks(d, (bs) => bs.map((b) => (b.id === id ? ({ ...b, ...patch } as Block) : b)));

/** Bring an archived block back, at the end of the list, switched on or off as it was when it was archived. */
export const restoreBlock = (d: Draft, id: string): Draft =>
  mapBlocks(d, (bs) => {
    const b = bs.find((y) => y.id === id);
    return b ? [...bs.filter((y) => y.id !== id), { ...b, archived: false }] : bs;
  });

export function moveBlock(d: Draft, id: string, to: number): Draft {
  return mapBlocks(d, (bs) => {
    const live = bs.filter((b) => !b.archived);
    const from = live.findIndex((b) => b.id === id);
    if (from < 0 || to < 0 || to >= live.length || from === to) return bs;
    const moved = [...live];
    const [b] = moved.splice(from, 1);
    if (!b) return bs;
    moved.splice(to, 0, b);
    return [...moved, ...bs.filter((x) => x.archived)];
  });
}

/** Normalise a pasted link: "example.com" becomes "https://example.com". */
export function linkFromPaste(text: string): URL | undefined {
  const t = text.trim();
  if (!t || /\s/.test(t)) return undefined;
  // An email address, typed bare or as mailto:, is an email link (never https://name@host, a login to that host).
  const mail = EMAIL_RE.test(t) ? `mailto:${t}` : /^mailto:/i.test(t) ? t : undefined;
  if (mail) return linkProblem(mail) ? undefined : new URL(mail);
  for (const candidate of [t, `https://${t}`]) {
    try {
      const u = new URL(candidate);
      if ((u.protocol === "https:" || u.protocol === "http:") && u.hostname.includes(".")) return u;
    } catch {
      // try the next form
    }
  }
  return undefined;
}

/** The host as people write it: "www.bücher.example", never its xn-- form. */
export const displayHost = (u: URL): string => hostToUnicode(u.hostname);

/** The whole link as people write it, for showing only: Unicode host, and the path's own characters where it decodes. */
export function displayUrl(u: URL): string {
  if (u.protocol === "mailto:") return mailtoAddresses(u).join(", ");
  const rest = u.pathname + u.search + u.hash;
  let shown = rest;
  try {
    shown = decodeURI(rest);
  } catch {
    // a malformed escape: show the path as the browser holds it
  }
  return `${u.protocol}//${displayHost(u)}${u.port ? `:${u.port}` : ""}${shown === "/" ? "" : shown}`;
}

/** A readable button title from a URL: "www.youtube.com" becomes "Youtube", "bücher.example" becomes "Bücher". */
/** Sites whose names are not just a capital first letter (QA round 2: "Github"). */
const BRAND_NAMES: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  youtube: "YouTube",
  linkedin: "LinkedIn",
  tiktok: "TikTok",
  soundcloud: "SoundCloud",
  paypal: "PayPal",
  deviantart: "DeviantArt",
  artstation: "ArtStation",
  wordpress: "WordPress",
  substack: "Substack",
  x: "X",
  "ko-fi": "Ko-fi",
  bandcamp: "Bandcamp",
  onlyfans: "OnlyFans",
  dribbble: "Dribbble",
  behance: "Behance",
  qorechain: "QoreChain",
};

export function titleFromUrl(u: URL): string {
  if (u.protocol === "mailto:") return "Email me";
  const host = displayHost(u).replace(/^www\./, "");
  const label = host.split(".")[0] || host;
  // A label that would not decode stays in its ASCII form; capitalising it would print "Xn--…".
  if (/^xn--/i.test(label)) return host;
  const brand = BRAND_NAMES[label.toLowerCase()];
  if (brand) return brand;
  const first = firstGrapheme(label);
  return first.toLocaleUpperCase() + label.slice(first.length);
}
