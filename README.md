# Mizuhiki 水引

[![Built on QoreChain](https://build.qorechain.io/badge/mizuhiki.svg)](https://build.qorechain.io/p/mizuhiki) [![ci](https://github.com/xaorao/mizuhiki/actions/workflows/ci.yml/badge.svg)](https://github.com/xaorao/mizuhiki/actions/workflows/ci.yml) [![pnpm verify](https://github.com/xaorao/mizuhiki/actions/workflows/verify.yml/badge.svg)](https://github.com/xaorao/mizuhiki/actions/workflows/verify.yml)

![Mizuhiki: sealed before it's sent. Aria's page on a phone, with Musubi.](docs/mizuhiki.jpg)

**A private link-in-bio page. Everything people send you is sealed in their browser with post-quantum encryption, so only you can open it.**

Freelancers, lawyers, clinics and families give out one link. Through it people pay, send messages and files, fill in forms, buy from a shop and join a group room; the owner can also leave a time capsule that opens for chosen people on a date or if they stop checking in. Before anything leaves the sender's device it is sealed with ML-KEM-1024 to the owner's key, which the sender's browser reads from QoreChain. Our server stores sealed bytes it cannot open, so a breach of the server reveals nothing that was sent.

**Demo video (2:20): <https://youtu.be/g_Q2JJYXF8E>** · **Overview for judges: [Notion](https://congruous-neighbor-289.notion.site/Mizuhiki-One-link-for-everything-private-427dfbac05cc81d3961bc26a5dc2ebfc)** · **Live: <https://mizuhiki-app.vercel.app>** · Aria's page: <https://mizuhiki-app.vercel.app/@aria> · Product tour: <https://mizuhiki-app.vercel.app/tour> · Proof: <https://mizuhiki-app.vercel.app/onchain> · Check it yourself: <https://mizuhiki-app.vercel.app/judge>

Runs on the **QoreChain test network** (`qorechain-diana`, EVM chain id 9800). Category: **Encrypted Apps**.

Built and maintained by Prateek Tripathi: [@Pratiikpy](https://github.com/Pratiikpy) on the fest, and [@xaorao](https://github.com/xaorao), the GitHub account this repository is pushed from. Both are his.

## For judges: each criterion, checked in about a minute

| Criterion                                  | Check it here, in about a minute                                                                                                                                                                                                                                                                                                                                                                                                                                      | Honest limit                                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Works as described (25)                    | Open [`/@aria`](https://mizuhiki-app.vercel.app/@aria), press **Message**, seal and send: the receipt says what was sealed and for whom. The whole [two-minute guide](#try-it-in-two-minutes) is an end-to-end test ([`judge.spec.ts`](tests/e2e/specs/judge.spec.ts)).                                                                                                                                                                                               | The API runs on our own machine behind a tunnel, not on managed hosting.                                        |
| QoreChain tech, in repo and on chain (25)  | [`/onchain`](https://mizuhiki-app.vercel.app/onchain) reads our six contracts from both QoreChain nodes and compares their code with this build; `pnpm verify` re-checks it all from a terminal with no wallet. Kits: QoreSeal, QoreSign, QoreChain SDK, QoreX ([where each is used](#encrypted-apps-requirements-and-where-each-is-met)).                                                                                                                            | Testnet only.                                                                                                   |
| Post-quantum correctness and security (20) | Every contract write goes through [`_authorise`](contracts/src/PqAuth.sol#L68): the key from [`pqcKeyStatus`](contracts/src/PqAuth.sol#L57), the signature through [`pqcVerify`](contracts/src/PqAuth.sol#L75), a deadline and a nonce. The [Q-Day Drill record](apps/web/public/evidence/qday-drill.json): 136 of 136 attempts refused (110 by the post-quantum rule itself), 0 lost. [A stolen key we published](apps/web/public/evidence/stolen-key.json): try it. | QoreSeal 0.1.0 awaits external review; web delivery means a server that is taken over could serve changed code. |
| Originality (15)                           | A link-in-bio page where everything sent is sealed to the owner's post-quantum key; capsules that open for chosen people if the owner goes quiet; recovery pieces sealed to trusted contacts. [Product tour](https://mizuhiki-app.vercel.app/tour).                                                                                                                                                                                                                   | We found no other link-in-bio product that does this; we cannot prove none exists.                              |
| Clarity, UX and documentation (15)         | The [tour](https://mizuhiki-app.vercel.app/tour), this README, [ARCHITECTURE](ARCHITECTURE.md), [THREAT_MODEL](THREAT_MODEL.md), [SECURITY_REVIEW](SECURITY_REVIEW.md). Every screen is tested on a phone and on desktop, with zero console errors.                                                                                                                                                                                                                   | English only.                                                                                                   |

The post-quantum design, call by call, with what each call protects and the tests that cover it: [docs/AUDIT.md](docs/AUDIT.md). Every algorithm we use and where, as a QoreScan CBOM kept true by `pnpm cbom:check`, and how each could be replaced: [docs/cbom](docs/cbom/README.md). Every post-quantum check in the contracts, by line: the key read with `pqcKeyStatus` ([PqAuth.sol:57](contracts/src/PqAuth.sol#L57)), the
signature checked with `pqcVerify` ([PqAuth.sol:75](contracts/src/PqAuth.sol#L75)), and the outage probe that keeps capsules closed
while the precompiles are silent ([PqAuth.sol:47](contracts/src/PqAuth.sol#L47), used at
[CapsuleVault.sol:295](contracts/src/CapsuleVault.sol#L295) and [:312](contracts/src/CapsuleVault.sol#L312)). `_authorise` is called by
every signed function: [MizuhikiRegistry](contracts/src/MizuhikiRegistry.sol#L129) (claim, release, primary, card, register, rooms,
publish), [CapsuleVault](contracts/src/CapsuleVault.sol#L159) (create, guardians, check-in, reject, release now, cancel, request) and
[AnchorBook](contracts/src/AnchorBook.sol#L33); a room goes only to an account with a registered key
([MizuhikiRegistry.sol:279](contracts/src/MizuhikiRegistry.sol#L279)).

**Product tour:** 75 screens of the product at work, captured from the running app on testnet, on [`/tour`](https://mizuhiki-app.vercel.app/tour) and in [`apps/web/src/tour/shots`](apps/web/src/tour/shots). **Proof page:** [`/onchain`](https://mizuhiki-app.vercel.app/onchain) reads our contracts, keys and signatures from the chain in your browser. **Check it yourself:** [`/judge`](https://mizuhiki-app.vercel.app/judge), with no wallet and no account, sends Aria a sealed message and shows the bytes our server stored for it, makes our server lie about her page and card so you can watch your browser refuse, signs transactions with a published stolen key so you can read the chain's refusals, changes one byte of a sealed item (and every byte in turn), tries a key that is not a reader and replays the item for another use, each refused with QoreSeal's own error, and removes a member from a room so you can see the next message stay closed to them, run in your browser and as [recorded on testnet](apps/web/public/evidence/room-removal.json) (`pnpm --filter @mizuhiki/testnet room-removal` makes the record), read back from QoreChain. It ends with the five criteria above, each with where to check it.

## Why it exists

- **The link in your bio sees everything.** Contact forms, DMs, file drops and payment notes pass through platforms that can read them, and a breach of any of them exposes everything ever sent.
- **Encrypted today is not encrypted forever.** Traffic recorded now can be decrypted once quantum computers break today's key exchange. Mizuhiki seals with ML-KEM-1024 and signs with ML-DSA-87, so what is sent today stays sealed.
- **Keys you can check, not keys you trust.** A sender's browser reads the owner's keys from QoreChain, not from our server, so we could not swap them even if we wanted to.

## See it

<table>
  <tr>
    <td width="50%"><img src="apps/web/src/tour/shots/message-1-write.webp" alt="A visitor writes to Aria and attaches a file"></td>
    <td width="50%"><img src="apps/web/src/tour/shots/message-3-sealed.webp" alt="The seal receipt"></td>
  </tr>
  <tr>
    <td>A visitor with no account writes to Aria and attaches a file.</td>
    <td>Sealed in their browser to her ML-KEM-1024 key. Nothing readable goes on chain.</td>
  </tr>
  <tr>
    <td><img src="apps/web/src/tour/shots/message-4-opened.webp" alt="Aria's inbox with the message opened"></td>
    <td><img src="apps/web/src/tour/shots/shop-5-sales.webp" alt="Aria's sales list"></td>
  </tr>
  <tr>
    <td>It opens on Aria's device only. Our server held ciphertext.</td>
    <td>Her own device seals each purchase to the buyer once the payment is on chain.</td>
  </tr>
  <tr>
    <td><img src="apps/web/src/tour/shots/invoice-5-paid.webp" alt="Invoices marked paid"></td>
    <td><img src="apps/web/src/tour/shots/chain-4-drill.webp" alt="Q-Day Drill rehearsal results"></td>
  </tr>
  <tr>
    <td>Invoices turn paid from the chain, not from anyone's say-so.</td>
    <td>An attacker with a stolen classical key tried 136 attacks. All 136 were stopped.</td>
  </tr>
</table>

## Proof, in numbers

| What                     | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q-Day Drill rehearsal    | 136 of 136 attempts with only the classical key stopped, 110 of them by the post-quantum rule itself and the rest by named parts of Mizuhiki or by chain rules that refuse the route for everyone, while the owner was idle and while it was using our contracts; the owner lost 0 QOR; 18 of 18 account checks afterwards and 5 of 5 controls ([record](apps/web/public/evidence/qday-drill.json), `pnpm --filter @mizuhiki/testnet drill`)                                                                                                                                                                                                                                                                       |
| Checked from outside     | `pnpm verify`: 76 checks against both QoreChain nodes with no wallet (contracts, demo pages and keys, every cited transaction, a published stolen key), run in CI on every push                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Contracts                | 6 on testnet, no admin key; ShopEscrow holds a buyer's payment until delivery or refund (a paid one-time deposit address holds it only until anyone opens it into the escrow), the rest hold no funds; code checked against this source on both nodes (`pnpm verify:contracts`); 407 Foundry tests, 22 of them invariants, and the other 385 also run on real ML-DSA-87 signatures; fuzzing, shared vectors with the app, mutation testing; 102 live checks with real keys across all six, 61 attacks refused, 24 of them as real transactions, each on-chain refusal read back on `/onchain` (`pnpm --filter @mizuhiki/testnet contracts:live`); four rounds of independent review ([review](SECURITY_REVIEW.md)) |
| Tests                    | 673 unit, 148 integration and 200 end-to-end tests (Chrome; phone, Firefox and Safari runs) against the live testnet; a fifth independent review covered every later addition ([review](SECURITY_REVIEW.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Real wallet              | Every QoreX payment path driven through the shipped QoreX extension, each payment read back from the chain                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| QoreChain kits, verified | QoreChain SDK, QoreSign, QoreSeal and QoreX integrations, marked verified on the [fest project page](https://build.qorechain.io/p/mizuhiki)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Try it in two minutes

On the live site, <https://mizuhiki-app.vercel.app>, which has the demo pages. Every step below is also an end-to-end test against the real testnet
([`tests/e2e/specs/judge.spec.ts`](tests/e2e/specs/judge.spec.ts)), so this guide cannot drift from the product.

Running it yourself ([Run it locally](#run-it-locally))? A new database has no `@aria`: her name and keys are on
QoreChain, but her page lives in the database of the instance she published to. Do step 3 first (it reads only the
chain), then step 4 to make your own page, then steps 1, 2 and 5 on your own `/@name`. Locally, step 4 shows the
QoreChain faucet for the first test QOR unless you provision the starter sponsor.

1. **Open `/@aria`.** Before showing anything, your browser asks QoreChain who holds the name `aria` and which keys it
   has, and checks the page's signature: the footer says _"This page really is @aria's, checked on QoreChain just
   now"_.
2. **Send Aria something sealed.** Press **Message**, then **Next**, write a line, attach a file, **Next**, and **Seal and send**. It is sealed in
   your browser with ML-KEM-1024 to Aria's key read from the chain; the receipt shows what was sealed, for whom, and
   that nothing readable went on chain.
3. **Open `/onchain`.** Our contracts read from both QoreChain nodes and compared with this build; the live attack
   suite on them, each attack sent as a transaction read back as refused; Aria's registered keys; and four
   transactions fetched as the exact bytes the chain committed: a hybrid signature verified in your browser against
   Aria's registered ML-DSA-87 key, her key's own registration (the one step the chain requires to be classical), her
   name's claim and a capsule check-in, each accepted by our contract, which checked the ML-DSA-87 signature itself.
   Below that, the Q-Day Drill rehearsal, with the owner's own actions during the attack read back from the chain.
4. **Make your own page at `/signup`.** Pick a name, a goal and a look, then save your 24 words. No faucet: Mizuhiki
   sends the account 0.3 test QOR by itself, then registers your ML-DSA-87 and ML-KEM-1024 keys and claims your name
   on chain. The on-chain part takes under a minute.
5. **Message yourself from a private window** (step 2 on your own `/@name`), then open it in your **Inbox**. It opens
   on your device only: our server holds sealed bytes it cannot read.

6. **Check it all from a terminal.** In a clone, `pnpm install`, then `pnpm verify`: no wallet, no account, no
   secret. It checks every claim above against both QoreChain nodes and plays the thief with
   [a stolen key we published on purpose](apps/web/public/evidence/stolen-key.json): a real testnet account holding
   test QOR and fUSD, whose classical key is in the repository and whose ML-DSA-87 key is not. With that key alone the
   chain refuses to move anything, and our contracts refuse to act in its name. CI runs the same command on every push.

Paying with QoreX: QoreX starts on mainnet. To use it here, in the app open **Settings** and turn on **Use testnet
(developers)**; in the extension, tap the version number at the bottom seven times, then choose **Switch to testnet
(diana)**. If you forget, the payment screen says so and nothing is sent.

## Encrypted Apps requirements, and where each is met

| Requirement                           | How Mizuhiki meets it                                                                                                                                                                             | Evidence                                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ML-KEM-1024 encryption                | Every message, file piece, form answer, invoice, room key and capsule share is sealed with QoreSeal (ML-KEM-1024 with X25519, AES-256-GCM)                                                        | [`packages/core/src/seal.ts`](packages/core/src/seal.ts), tests in [`packages/core/test`](packages/core/test)                                                             |
| Registered recipient keys             | Sign-up registers the owner's ML-KEM-1024 key on QoreChain; a sender's browser reads it from the chain, never from our server                                                                     | [`packages/chain/src/keys.ts`](packages/chain/src/keys.ts), [`recipients.ts`](packages/chain/src/recipients.ts); `/onchain` reads the demo account's registered keys live |
| ML-DSA key binding                    | The ML-DSA-87 key is registered with a proof of possession; the page, the recipient card and every contract action are signed with it, and the contracts verify it through QoreChain's precompile | [`contracts/src`](contracts/src), Foundry tests in [`contracts/test`](contracts/test), signatures verified live on `/onchain`                                             |
| Client-side encryption and decryption | Sealing and opening run only in the browser; keys exist only on the owner's devices                                                                                                               | [`apps/web`](apps/web), [THREAT_MODEL.md](THREAT_MODEL.md)                                                                                                                |

**Beyond the brief: a stolen classical key cannot act as you, or cost you anything.** Every change on our contracts needs the account's ML-DSA-87 signature, and an account's EVM transactions need a window opened with the post-quantum key. Mizuhiki never opens one on your account: your device signs each action and Mizuhiki's relay sends it, in a transaction signed with both its keys, and pays the fee, and since the contracts check the signature rather than the sender, the relay cannot change or invent an action. In a rehearsal of the fest's Q-Day Drill on testnet, an attacker holding an account's secp256k1 key made 136 attempts: moving QOR and fUSD, authz and fee grants, staking, governance votes and deposits, IBC transfers, redirecting staking rewards, replacing, rotating or removing the account's keys, linking a spending key, EIP-7702 delegation, EVM transfers and approvals, legacy Ethereum transactions with and without a chain id, forged calls to all three contracts, the smart-account lane, native transactions signed in other modes (Amino JSON, Textual, EIP-191, the EIP-712 extension), a two-signer transaction with the owner second, and Mizuhiki's own sign-in and relay; every native-lane one classical-only and with a forged ML-DSA-87 signature, sent without a dry run; the whole set while the owner was idle and again while the owner was using our contracts through the relay. All 136 were stopped, the owner lost 0 QOR in both phases (its balance before and after is identical), the owner's own three actions during the attack went through, and 18 checks of the account afterwards found nothing changed and no window open. 110 of the 136 were stopped by the post-quantum rule itself. The other 26 are named in the record: Mizuhiki's own relay, sign-in and contracts (14), the smart-account lane's rule that the stolen key is not a linked key (4), and chain rules that refuse the route for everyone (8: the EIP-712 extension is not accepted at all, and a transaction without a chain id is refused). Five controls build the same constructions correctly with the missing piece present: the owner's own signature in Textual mode is accepted, while Amino JSON and EIP-191 are refused even with it and the EIP-712 extension is refused for an account with no post-quantum key at all, so those three routes are closed for the owner too. Every attempt with the chain's answer is in [the record](apps/web/public/evidence/qday-drill.json); run it yourself: `pnpm --filter @mizuhiki/testnet drill`.

**See it checked live:** the `/onchain` page reads our contracts, the demo account's keys, post-quantum signatures and the latest contract activity straight from QoreChain in your browser.

## What it does

Twelve blocks can go on a page; each one that takes something in seals it before it leaves the sender's device.

| Block              | What people can do                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pay me             | Test QOR or test dollars, with a sealed note; a payer with only QOR swaps and pays in one step                                                                    |
| Invoices           | Line items sealed to you, your client and your accountant; paid status read from the chain                                                                        |
| Messages and files | Notes and files (500 MB each by default, up to 2 GB), sealed before upload; no account to send                                                                    |
| File requests      | Ask for documents (up to 2 GB each), sealed on the way in                                                                                                         |
| Forms              | Intake, applications, feedback; answers sealed in the respondent's browser                                                                                        |
| Shop               | Files, calls, commissions and tips; each buyer gets their own sealed copy; the money is held by a contract until delivery, and comes back if nothing is delivered |
| Rooms              | Group chats and files; removing someone gives the room a new key                                                                                                  |
| Passes             | Give someone sealed access to part of what you hold, and revoke it                                                                                                |
| Capsules           | Files that open on a date, after a wait, or if you stop checking in, with guardians                                                                               |
| Spare key          | Recovery contacts each hold a piece of your key; a recovery waits 48 hours on a contract, and you can stop it there                                               |
| Receipts and proof | A receipt for every seal; anchor a document's fingerprint and get a certificate anyone can check                                                                  |
| Insights           | Views, taps and payments, counted without reading anything                                                                                                        |

Since the first submission, these promises moved from our server onto QoreChain itself:

- **Every write is quantum-safe on the explorer.** Every contract action is a native transaction carrying the
  account's ML-DSA-87 signature, so the explorer marks each one post-quantum.
- **Shop money held by a contract.** `ShopEscrow` holds a buyer's payment until the seller records the delivery on
  chain; undelivered orders go back to the buyer, a guaranteed refund needs only the buyer's own device. QoreX signs
  only plain sends, so a QoreX buyer of a QOR product pays the order's own one-time address instead
  (`EscrowDepositAddresses`, CREATE2 from the escrow terms): it can only put the money into that escrow entry or send it
  back to the buyer. fUSD products paid with QoreX go straight to the seller, and the checkout says so first.
- **The spare key's wait kept by a contract.** `RecoveryVault` holds every recovery: contacts approve on chain, the
  48-hour wait and your "It wasn't me" are the contract's, and a contact's device hands its piece over only once both
  nodes show the recovery released.
- **Seal to any QoreChain address.** An address with no Mizuhiki account signs in at `/open` with QoreX and makes a
  reader key: 12 words it keeps, and a card its wallet signs, which every sender checks against the address's
  ML-DSA-87 key on chain before sealing to it, files included. Items then open right there. Without a reader card an
  address is sealed to the ML-KEM-1024 key it registered on chain. QoreSeal files from other apps open in the inbox.
- **Break the classical key yourself.** On `/judge` a throwaway account's X25519 secret is published: a line sealed the
  classical way opens with it; the same line sealed as Mizuhiki seals it does not. `pnpm qday:check` repeats it.

Behind the page: the **public page** itself, checked against your key on QoreChain before anything can be sent from it; the **inbox**, where sealed items open on your device; and **settings** (names on chain, passphrase and passkey, notifications, default reader, export, delete).

## Seal to @name from anywhere

You do not need the app to send someone with a Mizuhiki page a sealed message or file. [`@mizuhiki/send`](packages/send) makes the same QoreChain checks the app makes (the name's owner, the page's ML-DSA-87 signature, the card, the sealing key, each on both nodes), refuses with the reason if any fails, then seals on your machine and drops it in their inbox. It also takes any QoreChain address (`mizuhiki send qor1… --message …`): one with no Mizuhiki account is sealed to the ML-KEM-1024 key it registered on chain.

```sh
pnpm --filter @mizuhiki/send build
node packages/send/dist/mizuhiki.mjs send @aria ./contract.pdf --message "Signed copy attached"
# Sealed for Aria Kapoor (@aria). Only they can open it.
```

In code (Node 24 or a browser), and on a website, in one line:

```ts
const api = httpApi(await discoverApi());
await sendTo(api, "@aria", { text: "Signed copy attached", files: [{ name: "contract.pdf", source: bytes }] });
```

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

The button opens a frame from our site, so the keys and the sealing never run in your page, and it works under a strict Content-Security-Policy that allows only our script and our frame. Exit codes, options and limits: [packages/send/README.md](packages/send/README.md); design and tests: [ARCHITECTURE 8q](ARCHITECTURE.md).

## How it works

- **Keys live only on your devices.** Your 24 recovery words derive a QoreChain account with a secp256k1 key, an ML-DSA-87 signing key (FIPS 204) and an ML-KEM-1024 sealing key (FIPS 203). On each device the phrase is kept encrypted with AES-256-GCM under a key from your device passphrase (PBKDF2-SHA-256, 600,000 iterations) or from a passkey (WebAuthn PRF).
- **Sealing happens in the sender's browser.** QoreSeal seals to the recipient's ML-KEM-1024 key, read from QoreChain, before upload. Our API stores sealed bytes and the minimum metadata to route them.
- **Pages are signed and checked.** Your page is signed with your ML-DSA-87 key; a visitor's browser asks QoreChain who holds the name and which key it has, and refuses a page that does not match. QoreChain has two transaction lanes: its native (Cosmos) lane, where every transaction carries a hybrid signature (secp256k1 plus ML-DSA-87), and an EVM lane for contracts.
- **Contracts check post-quantum signatures.** Every change made for an account on our contracts carries that account's ML-DSA-87 signature and a deadline, which the contract verifies through a QoreChain built-in (a precompile). Mizuhiki's relay sends each action inside a native QoreChain transaction signed with both its keys (secp256k1 and ML-DSA-87), so every write reads as quantum-safe on the explorer, no account opens an EVM window, and a stolen classical key can spend nothing; the relay cannot change an action, and one it holds back expires within ten minutes. Names are reserved the moment they are chosen and claimed two minutes later, so nobody, the relay included, can take one first.

## Contracts on QoreChain testnet

Network `qorechain-diana`, EVM chain id 9800. Source in [`contracts/src`](contracts/src), tests in [`contracts/test`](contracts/test).

| Contract               | Address                                      | Deploy transaction                                                   |
| ---------------------- | -------------------------------------------- | -------------------------------------------------------------------- |
| MizuhikiRegistry       | `0xe5b4e1c95ff9b37aeb6bc33db72a009cd65ba000` | `0x469bca848d23b5f7a86ef5c97079bf52cee30485af20b3d04c14691fa2501af6` |
| CapsuleVault           | `0x0f68158b5a1f2998c502e5aef3c9f8ea9fc89850` | `0x345eebacfb0047db2b04efb8a977bbce5709c565fdd6bc1ba220365ad0bc0f2c` |
| AnchorBook             | `0x993cd2b615810bd3cd879d2f4b589114ebb06fd0` | `0x465a69be590b19cc8467d0bae0be277cdb18910f7c075fd3818eb6727910cb86` |
| ShopEscrow             | `0x3d3045ab651025a40fc1b042669d582a6cc2f670` | `0xb511a22ed5a2efc870e38038616253b805b3ed6d8d6a43adcf72f7bbb09ae4cc` |
| RecoveryVault          | `0x2072bbcc6feed42ce1c92a0d54769b6794eadb38` | `0xdd837274ff9f9f311b1fcf9ead08f2ba3da5d829d91dc71c8c09c3370de116d3` |
| EscrowDepositAddresses | `0x2741d40e82e95604f11f3d612b2831f001923c8a` | `0x2291ca7a488ff4d1f1122362bfe9ae70b367874be8294c552976718cc198729b` |

Explorer: <https://explore.qore.network/?network=testnet>. The `/onchain` page reads each one's code from both QoreChain nodes in your
browser and compares it with this build; `pnpm verify:contracts` rebuilds the source and compares again. This is the
second release, with a deadline in every signed action ([ARCHITECTURE 8l](ARCHITECTURE.md)). Proof anchors made in the
first release's AnchorBook (`0x9d5379a7f28bae86e087abb8e7a72274335f316a`) and the first registry
(`0x302942b02c5e6746e92acf64c95e3ef42bdd64ea`) are still read, and notes written there count up to the block the
product moved.

## Documents

| Document                                 | What is in it                                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [ARCHITECTURE.md](ARCHITECTURE.md)       | How the pieces fit: keys, sealing, records, contracts, indexer, and every protocol in detail        |
| [THREAT_MODEL.md](THREAT_MODEL.md)       | Every party we defend against, what each can and cannot do, and the test that covers it             |
| [SECURITY_REVIEW.md](SECURITY_REVIEW.md) | The contract review: Slither, a manual review, the auditor's findings and the attacker tests        |
| [docs/cbom](docs/cbom/README.md)         | Cryptography bill of materials (CycloneDX 1.6, made with QoreScan) and the crypto-agility statement |
| [AI_USAGE.md](AI_USAGE.md)               | How the product was built with an AI agent: who decided what, how the work was checked              |
| [docs/DEMO.md](docs/DEMO.md)             | The three-minute live demo, beat by beat with a fallback for each, rehearsed as an end-to-end test  |
| [docs/WATCH.md](docs/WATCH.md)           | The watcher that checks the live site, the API and the chain on a schedule, and how it alerts       |

## Reports to QoreChain

Problems met in QoreChain's kits and documentation while building this, each written up with a minimal reproduction and,
where one could be made and its tests pass, a patch, after checking it against the kit's latest release. They are
drafted and not yet posted; each will be linked here once it is.

- QoreScan: low-level `pqcVerify` and `pqcKeyStatus` calls are reported at the address declaration, not where they are made
- Documentation: the AMM pages say the testnet has no pool (or one), and it has seven
- Documentation: the precompile guard example drops `possessionProven`
- Wallet adapter: unused CosmJS 0.32 peers clash with the SDK's CosmJS 0.39
- Wallet adapter: the lockfile links `@qorechain/pqc` to a folder on the maintainer's disk
- SDK: README versions are out of date, and the 0.15.0 JavaScript packages are not on npm
- SDK: one import pulls 2.7 MB of CosmJS into a browser bundle

One further report concerns a security property and goes to its maintainers privately; it is not listed here.

## Repository

```
apps/web               Next.js app: every screen, and the only place keys exist
packages/core          sealing, keys, files, manifests, records (browser and Node)
packages/chain         QoreChain access: native lane, EVM lane, contracts, proof reads
packages/ui            design system (tokens, components, Musubi)
packages/send          seal to @name from anywhere: library, command line, embeddable button
packages/db            PostgreSQL schema and migrations (Drizzle)
services/api           content-blind HTTP and WebSocket API (Fastify)
services/indexer       follows our contracts' events and payments to page owners
services/delivery-agent  optional helper for instant shop delivery
contracts              Solidity contracts (Foundry)
tests/e2e              Playwright suites, real testnet transactions
tests/testnet          deploy scripts, live contract tests, test personas
tools                  dev runner, production e2e runner, repository audit
```

## Run it locally

Requirements: Node 24 or newer, pnpm 10.34, PostgreSQL 17, and Foundry for the contracts. There is no local chain: the product needs QoreChain's ML-DSA precompile and key registry, which only the real network has, so the local stack talks to the testnet.

```sh
pnpm install
pnpm run setup                   # contract test library (not `pnpm setup`, which is pnpm's own command)

# PostgreSQL: a local role and two databases (dev and integration tests)
createuser mizuhiki --pwprompt   # password: mizuhiki-local-dev (local default; change it with DATABASE_URL)
createdb -O mizuhiki mizuhiki
createdb -O mizuhiki mizuhiki_test

pnpm dev                         # migrations, then API :4000, indexer and web :3000
```

Open <http://localhost:3000>. Sign-up creates a fresh account, gets it 0.3 test QOR from the starter sponsor (setup spends about 0.06, for its two key registrations), then registers its keys and claims its name on the testnet through the relay. To run the sponsor and the relay, give each test QOR once with `pnpm --filter @mizuhiki/api sponsor:provision` and `pnpm --filter @mizuhiki/api relay:provision` (they read your testnet wallet file); without the sponsor, sign-up shows the QoreChain faucet instead, and without the relay, contract actions are sent from the account itself, in the same kind of hybrid-signed native transaction.

`pnpm dev` looks for PostgreSQL tools in `PG_BIN`, then Homebrew's `postgresql@17`, then `PATH`.

### Settings

The API reads these from the environment, or from `services/api/.env.local` (git-ignored). Every one has a working default for local use.

| Setting                                                                                                           | Default                                                          | What it does                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `API_PORT`, `API_HOST`                                                                                            | `4000`, `127.0.0.1`                                              | Where the API listens                                                                                                                                                                                                                                    |
| `DATABASE_URL`                                                                                                    | `postgres://mizuhiki:mizuhiki-local-dev@127.0.0.1:5432/mizuhiki` | PostgreSQL connection (API, indexer, migrations)                                                                                                                                                                                                         |
| `BLOB_DIR`                                                                                                        | `var/blobs`                                                      | Where sealed bytes are stored                                                                                                                                                                                                                            |
| `WEB_ORIGIN`                                                                                                      | `http://localhost:3000`                                          | The web app's origin: CORS, and the domain in Sign In With QoreChain. A comma-separated list lets one API serve several sites                                                                                                                            |
| `MAX_BLOB_BYTES`                                                                                                  | 4 MiB + 64 KiB                                                   | Largest sealed object in one request (files arrive as 4 MiB pieces)                                                                                                                                                                                      |
| `POW_BITS`                                                                                                        | `16`                                                             | Proof-of-work bits required on anonymous drops                                                                                                                                                                                                           |
| `DROP_RETENTION_DAYS`                                                                                             | `30`                                                             | Days a dropped sealed item is kept                                                                                                                                                                                                                       |
| `SESSION_HOURS`                                                                                                   | `12`                                                             | API session length after signing in with the account key                                                                                                                                                                                                 |
| `RECOVERY_DELAY_SECONDS`                                                                                          | `172800` (48 h)                                                  | Wait before recovery pieces are released to a new device                                                                                                                                                                                                 |
| `TRUST_PROXY_HOPS`                                                                                                | `0`                                                              | Reverse proxies whose `X-Forwarded-For` is trusted. `0` when the API faces clients directly; `1` behind one proxy, or every per-network limit sees one address for everyone                                                                              |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`                                                          | unset                                                            | Web Push keys; make them with `pnpm --filter @mizuhiki/api push:keys`. Without them, notifications are off                                                                                                                                               |
| `ANTHROPIC_API_KEY`                                                                                               | unset                                                            | Turns on the writing helpers (page bio, form questions). Without it they are hidden                                                                                                                                                                      |
| `SPONSOR_PHRASE`                                                                                                  | unset                                                            | The testnet starter sponsor, written by `sponsor:provision`. Without it, sign-up shows the faucet                                                                                                                                                        |
| `STARTER_GRANT_UQOR`, `STARTER_DAILY_CAP`, `STARTER_PER_IP_DAY`, `STARTER_REQUESTS_PER_10MIN`, `STARTER_POW_BITS` | `200000`, `300`, `5`, `6`, `18`                                  | Starter grant amount and limits (ARCHITECTURE 8h, THREAT_MODEL A9)                                                                                                                                                                                       |
| `RELAY_PHRASE`                                                                                                    | unset                                                            | The testnet relay account, written by `relay:provision`. With it, contract actions are sent by the relay as hybrid-signed native transactions and no account opens an EVM window (ARCHITECTURE 8j, 8s); without it, from the account itself the same way |
| `RELAY_PER_ACCOUNT_DAY`, `RELAY_PER_IP_DAY`, `RELAY_DAILY_CAP`, `RELAY_REQUESTS_PER_MIN`                          | `100`, `300`, `5000`, `30`                                       | Relay limits per account, per network address and overall a day, and requests a minute per network address                                                                                                                                               |
| `DELIVERY_AGENT_ADDRESS`                                                                                          | unset                                                            | Account of the instant-delivery helper, set by its provisioning step                                                                                                                                                                                     |
| `INTERNAL_READ_KEY`                                                                                               | unset                                                            | A shared secret (32+ characters) for a hosted web app: its server sends it with public page reads so visitors are not counted as one network. Set the same value in the web app                                                                          |

The web app reads `NEXT_PUBLIC_API_URL` (default `http://127.0.0.1:4000`) and `NEXT_PUBLIC_SITE_URL` for links and previews; hosted apart from the API, also `API_INTERNAL_URL` and `INTERNAL_READ_KEY`. The delivery helper reads `AGENT_PHRASE` and `API_URL` from `services/delivery-agent/.env.local`, written by `pnpm --filter @mizuhiki/delivery-agent provision`.

## Tests

```sh
pnpm check              # everything below in order
pnpm audit:repo         # no secrets, personal paths or stray files in tracked content
pnpm lint && pnpm typecheck && pnpm format:check
pnpm test:unit          # sealing, keys, records, UI logic
pnpm test:contracts     # Foundry
pnpm test:integration   # API, indexer and chain reads against the real testnet
pnpm test:e2e           # Playwright against the dev server
pnpm test:e2e:prod      # the whole suite against a production build (stop the dev web server first)
```

The three-minute live demo is an end-to-end test too (`pnpm --filter @mizuhiki/e2e exec playwright test specs/demo-script.spec.ts`, against the live site): it reads [docs/DEMO.md](docs/DEMO.md) and checks every beat, its cutoff and its fallback. `pnpm watch:live` runs the [live watcher](docs/WATCH.md) once.

The product tour's screens are made by a script too: `pnpm --filter @mizuhiki/e2e demo:tour` drives every feature on the demo accounts against testnet, then `node tools/tour-images.mjs` turns the screenshots into the `/tour` page's images. The signed-in screens are taken from the live site, whose API holds the demo accounts: set `WEB_URL=https://mizuhiki-app.vercel.app` and `API_URL` to the `api` address in the site's `/deployment.json`. Three screens stand in for something that is not Mizuhiki's own, and their captions on the page say so: the plain web page that holds the embedded button, the Keplr and Leap extensions (a test double that signs with a real key), and the terminal window around the command's real output.

The integration and end-to-end suites make real testnet transactions. They fund disposable accounts from a testnet-only wallet read from `~/.secrets/qorechain/testnet-wallet.env` (one `QORE_MNEMONIC` line holding a testnet phrase); persona phrases are kept in `var/personas.json`, both outside version control. The end-to-end suites run on desktop and phone viewports, with Firefox, WebKit and an iPhone profile for the core journey, and fail on any console error, page error or failed request.

## Roadmap: after the test network

What is not done, in the order it would be done. None of it is built yet.

- **Mainnet, when QoreChain's post-quantum precompiles are live there.** Our contracts check every signature with
  `pqcVerify` and `pqcKeyStatus` (addresses `0x0A01` and `0x0A02`, [`PqAuth.sol`](contracts/src/PqAuth.sol)). On QoreChain mainnet
  (`qorechain-vladi`) no EVM precompile is active today (QoreChain's `get_chain_info` reports an empty list and
  `pqc_precompiles_active: false`), so there is nothing to deploy against yet. When they are, we redeploy, run `pnpm verify`
  and the Q-Day Drill against mainnet, and publish the records as we have for testnet.
- **An external review of QoreSeal and of how we use it.** Every message, file piece and room key is sealed with QoreSeal
  0.1.0. We test our use of it (changed bytes, wrong readers, replays) and the contracts have been reviewed
  ([SECURITY_REVIEW.md](SECURITY_REVIEW.md)), but we know of no outside review of the library itself, and we would want one
  before it protects anything of real value.
- **Managed hosting instead of a tunnel.** The web app is on Vercel; the API, the database and the store of sealed bytes
  run on one machine behind a Cloudflare tunnel whose address changes when it restarts. Next: a managed host with a stable
  address, backed-up storage and the [watcher](docs/WATCH.md) as its monitor, so a page does not depend on one machine.
- **Mobile.** The product is tested in Chromium on a phone viewport, in Firefox and in WebKit. Not yet verified: Safari
  itself, a real iPhone, an Android browser, and paying from the QoreX app's own browser (what to test is written in
  [docs/DEMO.md](docs/DEMO.md#paying-from-qorex-on-a-phone-not-tested)). After that, an installable app with notifications.
- **Server keys under limits the chain enforces.** The starter sponsor and the delivery helper still hold keys on our server.
  QoreChain's smart accounts can cap what such a key may spend per payment and per day; moving them there makes the worst case
  of a breach a number the chain enforces ([THREAT_MODEL.md](THREAT_MODEL.md)).
- **A trust centre on `/onchain`.** When a page's keys were registered and whether they ever changed, and, for a signed-in
  owner, exactly what the server holds for them (counts, sizes, hashes).

## Built with

QoreChain's own kits: [`@qorechain/sdk`](https://github.com/qorechain/qorechain-sdk), [QoreSign](https://github.com/qorechain/qoresign) (hybrid signing and key registration), [QoreSeal](https://github.com/qorechain/qoreseal) (ML-KEM-1024 sealing) and the [QoreX types](https://github.com/qorechain/qorex-integrations). Also Next.js and React, Fastify, Drizzle ORM with PostgreSQL, viem, `@noble/hashes`, `@scure/bip39`, `shamir-secret-sharing`, `fflate`, `pdf-lib`, `qrcode`, `motion`, `web-push`, `zod`, Foundry for the contracts, and Playwright and Vitest for tests. The writing helpers use the Anthropic API (Claude). During development the agent checked every chain result through the [QoreChain MCP server](https://github.com/qorechain) (`@qorechain/mcp`, read-only, configured in [`.mcp.json`](.mcp.json)); see [AI_USAGE.md](AI_USAGE.md).

## Security

The contracts' review (Slither, a manual design review, the attacker tests and their results) is in [SECURITY_REVIEW.md](SECURITY_REVIEW.md). Report a vulnerability privately to the maintainers rather than in a public issue. The threat model lists every party we defend against, what each can and cannot do, and the test that covers it.

## License

[MIT](LICENSE).
