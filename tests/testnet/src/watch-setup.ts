/**
 * Sets up the live watcher's persona (watch.ts): a disposable testnet account with both keys registered on QoreChain,
 * a name on MizuhikiRegistry, a signed recipient card and a published page with a message block, on the deployment
 * the site names. It is the page the watcher seals a message to. Safe to run again: the account, keys and name are
 * kept, and the page is published again as a new version.
 *
 *   pnpm watch:setup                       the live site (https://mizuhiki-app.vercel.app), @mzk-livewatch
 *   MZK_SITE=… MZK_WATCH_NAME=… pnpm watch:setup
 *
 * The persona's phrase is kept in var/personas.json (gitignored, testnet only) under the label "live-watch" and never
 * printed. It costs a few test QOR from the testnet dev wallet, once.
 */
import { signSiwq } from "@qorechain/qoresign";
import { DEFAULT_THEME, checkSignInMessage, newId, signRecord, type Manifest } from "@mizuhiki/core";
import { discoverApi } from "@mizuhiki/send";
import { ensurePersona } from "./personas";

const site = (process.env.MZK_SITE ?? "https://mizuhiki-app.vercel.app").replace(/\/+$/, "");
const name = (process.env.MZK_WATCH_NAME ?? "mzk-livewatch").toLowerCase();
const label = process.env.MZK_WATCH_PERSONA ?? "live-watch";

async function call<T>(api: string, path: string, init: { method?: string; body?: unknown; token?: string } = {}) {
  const res = await fetch(`${api}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  const j = (await res.json()) as T & { error?: { message: string } };
  if (!res.ok) throw new Error(`${path}: ${j.error?.message ?? String(res.status)}`);
  return j;
}

const api = await discoverApi(site);
console.log(`site ${site}, API ${new URL(api).host}`);
const p = await ensurePersona(label, { name });
console.log(`persona "${label}" holds @${name} (${p.address})`);

const ch = await call<{ message: string; nonce: string }>(api, "/auth/challenge", {
  method: "POST",
  body: { address: p.address },
});
checkSignInMessage(ch.message, { host: new URL(site).host, address: p.address, nonce: ch.nonce });
const { token } = await call<{ token: string }>(api, "/auth/verify", {
  method: "POST",
  body: { nonce: ch.nonce, signature: signSiwq({ message: ch.message, classicalKey: p.classical, pqKey: p.pq }) },
});
await call(api, "/cards", { method: "PUT", body: { card: p.card }, token });
const own = await call<{ page: { version: number } | null }>(api, "/owner/page", { token });
const manifest: Manifest = {
  v: 1,
  name,
  address: p.address,
  displayName: "Live Watch",
  bio: "Automated checks of this deployment. Messages here are test items from a script; nobody reads them.",
  socials: [],
  goal: "business",
  theme: DEFAULT_THEME,
  blocks: [
    {
      id: newId(),
      type: "message",
      on: true,
      archived: false,
      title: "Automated check",
      subtitle: "Sealed on the sender's device, like any message",
      greeting: "This page is written to by a watcher script.",
      allowFiles: false,
      maxFileMB: 1,
    },
  ],
  periodKeys: [],
  version: (own.page?.version ?? 0) + 1,
  updatedAt: new Date().toISOString(),
};
await call(api, "/pages", {
  method: "PUT",
  body: {
    record: signRecord({ kind: "manifest", body: manifest, signer: p.address, classical: p.classical, pq: p.pq }),
  },
  token,
});
await call(api, "/drafts", { method: "DELETE", token });
await call(api, `/pages/${name}`);
console.log(`published @${name} version ${String(manifest.version)}; the API serves it`);
