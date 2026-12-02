# Live demo: three minutes on the live site

Site: <https://mizuhiki-app.vercel.app>. Everything below runs on the real testnet; nothing is staged. The script is an
end-to-end test ([`tests/e2e/specs/demo-script.spec.ts`](../tests/e2e/specs/demo-script.spec.ts)) that reads this file:
the clock ranges, the `You see` text, the `Cutoff` and the `Fallback` lines of each beat are checked against the live
site, on desktop and on a phone, so the script cannot drift from the product.

```sh
pnpm --filter @mizuhiki/e2e exec playwright test specs/demo-script.spec.ts
```

## Before you go live

- [ ] `pnpm watch:live --mode quick` prints PASS on every line ([the watcher](WATCH.md)). If `api` or `cors` fails, the
      tunnel moved: stop and fix it first, because Beats 2 and 3 need the API.
- [ ] Two browser windows. **Window A**: a private window on the site, which is the visitor. **Window B**: Aria's inbox.
      Sign in to B at `/login` with Aria's 24 words (testnet only; they are in `var/personas.json` under `demo-aria`),
      choose any device passphrase, open **Inbox** and leave it. Never reload B: keys live in memory only, so a reload
      locks it and asks for the passphrase.
- [ ] Aria's inbox holds test messages from earlier runs. Archive them (select, **Archive**) so the new one is the top row.
- [ ] Screen sharing on, notifications off, both windows at a readable size. On a phone, the same script works at 390 px.

## The script

Say the quoted words in your own voice; the clicks are exact. A beat's **Cutoff** is how long you wait for the page
before you switch to its **Fallback** without apologising: say what the fallback is, then go on.

### Beat 1 · 0:00-0:15 · The page

**Do:** Window A, open `/`.
**Say:** "Mizuhiki is a private link-in-bio page. Everything anyone sends through it is sealed in their browser with
ML-KEM-1024, to a key their browser reads from QoreChain. Our server only ever holds ciphertext."
**You see:** `One link for everything private.`
**Cutoff:** 10 s
**Fallback:** `/tour` shows `Every feature, screen by screen`. Or play the 1:42 video: <https://youtu.be/qeyVT2j-dvs>.

### Beat 2 · 0:15-1:10 · Send Aria something sealed

**Do:** Open `/@aria` and scroll to the foot of the page. Press **Message**, then **Next**. Type
`Hello from the demo.` in **Message**. Press **Next**, then **Seal and send**.
**Say:** "Before it shows me anything, this page checks itself against QoreChain: the name's owner, her signing key, her
page's signature. Now I seal a message. That happens here, in my browser, to her key from the chain. Nothing readable
leaves this window."
**You see:** `This page really is @aria's, checked on QoreChain just now` at the foot of the page, then, when you
have pressed **Seal and send**, `Sealed for Aria` and `Stored for Aria, sealed.`
**Cutoff:** 40 s
**Fallback:** `/tour` shows `Send something private` (section 02): the same steps captured from the running app on testnet.
Say that it is a capture.

### Beat 3 · 1:10-1:45 · Only Aria can open it

**Do:** Switch to Window B (Aria's inbox). The message arrives at the top of the list while you watch (the **Live**
marker is on). Press it.
**Say:** "This is Aria's own device. The message opens here and nowhere else: the server never had the key. The knot is
drawn from the sealed bytes, so the sender's receipt and Aria's inbox show the same one."
**You see:** `Hello from the demo.`, `Nothing about the sender was attached`, `Its knot`
**Cutoff:** 30 s
**Fallback:** `/tour` shows `Send something private` (section 02), whose last screens are Aria opening a message. If another
sender's message is on top, scroll until you find yours; do not open theirs.

### Beat 4 · 1:45-2:15 · The proof, read by your browser

**Do:** Window A, open `/onchain`. Wait for the first **Verified in your browser**. Scroll to **Our contracts**, then to
**A stolen classical key cannot act**.
**Say:** "Nothing on this page comes from our servers. My browser reads our three contracts from both QoreChain nodes
and compares their code with this repository's build. Every change on them needs the account's ML-DSA-87 signature,
which the contract checks itself. Below: the Q-Day Drill, a thief holding only the classical key, refused every time."
**You see:** `Proof on QoreChain`, `Verified in your browser`, `Our contracts`, `A stolen classical key cannot act`
**Cutoff:** 20 s
**Fallback:** In a terminal, `pnpm verify` re-checks every public claim from outside with no wallet. Or `/tour` shows
`Read it from QoreChain yourself` (section 14).

### Beat 5 · 2:15-2:50 · Be the thief

**Do:** Open `/judge`. Under **Be the thief**, in the first attack, press **Try it**.
**Say:** "This is a real account's published classical key. I send a real transaction with it. QoreChain refuses it
with its own error: a transaction from this account needs the hybrid post-quantum signature, and the thief does not
have it. The account's balance is untouched."
**You see:** `Be the thief`, `Refused by QoreChain: pqc code 20`, `Nothing left the account`
**Cutoff:** 20 s
**Fallback:** `/onchain` shows `A stolen classical key cannot act`: the 86 recorded attacks, each with its transaction.

