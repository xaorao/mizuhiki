# @mizuhiki/send

Seal a message or files to a Mizuhiki `@name` from anywhere: a library, a command line and a button for your own website. Before anything is sealed it makes the same QoreChain checks the Mizuhiki app makes, and it refuses, with the reason, when any of them fails.

```sh
node packages/send/dist/mizuhiki.mjs send @aria ./contract.pdf --message "Signed copy attached"
# Sealed for Aria Kapoor (@aria). Only they can open it.
#   envelope      9c1f…  readers 1  keys checked  On both QoreChain nodes at block 11,074,298
```

## What it checks, and what it seals

For `@name` it does, in order, and stops at the first failure:

1. Fetches the signed page, the recipient card and the account our server says owns the name.
2. Reads QoreChain, on both public nodes at one block: the name's owner (`MizuhikiRegistry`), the owner's ML-DSA-87 key and its proof of possession. The page's signature must verify against that key (`verifyPage`).
3. Reads the owner's page floor from QoreChain and refuses a page older than it, so a reader the owner removed cannot come back.
4. Checks the card: its signature against the ML-DSA-87 key and its sealing key against the ML-KEM-1024 key, both read from QoreChain (`resolveOwnerChecked`).
5. Takes the extra readers (an accountant's pass) from that same checked page, and refuses a page whose owner has turned messages off or does not take files.
6. Checks the owner again if the first check is older than 30 seconds, and the page floor once more right before sealing.

Then it encrypts each file in 4 MiB pieces with AES-256-GCM on this machine and uploads only ciphertext; seals one envelope (the text, the contact line, each file's key) to the owner and the page's extra readers with ML-KEM-1024 and X25519 through QoreSeal, with no recipient hints; solves the anti-spam stamp for that exact envelope; and drops it. The server's answer must name the hash that was sealed. The server stores bytes it cannot open. Nothing sealed goes to QoreChain; only public keys and records are read from it.

It sends as an anonymous sender. Signing as yourself, replies to an anonymous sender and payment are the app's.

## Command line

```
mizuhiki send @name [file ...] [--message text]    seal and send
mizuhiki send qor1… [--message text]               seal to any QoreChain address (no card: its ML-KEM-1024 key alone)
mizuhiki check @name                               run the checks, send nothing
```

`-` reads standard input as the message text; `--contact` adds a name or way to reach you (sealed, only the owner sees it); `--json` prints the receipt as JSON; `--api` or `--site` choose the API (default: the one `https://mizuhiki-app.vercel.app/deployment.json` names); `--allow-one-node` goes on when only one of QoreChain's two public nodes answers, and the receipt says so.

| Exit | Meaning                                                                       |
| ---- | ----------------------------------------------------------------------------- |
| 0    | Sent (for `check`: can be sent to)                                            |
| 1    | Something nobody expected; nothing was sent                                   |
| 2    | The command or its input is wrong (a name that cannot exist, nothing to send) |
| 3    | No such page, or it takes no messages                                         |
| 4    | A check failed: the page, card or keys do not match QoreChain                 |
| 5    | Could not check or send right now (a node, the API or the network): try again |
| 6    | The server would not take it (anti-spam, a closed page)                       |

Build the single-file command with `pnpm --filter @mizuhiki/send build`, which writes `dist/mizuhiki.mjs` (the package's `bin`). Run from a clone without building: `pnpm --filter @mizuhiki/send cli send @aria /absolute/path/file.pdf`; pnpm runs that in the package folder, so give absolute paths.

## Library

```ts
import { discoverApi, httpApi, sendTo } from "@mizuhiki/send";
const api = httpApi(await discoverApi()); // or httpApi("https://your-api")
const receipt = await sendTo(api, "@aria", {
  text: "Signed copy attached",
  files: [{ name: "contract.pdf", source: bytes }],
});
```

`receipt` is plain data: `hash`, `to`, `readers`, `files`, `bytes`, `expiresAt`, `keysChecked: { nodes, block }`, `pageVersion`. Every failure is a `SendError` whose `kind` (`usage`, `not-found`, `refused`, `retry`, `rejected`, `unexpected`) says what to do and whose `message` says, first, what happened to the data. For more control, `resolveRecipient(api, name)` checks and returns a `Recipient`, and `sendSealed({ api, to, text, files })` seals to it; `checkInput` lists what is wrong with an input before anything is done. `SendApi` is three calls (`get`, `post`, `put`), so the web app's own client satisfies it. The code is isomorphic: Node 24 or a browser with Web Crypto.

## On a website

```html
<script src="https://mizuhiki-app.vercel.app/embed/send.js" data-name="aria"></script>
```

To pin the exact script, use the fixed version with its hash; it never changes, and the browser refuses it if a byte differs:

```html
<script
  src="https://mizuhiki-app.vercel.app/embed/send.v1.js"
  integrity="sha384-SY2p+sJLQLKGNBaNalXDohmbly0kglLI8cvpWQ6pvlA29cMjGFkqey6PX2HVH56S"
  crossorigin="anonymous"
  data-name="aria"
></script>
```

One line puts a button on the page. It opens a dialog holding a frame from the Mizuhiki site, so the checks, the keys and the sealing run on our origin and never in your page: your page cannot read what is typed or attached, and is told only when to close the dialog. It works under a strict Content-Security-Policy that allows only the script and the frame (`script-src https://mizuhiki-app.vercel.app; frame-src https://mizuhiki-app.vercel.app`), and passes an axe scan.

Options: `data-label` (up to 24 characters), `data-color` (`#rrggbb`), `data-mode` (`popup` or `slider`). Your own button or link: `<a href="https://mizuhiki-app.vercel.app/@aria/message" data-mizuhiki-send="aria">Message me</a>`; without the script the link opens the same page on Mizuhiki. JavaScript: `window.MizuhikiSend.open(name, { mode })`, `.close()`, `.scan()`.

## Tests

`pnpm test:unit` runs 75 offline tests of this package (real signatures, real card checks, real sealing and file encryption, an in-memory API that enforces the drop route's rules). `services/api/test/integration/send.test.ts` sends to a testnet persona's page through the real API and opens the stored envelope with the persona's key. `tests/e2e/specs/send-embed.spec.ts` drives the button on a plain page under a strict policy, on desktop and a phone.