### Beat 6 · 2:50-3:00 · Check it yourself

**Do:** Stay on `/judge`, or show the README's **For judges** table.
**Say:** "Each beat is a test you can run: `/judge` needs no wallet, `pnpm verify` no account. Testnet today; the
roadmap is in the README."

## If the site or the API is down

The pages that need no API of ours are the fallbacks: `/tour` and `/onchain` load and work with the API unreachable
(the rehearsal blocks it and checks). So with the API down: Beat 1 and Beat 4 as written, Beat 2 and 3 as the `/tour`
captures (say so), Beat 5 on `/judge` (it talks to QoreChain, not to us). Restoring the API is the maintainer's: the
watcher's first message names which check failed.

## After the demo

Archive the messages you sent (Window B, **Archive**), and leave Aria's inbox as you found it.

## Start of every session: has the jury asked for anything?

The rules say a finalist may get a change request from the jury, and that after submission a project is read only except
for what the jury asks. So at the start of each session, before any other work:

1. Open the project page, signed in: <https://build.qorechain.io/p/mizuhiki>. Look for anything that is not the
   description, the links, the commit feed or the **Verified** list: a notice or status near the title, a new entry in
   the **Timeline** that is not a push or a badge, or a message to the team.
2. Open **My space** on the same site and read what is waiting for the team.
3. Open the [Rules page](https://build.qorechain.io/rules) and read the paragraph on change requests: it sets how long a
   reply may take. It is not copied here, because the organisers may change it.
4. Check the e-mail and the X and GitHub notifications of the accounts the project was registered with.

NOT VERIFIED: where a change request is shown. The Rules page does not say, and no change request has been received, so
the places above are where to look, not where one is known to appear. The first one that shows one should be written
here.

## Paying from QoreX on a phone (NOT TESTED)

QoreX mobile could not be run here, so the pay flow in its in-app browser has **not been tested**. Everything about it
below is from QoreX's own documentation
([dApp Browser](https://docs.qorechain.io/qorex/dapp-browser), [dApp integration](https://docs.qorechain.io/qorex/dapp-integration),
[Testnet-only features](https://docs.qorechain.io/qorex/testnet-features)); the desktop extension, which injects the same
`window.qorex.native` provider, is tested ([README](../README.md#proof-in-numbers)). To test it on a phone:

1. Install QoreX (App Store, iOS 15.1 or later; Google Play, Android 7.0 or later). Create or restore a **disposable**
   wallet: never one that holds real funds.
2. **Settings, Use testnet (developers)**. The app switches to `qorechain-diana` at once. A page cannot switch the network;
   on the wrong one our pay sheet says what to do and sends nothing.
3. Get test QOR from the QoreChain testnet faucet, sent to the address QoreX shows.
4. Open the page in the app's dApp browser: **Home, dApp browser, Enter a dApp URL**, `https://mizuhiki-app.vercel.app/@aria`
   (https only). Or from any page: `https://link.qore.network/browse?url=https%3A%2F%2Fmizuhiki-app.vercel.app%2F%40aria`.
5. Approve **Connect** when QoreX asks. Press **Pay Aria**, choose **QOR (test)**, an amount and a note, **Continue**,
   then **Pay with QoreX** ("QoreX shows the payment and signs it with your post-quantum key") and **Pay** in the Review
   dialog.
6. QoreX shows the decoded message (a send to Aria's address, with the note as memo), the fee and the signing account,
   behind a biometric prompt. Approve.
7. Expect: the sheet shows **Waiting for you in QoreX**, then **Submitted to QoreChain** and **Confirmed on QoreChain**
   (the page reads the transaction back from the chain before it says so); Aria's inbox lists the payment; the
   transaction is on <https://explore.qore.network/?network=testnet>, and the QoreChain MCP server's `get_pq_status` on its hash says
   whether it carries the ML-DSA-87 layer.
8. Also try: Reject on the approval sheet (the page must say "You cancelled in the wallet. No money moved."); pay
   with QoreX left on mainnet (the page must name both ways to switch, the app's **Use testnet (developers)** among
   them, and send nothing); and a second **Pay** while the first approval is still open (QoreX takes one request per
   site at a time, and the page says to answer it first).

What to watch for that the docs say differs on mobile: the in-app browser declares `signAndBroadcast` only from app 1.2.5,
and our `qorex()` helper in [`apps/web/src/lib/pay.ts`](../apps/web/src/lib/pay.ts) refuses a provider without that
capability, so an older app would show "QoreX was not found in this browser"; it emits only the EVM `connect` event;
it signs no Solana and no Amino (neither is used here). Write what you see back into this section.
