# Mizuhiki architecture

Mizuhiki gives every person or business one page, `@name`. Anyone can pay that person, send them a sealed message or file, answer their forms, buy from their shop or join their rooms. Everything is sealed on the sender's device to the readers the owner chose. This document is the technical plan: the parts, how data moves, the data model, where every key lives, and why each large choice was made. The threat model is in `THREAT_MODEL.md`.

Product behaviour is specified outside this repository (product spec, sections 0 to 11). Where this document and the spec disagree on behaviour, the spec wins; where they disagree on mechanism, this document wins and records why.

## 1. Principles that shape the system

1. **Keys never leave the owner's device.** Sealing, opening, signing and key handling run only in the browser. Our servers store ciphertext, public records and counts.
2. **The chain is the source of truth for anything that must be trusted:** keys (ML-DSA-87 and ML-KEM-1024 registries), names, proof anchors, room epochs, capsule state, payments. Our database is a cache that any third party can rebuild from public chain data plus the blob store.
3. **A stolen classical key has no authority.** Every contract action by an owner or guardian is authorised inside the contract by an ML-DSA-87 signature checked with the `pqcVerify` precompile, and every EVM transaction additionally runs inside an authorisation window that only the post-quantum key can open.
4. **Content-blind services.** The drop service, relay and blob store never parse an envelope beyond its header magic and size.
5. **No silent fallback.** Every chain, network and crypto call has an explicit error path that says what happened to the user's data first.

## 2. Parts

```
                     ┌───────────────────────────── browser ─────────────────────────────┐
                     │  apps/web (Next.js, React)                                        │
 visitor / owner ──▶ │   UI ── @mizuhiki/ui (design system)                              │
                     │   @mizuhiki/core  seal · open · file chunks · keys · manifest     │
                     │   @mizuhiki/chain  hybrid tx · window · contracts · QoreX         │
                     │   key vault (IndexedDB, passphrase / passkey-PRF wrapped)          │
                     └───────┬───────────────────────────────┬───────────────────────────┘
                             │ HTTPS + WebSocket             │ REST / EVM JSON-RPC
                             ▼                               ▼
   ┌────────────── services/api (Fastify) ──────────────┐   QoreChain testnet qorechain-diana
   │ pages · drop · blobs · relay · inbox index · auth   │   REST  api-testnet.qore.host
   │ forms · invoices · shop · passes · insights · push  │   EVM   evm-testnet.qore.host (9800)
   └──────┬──────────────────────────────┬──────────────┘   KEM + ML-DSA registries
          │ Postgres (cache + metadata)  │ blob store         MizuhikiRegistry, CapsuleVault
          ▼                              ▼                         ▲
   ┌──────────────┐               ┌──────────────┐                 │ eth_getLogs, tx search
   │ PostgreSQL 17│◀── LISTEN ────│ services/    │─────────────────┘
   └──────────────┘    NOTIFY     │ indexer      │
          ▲                       └──────────────┘
          └──────── services/delivery-agent (optional per product, its own key)
```

### 2.1 `apps/web` — the only place keys exist

- Next.js (App Router) with React 19. Landing, public pages (`/@name`, `/@name/pay/25`, `/@name/f/<slug>`, `/@name/p/<slug>`), invoice links, proof certificates and form respondent pages render on the server from **public, signed** data only, so they are fast on a phone and have real social cards. The owner app (`/app/...`) and every flow that touches keys are client components. No server component ever receives key material, because none exists on the server.
- Installable PWA: a service worker caches the app shell and already-opened items for offline reading; sends made offline queue in IndexedDB and say so.
- Key vault: the 24-word phrase is encrypted with AES-256-GCM under a key from PBKDF2-SHA-256 (600,000 iterations, per-vault salt) over the device passphrase, and optionally a second wrap under a WebAuthn PRF secret (passkey unlock, verified in Chromium; real devices NOT VERIFIED). Only the wrapped phrase is stored (IndexedDB). Unlocked keys live in memory in the tab, are dropped on "Lock now", on idle timeout and on tab close. A `BroadcastChannel` lock makes a second tab show "Open elsewhere".

### 2.2 `packages/core` — sealing, keys, files, manifests (pure TypeScript, runs in browser and Node)

- Wraps `@qorechain/qoreseal` 0.1.0 and `@qorechain/qoresign` 0.2.0 with Mizuhiki purposes (`mzk:msg`, `mzk:file`, `mzk:form:<id>`, `mzk:inv:<id>`, `mzk:room:<id>`, `mzk:pass:<id>`, `mzk:capsule:<id>`, `mzk:order:<id>`, `mzk:draft`, `mzk:share:<id>`), all matching QoreSeal's purpose rule `^[A-Za-z0-9._:/-]{1,128}$`.
- Account derivation from one BIP-39 24-word phrase: classical `eth_secp256k1` key (so the same 20 bytes serve the native and EVM lanes, verified live), canonical ML-DSA-87 key (`deriveCanonicalPqKey`), seal keys by index (`deriveSealKeys`, index 0 = owner, 1.. = period and scoped keys).
- File sealing (our own code on standard primitives): a random 32-byte file key, AES-256-GCM over 4 MiB chunks, IV = 8 random bytes of a per-file nonce prefix plus a 4-byte big-endian chunk counter, AAD = `mzk:file|<fileId>|<index>|<count>` so chunks cannot be reordered, truncated or moved between files. A small QoreSeal envelope seals `{fileKey, name, size, type, sha256, chunkCount, chunkHashes}` to the readers. Adding a reader re-seals only that small envelope.
- Signed objects (page manifest, sender signature, room records, receipts): QoreSign hybrid message signatures, verified against the signer's **on-chain** ML-DSA-87 key (`verifyMessageWithChain`). Canonical JSON (sorted keys, no whitespace) so a signature is reproducible.

### 2.3 `packages/chain` — chain access for browser and Node

- Hybrid native transactions built and signed with QoreSign (`signHybrid`, SIGN_MODE_DIRECT, sign-bytes v2 read from the chain), simulated before signing, broadcast with `submitWithSignBytesFallback`, then confirmed by polling the committed transaction. Code is adapted from the proven spike (`spikes/chain/lib.mjs`).
- EVM authorisation windows (`openEvmWindowMsg`, `closeEvmWindowMsg`, `fetchEvmWindow` from `@qorechain/sdk`): opened once per session for at most 2 hours of blocks (computed from recent block time, capped at 17,280), up to 20 transactions, a fee budget, `allowedTargets` = our two contracts only. The window advances the nonce, so EVM transactions are always signed after the open.
- Contract clients (viem) for `MizuhikiRegistry` and `CapsuleVault`, with every precompile return length checked.
- QoreX visitor payments: `window.qorex.native.signAndBroadcast` after checking `capabilities`, detection through `@qorechain/qorex-types`; nothing else from QoreX is relied on (`signArbitrary` is unsupported).

### 2.4 `packages/ui` — the design system

React components built from `brand/system/project/tokens.css` and the approved Level 3 preview: buttons, rows, chips, fields, toggles, sheets, toasts, tabs, stat tiles, panels, the phone preview, Musubi in six faces with reactions, the seal moment, the receipt, empty, loading, error and offline states. Styling is CSS Modules over the token custom properties (no utility framework, so the stylesheet stays a direct expression of the tokens). Motion uses CSS keyframes and `motion` for springs and exit animations, always gated by reduced motion. A `/design` route shows every component in every state.

### 2.5 `services/api` — content-blind HTTP and WebSocket service (Fastify 5)

- **Auth:** Sign In With QoreChain (`createSiwqMessage` / `verifySiwq` + on-chain key check). A successful sign-in returns a short-lived session token bound to the address. Owner-only endpoints (inbox index, drafts, form results counters, settings) require it. Visitor endpoints need no account.
- **Pages:** `PUT /pages/:address` takes a signed manifest; the server verifies the hybrid signature against the chain, checks the name record on the registry, stores it and serves it. `GET /pages/@:name` returns manifest plus signature so every visitor's browser verifies it again.
- **Drop:** `POST /drop/:address` takes envelope bytes, checks header magic, size cap, rate limit per IP-hash and per recipient, and a proof-of-work stamp (SHA-256 hashcash bound to recipient, size and minute). Stores the blob, writes a metadata row, notifies the owner. File chunks use `POST /blobs` (content-addressed, the drop references them).
- **Blobs:** content-addressed (`sha256`) store behind a `BlobStore` interface; the shipped implementation is a sharded filesystem store with atomic rename writes. What keeps a blob is a set of holds (`blob_holds`: account, purpose, optional expiry; `lib/holds.ts`): a blob lives while it is less than a day old or any hold on it is live, and the sweep removes the rest. Routes add and release only their caller's own holds, so knowing a hash never lets anyone delete another account's copy (THREAT_MODEL A2). Storage is replaceable without touching callers.
- **Relay:** WebSocket fan-out of sealed room batches with per-room sequence numbers; offline members fetch from storage on return.
- **Inbox index, forms, invoices, shop, passes, capsules, insights, push:** metadata and counters only; contents are sealed blobs.
- **Abuse:** report endpoint and takedown of public pages; sealed content cannot be read, so it can only be expired.

### 2.6 `services/indexer` — a pure function of public data

Follows the chain and writes the cache tables: payments to known owners (REST tx search by `transfer.recipient` and `message.sender` events, memo read from the transaction body, never searched), `MizuhikiRegistry` and `CapsuleVault` logs (`eth_getLogs` over bounded block ranges, checkpointed), and links payments to invoices and orders by memo reference, amount and denom. It publishes changes with Postgres `NOTIFY` so the API pushes them to open dashboards. Rebuilding from an empty database reproduces the same state.

### 2.7 `services/delivery-agent` — opt-in instant shop delivery

By default the **seller's own device** delivers: when the dashboard is open (or next opens) it seals the product key to each paid buyer. A seller may switch a product to "Instant delivery": the product key is then also sealed to the agent's key, and the agent seals it to the buyer once the indexer confirms a matching payment. The product page states that the helper can read that file. The agent holds one account of its own (testnet), runs separately and is self-hostable.

### 2.8 `contracts` — Solidity (Foundry), EVM lane

- **`MizuhikiRegistry`:** names (claim, release, transfer), recipient card hash per address, proof anchors made before AnchorBook (read-only in practice; still shown on certificates), room records (create, epoch change with membership hash and distribution hash, role changes), form and product publication hashes, pass records. Every owner action carries an ML-DSA-87 signature over `keccak256(abi.encode(TAG, chainid, this, action fields, nonce))`, verified with `pqcVerify` (0x…0A01) against the key from `pqcKeyStatus` (0x…0A02); per-address nonces stop replay. Events are indexed for `eth_getLogs`.
- **`AnchorBook`:** proof anchors, one record per account per fingerprint (time, block, kind), ML-DSA-authorised and relayable like the registry. A first-come registry record let anyone who learned a fingerprint anchor it before its author and make the author's anchor fail (security review M2); here every account's record stands, and certificates list all of them, earliest first. Testnet `0x9d5379a7f28bae86e087abb8e7a72274335f316a` (deploy tx `0xa2e4eeb8…`).
- **`CapsuleVault`:** owner, guardians, threshold, mode (at a time, after a wait, if quiet), wait and quiet periods, last check-in, request state and status. Owner check-in, cancel, reject, and guardian request and approval are all ML-DSA-authorised and relayable. Release is a state flip at block time; guardians' clients read it before sealing their shares to recipients.
- Unit tests run under Foundry with a verifier stand-in deployed at the precompile address by the test harness (the local EVM has no ML-DSA precompile); the same attacks (bad signature, replay, wrong signer, wrong contract, expired) are then re-run against the deployed contracts on testnet with real ML-DSA-87 signatures.

## 3. How data moves (main flows)

1. **Sign-up.** Browser makes the phrase → derives keys → owner retypes three words → device passphrase wraps the phrase → balance check (faucet link, polls) → `MsgRegisterPQCKeyV2` (classical-only, as the chain requires) → `MsgRegisterKEMKey` (hybrid) → recipient card signed and uploaded, card hash and name claimed on `MizuhikiRegistry` inside a scoped window → signed manifest published.
2. **Sealed message or file from a visitor.** Visitor's browser fetches the manifest and card → `resolveRecipient` checks the card against both on-chain registries → files: chunks encrypted and uploaded, then the key envelope; message: one envelope (anonymous flag on) → optional sender signature (Mizuhiki wallets only) → proof-of-work → `POST /drop` → receipt with envelope hash. Nothing leaves the device unsealed.
3. **Owner opens the inbox.** SIWQ session → inbox index (metadata) → envelopes fetched and opened locally → search runs locally over opened items.
4. **Payment.** Payer signs `MsgSend` (QoreX, Mizuhiki wallet, or manual) with memo `mzk:pay:<ref>:<noteHash>` → note envelope dropped → indexer links tx and note → owner sees Payment. Amounts and addresses are public, stated at the point of payment.
5. **Room.** Owner's browser runs `EpochKeyManager`; every membership change rotates the epoch, seals the new epoch key to members, records the epoch, membership hash and distribution hash on the registry, and posts the distribution through the relay. Messages are `PrivateBatchCodec` blobs. Epoch history is exported, sealed to the owner and stored, because `EpochKeyManager` is memory-only.
6. **Capsule.** Content key splits into Shamir shares (`shamir-secret-sharing`), each sealed to a guardian; the plan lives in `CapsuleVault`; on release guardians' clients check the contract state, then re-seal their share to the recipient; the recipient combines shares locally.

## 4. Data model

### On chain

| Record                                                | Where                                                        | Written by                                 |
| ----------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------ |
| ML-DSA-87 key, ML-KEM-1024 key                        | chain PQC module                                             | the owner's device                         |
| Payments, invoice and order settlement                | `MsgSend` with tagged memo                                   | the payer's wallet                         |
| Names, card hashes, room epochs, publications, passes | `MizuhikiRegistry` events and state                          | the owner (ML-DSA-authorised)              |
| Proof anchors                                         | `AnchorBook` (and older `MizuhikiRegistry`) events and state | each anchoring account (ML-DSA-authorised) |
| Capsule plans and state                               | `CapsuleVault`                                               | owner and guardians (ML-DSA-authorised)    |

### Off chain (PostgreSQL 17; every row is either public or ciphertext metadata)

| Table                                          | Columns (main)                                                                            | Notes                                |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------ |
| `accounts`                                     | address, created_at, last_seen                                                            | from first SIWQ                      |
| `sessions`                                     | token_hash, address, expires_at                                                           | SIWQ sessions, token stored hashed   |
| `names`                                        | name, address, status, tx, block                                                          | mirror of the registry               |
| `cards`                                        | address, card_json, card_hash                                                             | verified on upload against chain     |
| `pages`                                        | address, name, manifest_json, signature, version, published_at                            | signed, public                       |
| `drafts`                                       | address, blob_hash, updated_at                                                            | draft sealed to the owner            |
| `envelopes`                                    | hash, owner, kind, size, recipients, sender_sig, created_at, expires_at, archived         | bytes in the blob store              |
| `blobs`                                        | hash, size, created_at                                                                    | content-addressed                    |
| `blob_holds`                                   | hash, holder, purpose, expires_at                                                         | who keeps a blob, and until when     |
| `payments`                                     | tx_hash, from, to, denom, amount, memo, height, time, kind, ref                           | from the indexer                     |
| `invoices`                                     | id, owner, number, link_blob, total, denom, due, status, paid_tx                          | contents sealed                      |
| `forms`                                        | id, owner, slug, definition_json, settings_json, counters                                 | questions are public by design       |
| `rooms`, `room_members`, `room_batches`        | id, owner, epoch, member addresses, seq, blob_hash                                        | from registry and relay              |
| `products`, `orders`                           | public product info, price, delivery mode; order id, buyer, tx, status, delivery envelope | contents sealed                      |
| `passes`                                       | id, owner, invitee, scope, period index, status                                           | key handed over sealed               |
| `capsules`                                     | id, vault id, state mirror                                                                | mirror of `CapsuleVault`             |
| `reply_status`, `reply_messages`               | hash of the status id, envelope, owner, expiry, opened time; sealed reply hash, signature | anonymous senders' links (8n)        |
| `counters`                                     | owner, block id, day, kind, count                                                         | views and clicks, no IPs, no cookies |
| `push_subscriptions`, `notify_prefs`           | address, endpoint, keys, per-type toggles, optional email                                 | notify only, never content           |
| `reports`, `rate_buckets`, `index_checkpoints` | abuse, limits, indexer progress                                                           |                                      |

### Never stored by us

Phrases, private keys, passphrases, plaintext, filenames inside envelopes, decrypted anything.

## 5. Where every key and secret lives

| Secret                                                    | Lives                                                               | Protected by                                                                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Owner's 24-word phrase and every key derived from it      | owner's browser (IndexedDB), wrapped; in memory only while unlocked | device passphrase (PBKDF2 600k) and optional passkey PRF; printed spare-key sheet; Shamir shares sealed to recovery contacts |
| Buyer key (first-time buyers)                             | buyer's browser plus their PDF                                      | same vault                                                                                                                   |
| Room epoch keys                                           | members' browsers; history sealed to the owner in the blob store    | QoreSeal                                                                                                                     |
| File keys                                                 | inside the file's QoreSeal envelope                                 | QoreSeal                                                                                                                     |
| Invoice link key                                          | URL fragment (never sent to a server)                               | whoever holds the link                                                                                                       |
| Capsule shares                                            | sealed to each guardian                                             | QoreSeal + `CapsuleVault` state                                                                                              |
| Delivery agent key (opt-in)                               | `services/delivery-agent` env file, gitignored                      | host access                                                                                                                  |
| Testnet dev wallet (tests and funding test personas only) | `~/.secrets/qorechain/testnet-wallet.env`, outside the repo         | file permissions; never printed or committed                                                                                 |
| Session tokens                                            | client memory; server stores SHA-256 only                           | expiry                                                                                                                       |
| VAPID keys, SMTP credentials                              | `services/api` env, gitignored                                      | host access                                                                                                                  |

`tools/repo-audit` fails the gate if a phrase, private key, `.env` file or a path under `~/.secrets` reaches a tracked file.

## 6. Repository layout and quality gates

```
apps/web                Next.js app (landing, public pages, owner app, /design)
packages/core           sealing, keys, files, manifests, canonical JSON
packages/chain          native tx, windows, contracts, QoreX, indexer reads
packages/ui             design system components and Musubi
packages/send           seal to @name from anywhere: library, command line, embeddable button
services/api            Fastify API, drop, blobs, relay
services/indexer        chain follower
services/delivery-agent opt-in instant delivery
contracts               Foundry: MizuhikiRegistry, CapsuleVault, tests, deploy scripts
tests/e2e               Playwright, one isolated context per party
tests/testnet           live contract and chain tests with real signatures
tools                   repo audit, dev orchestration
```

- TypeScript 6.0 with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`. ESLint 9 with `typescript-eslint` strict-type-checked, Prettier 3. (TypeScript 7 is the newest release, but `typescript-eslint` supports `<6.1`; type-aware linting is worth more than the faster compiler.)
- Unit and integration tests: Vitest. Contracts: `forge test`. End to end: Playwright with Chromium, WebKit and a phone profile, console and page-error listeners failing any test with an error, QoreX through `@qorechain/qorex-wallet-mock` (signs for real on testnet) and the real QoreX extension for the final pass.
- `pnpm check` runs, in order: repo audit, format check, lint, typecheck, unit, contracts, integration (needs Postgres), end to end. A feature is not done until it passes.

## 7. Local environment

`pnpm dev` checks that PostgreSQL 17 answers, runs migrations, then starts the API, the indexer and the web app (and the delivery helper once provisioned) against QoreChain testnet, with contract addresses from `packages/chain/src/deployment.testnet.json`. No local chain: the product depends on the ML-DSA precompile and KEM registry, which only the real testnet has.

## 8. Decisions and reasons

| Decision                                                                        | Reason                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Next.js for the web app                                                         | Public pages and the landing must be fast on a phone with real social cards (server render of public data), while the owner app is client-only; one framework covers both.                                                                                                                                                                          |
| Fastify API as a separate long-running service                                  | WebSockets for the relay, streaming uploads and the indexer's `NOTIFY` feed do not fit serverless route handlers.                                                                                                                                                                                                                                   |
| PostgreSQL, no Redis                                                            | Relational data with transactions; `LISTEN/NOTIFY` covers the fan-out we need; one fewer moving part.                                                                                                                                                                                                                                               |
| Content-addressed filesystem blob store behind an interface                     | Content-blind by construction, deduplicates, simple to self-host; the interface keeps an object store swap local.                                                                                                                                                                                                                                   |
| One `eth_secp256k1` account per user                                            | Same 20 bytes on both lanes; verified live (spec section 10).                                                                                                                                                                                                                                                                                       |
| ML-DSA authorisation inside contracts, plus the window                          | A stolen classical key can neither open a window nor pass the in-contract check; anyone may relay. Verified with `CheckInProbe`.                                                                                                                                                                                                                    |
| Names, anchors and room records in one registry contract                        | Memos are not searchable and Handles are unavailable; one contract keeps the window scope small.                                                                                                                                                                                                                                                    |
| Manifest authenticity by signature, not on-chain anchoring per publish          | The signer's key is on chain, so a signature is as strong and costs nothing per publish; the name record ties the name to the address.                                                                                                                                                                                                              |
| Seller-device delivery by default, agent opt-in                                 | Keeps "Mizuhiki cannot read it" true unless the seller chooses otherwise, and says so.                                                                                                                                                                                                                                                              |
| CSS Modules over tokens, no utility framework                                   | The approved look is a hand-tuned sticker system; tokens map one to one to custom properties.                                                                                                                                                                                                                                                       |
| PBKDF2-SHA-256 600k for the vault                                               | Available in WebCrypto everywhere, no WASM; the OWASP 2023 figure for PBKDF2-SHA-256.                                                                                                                                                                                                                                                               |
| Browsers call QoreChain directly (REST, CometBFT RPC, EVM JSON-RPC)             | Every route the app uses answers with CORS headers, errors included (checked 2026-11-29), so no server of ours sits between a browser and the chain, and each visitor has the public hosts' per-address budget to themselves. Reads that answer 404 in normal use are asked another way: a transaction by a `tx.hash` search, an account over ABCI. |
| Keys, owners, rooms and capsules read on two nodes at one block                 | CometBFT `abci_query` at a pinned height on both public nodes, answers compared byte for byte (8k), so neither one node nor our server can swap a key. `possessionProven` must be true.                                                                                                                                                             |
| Sign-in limits per account, not per IP                                          | Several people behind one address must not lock each other out; one account is throttled on its own.                                                                                                                                                                                                                                                |
| Drop service checks only the envelope header, a stamp and a signature           | It cannot read content, so it limits abuse with size caps, a proof-of-work stamp bound to recipient + envelope hash + minute, per-recipient rate limits, and verifies an optional sender signature against the signer's key on chain.                                                                                                               |
| A signed sender is also a reader of what they send                              | Replies and forwards are sealed to the recipient and the sender, so "Sent" opens on any of the sender's devices without keeping a local copy.                                                                                                                                                                                                       |
| Inbox live updates by `LISTEN/NOTIFY` and a WebSocket that says "new"           | The socket authenticates with the session token as its first frame and never carries content, senders or amounts; the client refetches the metadata index.                                                                                                                                                                                          |
| Opened inbox items cached in IndexedDB, AES-GCM, key by HKDF from the seal seed | Search runs on the device over what was opened, reopening is instant, and the cache is unreadable without the unlocked account.                                                                                                                                                                                                                     |
| Sender signatures re-checked in the owner's browser                             | The server verified at drop time, but the owner's device checks again against QoreChain and against the sender named inside, so a lying server cannot fake "Verified".                                                                                                                                                                              |

## 8a. Rooms protocol (spec 5.10)

Read from `repos/qoreseal/packages/ts/src/group.ts` and `batch.ts` and `contracts/src/MizuhikiRegistry.sol`.

- **One AES-256 key per epoch, shared by the members** (`EpochKeyManager`, memory-only). Every membership change starts a new epoch whose key is sealed (QoreSeal hybrid) to the current members' cards. The admin making the change runs the manager in their browser with the members' recipients and the epoch history they hold.
- **On chain** (`MizuhikiRegistry`): `createRoom` and `rotateRoom` record, per epoch, `membershipHash` = SHA-256 of the canonical sorted member list with roles, and `distributionHash` = SHA-256 of the sealed epoch-key envelope; `setRole` records admins; `transferRoom` and `closeRoom` as named. `rotateRoom` requires `newEpoch = epoch + 1` and an admin, so two admins changing membership at once cannot both win: the loser gets `StaleEpoch`, refetches and retries.
- **Messages** are `PrivateBatchCodec` blobs (context `mzk:room:<id>`, batch index = sender's millisecond clock × 1000 + random, unique per sender). Because every member holds the epoch key, the AES layer proves only "a member wrote this". So every message carries, **inside** the encrypted payload, the author's QoreSign hybrid signature (kind `room`) over {roomId, epoch, body hash, sentAt}; readers verify it against the author's ML-DSA key read from chain, and the author must have been a member of that epoch. The server checks at upload that the poster is a current member but stores no author; a delete token's hash lets the author delete for everyone without the server recording authorship.
- **What the server knows:** room ids, member addresses and roles, epochs, and the order and size of sealed batches. It does not know names of rooms, message content, authors or attachments. Room name, photo and description travel as signed system messages inside the room.
- **History for new members is decided per admission:** "Share past messages" seals the older epoch keys the admitting admin holds (a list sealed to the newcomer only); "Only new messages" seals nothing. It cannot be undone, and the UI says so.
- **Keys survive devices without extra storage:** every distribution stays in the blob store, so any member rebuilds every epoch key they were a member of by opening those envelopes with their own keys, plus any shared-history envelope sealed to them. Admins share history from exactly what they hold.
- **Invites without an online admin:** a join request (invite link with a secret in the fragment, hashed on the server) waits in a queue. With approval on, an admin approves it; with approval off, the next admin client that opens the room admits it automatically. Either way the key is only ever sealed by an admin's browser.
- **Leaving:** a member can leave at once (the server stops serving them new batches); the key rotates the next time an admin's client is open, and a pill says so until then.
- **Auto-delete** sets an expiry on new batches only; it deletes ciphertext from storage, not copies members already opened.
- **Verify keys:** a short safety phrase derived from SHA-256 of the member's on-chain ML-DSA key and signed card, compared out of band.

- **Rate limits count accounts, not addresses.** Signed-in calls are limited per account (looked up from the real session), anonymous calls per IP, because people behind one network share an IP. Immutable ciphertext reads (`GET /blobs/:hash`) and public name lookups have their own higher limits, like static files. Found when three people on one machine hit the shared 300-a-minute budget.
- **An open room refreshes with one request** (`GET /rooms/:id/sync`: room, new batches, keys, join requests). One live socket per tab; bursts of events are folded into one refresh; blobs are cached per tab; the room list never reopens the room already on screen.
- **Someone who left or was removed** still gets the record of the epochs they belonged to (so their device can check who wrote what they saw), and nothing after.

## 8b. Shop protocol (spec 5.11)

Read from the spec (5.11, section 11 decisions 1 and 2), `research/gumroad/UX_SPEC.md`, `research/handson/gr-*`, `packages/core/src/memo.ts` and `services/indexer/src/indexer.ts`.

- **Product record (public, signed):** title, description, covers, price (token, amount in base units, pay-what-you-want minimum and suggestion), versions (extra amount, cap), limits, quantity, refund promise, receipt text, kind (file, course, report, bundle, call, commission, tip), booking hours or commission deposit, the delivery mode, and the hash of the sealed content. Signed with the owner's hybrid key (kind `product`) and checked by every buyer's browser against the owner's key on chain, like forms. Publishing alone does not show it on the page; a Shop section or product button does, and the editor says so.
- **Content:** a random 32-byte product key K encrypts the content page (pages of text, links and file cards) with AES-256-GCM; each file is sealed in pieces under its own key, whose facts live inside the content page. K is sealed to the owner (the private draft) and, only for "Instant delivery", to the delivery agent's key.
- **Orders bind the buyer's key:** the order request (lines, quantities, versions, slot, recipient, nonce) is hashed; the first 22 base64url characters are the order reference, and the payment memo is `mzk:ord:<ref>`. Whoever delivers recomputes the reference from the stored request, so a server that swapped the recipient key would be caught before anything is sealed. The total is computed by one shared function (`orderTotal`) in the buyer's browser, the server and the deliverer.
- **Recipients:** a Mizuhiki account's card (checked against the chain), or a buyer key made in the browser at checkout from a 12-word phrase (decision 2): passed as a recipient, never registered on chain, so buying costs no extra fee. "Send to another wallet" uses the gift recipient's card.
- **Delivery:** the deliverer reads the payment from QoreChain (not from our database alone): recipient is the seller, token and amount cover the total, memo carries the reference; then seals `{ref, keys: [K per product]}` to the recipient (purpose `mzk:order:<ref>`) and posts it. By default the seller's own device does this while the dashboard is open or on next open (decision 1); "Instant delivery" lets the agent (`services/delivery-agent`, its own account and key) do it at once, and that product page says the helper can read it.
- **Discount codes** are checked by the server (never a list in the browser) and re-checked by the deliverer; limits, version caps and booking slots are reserved by the server at order time and re-checked at delivery.
- **Commissions** take a deposit with reference `<ref>` and the rest with `<ref>-2` when the seller asks; content is delivered after the second payment. **Calls** reserve one slot per order. **Tips** deliver the seller's thank-you page.
- **Refunds** are a seller promise: the seller sends the money back from their wallet with memo `mzk:ord:<ref>-r`, and the server marks the order refunded only after reading that transfer on chain.
- **Reviews** are verified purchases: the buyer's device keeps a review secret whose hash is stored with the order.

## 8c. Passes protocol (spec 5.12)

Read from the spec (5.12, 5.8 "Add a reader", 5.6 auditor key, 5.10 Payroll), `research/access/UX_SPEC.md` (Bitwarden invite, accept, confirm with a fingerprint phrase; QuickBooks accountant invite and status; Google's per-person scope), `packages/core/src/account.ts` (scoped seal keys by index) and the manifest's `periodKeys`.

- **One key per pass, never shared:** a period pass gets its own scoped seal key, `deriveSealKeys(phrase, 2_000_000 + n)`, so two accountants with different scopes never hold the same key. The holder receives only that key's seed, sealed to their card (purpose `mzk:pass:<id>`).
- **New items:** the pass key is listed in the signed manifest's `periodKeys` with its window (from, until) and kinds (messages, payment notes, form answers, invoices). Every sender's browser (message drop, pay note, form answer) and the owner's own invoices add it as a reader when the item falls inside the window and kind. A revoked or expired pass leaves the manifest, so nothing new is sealed to it.
- **Older items:** the owner's device opens each item in scope with the owner's key and re-seals it to the pass key; the server keeps the re-sealed copies as the pass's items and says how many the pass covers. "Add a reader" on one inbox item does the same for that item.
- **Rooms, forms, products:** a room pass makes the holder a read-only member admitted with past messages (no send or file rights; removing them changes the room key); a form pass adds them as a form reader and re-seals earlier answers; a product pass seals the product key to them.
- **Handshake (Bitwarden):** the owner's signed invite states the boundary in plain words; the holder accepts with a signature from their own key; the owner confirms after comparing six safety words read from the holder's on-chain key, and only then is anything sealed. Statuses: Invited, Needs confirmation, Active, Expired, Revoked.
- **Honest limit, said at revoke:** a holder keeps what they already opened and keeps the key to items already sealed to it; revoking stops future items only.

## 8d. Spare key and recovery protocol (spec 5.13)

Read from the spec (5.13), `research/access/UX_SPEC.md` (1Password Emergency Kit and organizer-assisted recovery; Bitwarden invite, accept, confirm with a fingerprint phrase; Google's reminders), QoreX social recovery in `repos/qorechain-docs/docs/qorex/security-and-recovery.md` (ML-KEM-sealed 2-of-3 shares, 48-hour timelock, cancel alert; the relay stores only opaque envelopes), `packages/core/src/shares.ts` (audited `shamir-secret-sharing`, phrases split as BIP-39 entropy) and `apps/web/src/lib/sparekey.ts`.

- **Spare key page** (`/app/spare-key`): a ring over three checks (sheet saved, at least the threshold of contacts holding pieces, a recovery test passed). Re-downloading the sheet asks for the device passphrase first.
- **Contacts** (Bitwarden handshake): the owner's signed invite (kind `recovery`), the contact's signed acceptance, then the owner compares six safety words read from the contact's on-chain key. Only then does the owner's device split the phrase's entropy into one piece per confirmed contact (threshold t, default 2 of 3) and seal piece i to contact i (purpose `mzk:recovery:<version>`, the contact's address as bound context). Any change re-splits under a new version; the server keeps only the current version's envelopes.
- **Honest limit, said when removing:** the phrase itself cannot change, so a removed contact still holds their old piece; with t−1 other old pieces it rebuilds the phrase. The screen says so and points to moving to a new account if trust is gone.
- **Recovery** (two-sided, as QoreX): on a new device, `/recover` makes a fresh one-time seal key kept in this browser and opens a request for the @name; the request shows six words from that key. A contact opens "Help recover", compares the words with the owner by voice, and their device opens their piece and re-seals it to the one-time key. When t pieces are in, a 48-hour wait starts (`RECOVERY_DELAY_SECONDS`), the owner's dashboards show a banner with Cancel, and the server releases the sealed pieces to the requester (who proves the request's secret) only after the wait and only if not cancelled. The new device combines the pieces, checks the phrase derives the account's address, and imports it.
- **Test recovery:** the signed-in owner opens a test request; contacts answer the same way; no wait; the owner's device combines the pieces and compares them with its own phrase, then records "tested".
- **Offline recovery reader:** a random key printed as 24 words on its own sheet; its public half is listed in the signed page (with every kind and no end) so senders seal to it, and the owner's device re-seals older items to it on request. `/recover/offline` reads with it: the server seals a random challenge to the registered public key; opening it proves possession, which unlocks the list of the owner's items (metadata), opened on that device with the offline key.
- **Server sees:** who are contacts, request times and counts, opaque envelopes. A dishonest server could release pieces early, but still needs t contacts to have answered; it cannot read pieces or the phrase.

## 8e. Capsules protocol (spec 5.14)

Read from the spec (5.14), `contracts/src/CapsuleVault.sol` (deployed, `packages/chain` encoders), `research/access/UX_SPEC.md` (Google's stepper, waiting periods and warnings; Bitwarden's invite, accept, confirm, request, approve or reject; Apple's bounded access window) and the recovery protocol (8d) whose handshake and pieces this reuses.

- **Per-recipient scope, enforced by keys:** each recipient r gets a fresh seed S_r; their content (an optional message and files) is sealed to `sealKeysFromSeed(S_r)` under `mzk:capsule:<id>`. S_r is split into Shamir pieces (t of the n guardians) and piece (g, r) is sealed to guardian g. A recipient who gathers t pieces opens only their own content.
- **The plan** (signed record, kind `capsule`): id, owner, public label, mode and times, access window, guardians and threshold, recipients with their content envelope, every piece envelope, and whether sealed copies are deleted after the window. `planHash` = SHA-256 of the canonical plan body, written to `CapsuleVault` on create; any change re-signs the plan and calls `setGuardians` with the new hash.
- **Guardians** consent per capsule (Bitwarden): signed invite, signed acceptance, the owner compares six safety words; the capsule is armed on chain only when every guardian is confirmed.
- **Release** is the contract's stored status `Released` (never the `effectiveStatus` view: until it is finalised a check-in or cancel still wins). Anyone may call `finalize` once the time has come; guardians' and recipients' devices do so when they open the page. A guardian's device then checks: the plan's signature against the owner's key on chain, its hash against the chain's `planHash`, the stored status, and that the access window (`releasedAt + accessSeconds`) has not ended; only then does it open its pieces and re-seal each to its recipient's key from the chain. This runs on its own whenever a guardian has the dashboard open, and from a button.
- **Modes:** at a time (`releaseAt`); for family after a wait (a guardian signs `request` on chain; the owner sees Request pending with a countdown, Approve now = `releaseNow`, Reject keeps the guardian); if I go quiet (opens `quietSeconds` after the owner's last signed `checkIn`; the dashboard warns from the lead time before and offers Check in).
- **Owner controls:** cancel (chain), edit guardians or recipients (re-split, new plan, `setGuardians`), check in. Removed guardians' pieces stop fitting because the seeds are re-drawn; this differs from the spare key, where the phrase cannot change.
- **Honest limits shown to the owner:** t guardians who collude can open a capsule early; this is a threshold-and-wait lock, not a cryptographic time lock (QoreChain has none). Recipients need a Mizuhiki account.

## 8f. Settings and account (spec 5.17)

Read from the spec (5.17), `contracts/src/MizuhikiRegistry.sol` (commit, claimName, releaseName, setPrimaryName), `packages/chain/src/window.ts` (EVM access window), the account vault (`packages/core/src/vault.ts`), the Push API and VAPID (RFC 8030, RFC 8291, RFC 8292; `web-push` 3.6.7, chosen over the two-week-old 4.0.0), and the existing export, passes and spare-key code.

- **One page, `/app/settings`,** with sections: Profile (opens the page editor's profile, avatar and social links; page language is English by product rule), Names, Security, Notifications, Readers, Data, Legal, and the live QoreChain access window.
- **Names:** add a second name (commit, then `claimName`); make a name the page's address (`setPrimaryName`, then the page is re-signed with that name, so the old address answers "no longer points here"); release a name that is not the page's address (`releaseName`). Every step is an ML-DSA-authorised registry call; the list is read from the indexer and confirmed on chain.
- **Security:** change the device passphrase (re-wraps the vault), add a passkey, Lock now, forget this device, show the 24 words and re-download the spare-key sheet, both only after the passphrase is typed again.
- **Notifications:** Web Push with VAPID keys kept in the API's environment. A subscription is stored with per-type toggles (new items, payments, rooms, passes and capsules, recovery alarms, capsule check-in reminders). Messages carry only the kind ("Something new arrived"), never content; payloads are encrypted to the browser (RFC 8291). Dead subscriptions (404/410) are removed. The API sends on the same events the dashboards receive and runs an hourly check for "if I go quiet" capsules inside their warning time (read from CapsuleVault), at most one reminder a day. Email is not offered (Prateek's decision).
- **Readers:** default readers are passes with no end over every kind, created with the Passes handshake, so senders seal to them through the signed page; period passes are listed beside them.
- **Data:** export everything, opened on this device, into one zip (the page, inbox items with their files, invoices, form answers, rooms' messages, passes and capsules lists). Delete my page: the page is hidden and every stored envelope and blob of the account is removed after a 10-second Undo; what is on QoreChain stays and the screen says so.
- **Legal:** privacy, terms and how to report a page, written plainly from the threat model.

## 8g. File requests (spec 5.7, Dropbox's file requests)

Read from the spec (5.7), Dropbox's help pages (help.dropbox.com/share/create-file-request, /received-file-request, /manage-file-requests), the drop service (`services/api/src/routes/drop.ts`), the forms protocol (signed definitions, `formRefusal`) and the send path (`apps/web/src/lib/send.ts`).

- **A request is a signed public record** (kind `filerequest`): id, title, description, optional deadline (an instant, shown in the owner's time zone and the visitor's), whether late uploads are taken, a file naming rule, open or closed, version. The owner's device signs it with their ML-DSA key; the API keeps it only if the signature matches the key on chain, and every visitor's browser checks it again before showing the title. Close, reopen and edit are re-signed versions; delete is allowed only once closed (Dropbox's order).
- **Uploads use the existing drop path.** The visitor's browser seals one envelope (kind `filedrop`, ref `freq:<id>`) holding their optional name, a note and each file's key, with the pieces sealed in 4 MiB chunks, all to the owner's key read from QoreChain (and to the owner's period and offline readers, like any message). No account is needed. The drop service refuses drops for a closed request, or after the deadline unless late uploads are on; late ones are stored with a `late` mark the owner sees. Visitors never see each other's uploads: nothing about other uploads is served.
- **Naming rule** (Dropbox's "naming conventions"): applied on the sender's device before sealing, so the server never sees names: original name, "Uploader – file name", or "Date – file name".
- **Owner screens:** `/app/requests` (Make menu) with All, Open, Closed pills and columns Name, Created, Deadline, Uploads, Size (counts and sizes are what the server can see; names and contents are sealed). New request sheet, then the share step at once (copy link with a "Link copied" toast, QR, add to my page). A request's page lists its uploads opened on this device, with Save, Prove it existed, close, reopen, edit and delete. Uploads also arrive in the inbox as "File request" items.
- **Visitor page:** `/@name/request/<id>`: who is asking (name verified on chain), title, description, deadline, one drop zone, optional name, the same seal moment and receipt as every send; closed, past-deadline, unknown and damaged states each say what happened and that nothing was sent.
- **Page block:** a `fileRequest` block on the public page opens the request in place.

## 8h. Starter grant: test QOR at sign-up, no faucet

Read from the gas abstraction page (docs.qorechain.io/user-guide/gas-abstraction: only `uqor` is accepted, conversion
off), the testnet REST (`/cosmos/feegrant/v1beta1/...` is served: the fee-grant module is live), QoreSign's
`verifySiwq` (`packages/ts/src/siwq.ts`: with `requirePq: false` it still checks that the classical key controls the
address, then the ADR-36 signature), our sign-up funding step (`apps/web/src/onboarding/Onboarding.tsx`) and the
drop service's proof of work (`packages/core/src/pow.ts`).

- **Why a grant, not a fee grant.** A new account does not exist on chain until it receives tokens, so a fee grant
  cannot pay its first transaction, and it registers keys on the native lane before anything else. (Its name claim
  goes through the relay since 8j and costs the account nothing.) Gas abstraction accepts no other token. So the sponsor sends a small amount once.
- **Proof of control before any key is on chain.** The browser asks for a one-time challenge (the existing
  `/auth/challenge`), signs it with the new account's classical key, and adds a proof of work bound to the address
  and the challenge. The API checks it with `verifySiwq({ requirePq: false })`; the ML-DSA key cannot be checked yet
  because it is registered with the grant's money.
- **Who gets it.** An address that has never existed on chain, has no balance and has never had a grant (one row per
  address, enforced by the database). At most `STARTER_PER_IP_DAY` grants per network address a day and
  `STARTER_DAILY_CAP` in all. Testnet only: refused when the configured chain is not `qorechain-diana`.
- **The sponsor.** A dedicated testnet account (`SPONSOR_PHRASE`, git-ignored `.env.local`), keys registered so its
  sends carry the hybrid signature. Sends go one at a time in the API process so sequences never collide. Off when the
  phrase is unset.
- **Failing honestly.** Sponsor too low, cap reached, account already funded, or the network unreachable: the API says
  which, records nothing, and the funding step shows the faucet path as before, with that reason.
- **Screens.** The funding step asks for the grant by itself, says "Sending you 0.3 test QOR, free on the test
  network", links the transaction, and continues as the balance arrives.

## 8i. The Q-Day Drill record (Win plan W0.1)

Read from the SDK's message registry and codegen (`repos/qorechain-sdk/packages/ts/src/messages/qorechain.ts`,
`codegen/qorechain/pqc/v1/tx.ts`, `codegen/qorechain/abstractaccount/v1/tx.ts`, `wallet/authenticator.ts`), the
fest's drill rules (`~/qorechain/QORECHAIN_COMPETITION.md`) and two probes run on testnet before the drill changed.

- **The threat.** An attacker has the classical secp256k1 key of an account that registered ML-DSA-87 and ML-KEM-1024,
  holds QOR and fUSD and owns a page name. They do not have the post-quantum key.
- **What it tries** (`tests/testnet/src/qday-drill.live.ts`), in seven groups: moving value (QOR and fUSD sends, an
  authz grant, a fee allowance, a delegation, a governance vote and deposit on a live proposal read off the chain, an
  IBC transfer on a live open channel, a staking withdraw-address change and a reward withdrawal); keys and authority
  (register, rotate and migrate the ML-DSA-87 key, replace and remove the sealing key, EIP-7702 consent, linking a
  spending key with its own rule, closing the window); the EVM lane (opening a window, a QOR send, an fUSD approval,
  an EIP-7702 set-code transaction, forged calls to all three contracts, and a legacy transaction with no chain id,
  sent through the JSON-RPC and wrapped as a native transaction, with and without its chain id); other sign modes (the
  same send signed in Amino JSON, Textual, EIP-191 and with the EIP-712 Web3 extension); a two-signer transaction with
  the owner second (SIGN_MODE_DIRECT, and as an auxiliary SIGN_MODE_DIRECT_AUX signer); and the smart-account lane
  (`MsgExecuteCosmos` and `MsgExecuteEVM` signed with the stolen key as if it were a linked secp256k1 key, relayed by
  the thief's own account); plus Mizuhiki's own sign-in and relay.
- **How it sends.** Every native-lane attempt is signed with the stolen key, classical-only and again with a forged
  ML-DSA-87 signature, and broadcast without a dry run with a 0.3 QOR fee, as a thief burning the balance would. The
  set runs while the owner is idle and again while the owner uses the relay (8j). 136 attempts, 68 in each phase.
- **Which modes the chain accepts, read from source and then settled on the chain.** The SDK's auth/tx config enables
  SIGN_MODE_DIRECT, DIRECT_AUX and LEGACY_AMINO_JSON and, because a bank keeper is wired, TEXTUAL (cosmos-sdk v0.53.8
  `x/auth/tx/config.go`, `config/config.go`); QoreChain adds no custom handler. The EIP-712 extension
  (`ExtensionOptionsWeb3Tx`, cosmos/evm v0.6.3 `proto/cosmos/evm/eip712/v1/web3.proto`) is registered by cosmos/evm's
  own `eip712.RegisterInterfaces`, which QoreChain's `app.go` never calls: the chain answers `unable to resolve type
URL` (`sdk/2`) for anyone. The post-quantum ante decorators sit before the SDK's signature check
  (`app/ante.go`), so the thief's attempts in every mode meet the post-quantum rule first. The public repository
  carries only stubs of those decorators (`x/pqc/ante_hybrid_stub.go`, build tag `!full`), so the order and the
  per-signer rule are read from `ante.go` and the `pqc-verify-once-per-signer` and `pqc-hybrid-single-extension`
  protocol features, and confirmed by the controls below, not by reading their code.
- **Controls, so a refusal is never read as "the transaction was wrong".** The Amino sign bytes were checked byte for
  byte against the chain's own Go handler (`cosmossdk.io/x/tx@v0.14.0`, same transaction): identical. The Textual
  bytes come from the chain's own `POST /qorechain/pqc/v1/textual_sign_doc`. Five controls then send the same
  constructions with what the thief lacks: Textual with the owner's own ML-DSA-87 layer is accepted (a real
  transaction, read back by `pnpm verify`); Amino with it is refused as a signature failure (the SDK hides the
  cause behind one sentence; its Amino handler refuses a body with extension options, shown by running that handler
  on the same body), and EIP-191 with it is refused as `unsupported sign mode SIGN_MODE_EIP_191`; the EIP-712
  extension is refused for an account with no post-quantum key at all; and with the owner first and its own valid
  signature, the co-signer second is refused, so every signer is checked on its own. The legacy transaction wrapped
  as a native transaction is the route the JSON-RPC filter does not cover (QSR-2026-0052): without a chain id it is
  refused for that reason (`sdk/28`); with its chain id it reaches the post-quantum window check (`pqc/26`), which
  shows the wrapping itself is valid.
- **Why each attempt stopped.** Every row carries the chain's own words, its codespace and code where it gives one
  (`pqc/20` signature required, `pqc/21` signature does not verify, `pqc/234` key changes need the signature,
  `pqc/26` no EVM window, `sdk/28`, `sdk/2`), and a class from a fixed list (`classify`). A refusal in words nobody
  has classified fails the run, so an outage or a refusal for another reason cannot pass as a post-quantum one. The
  totals say how many each rule stopped: 110 by the post-quantum rule itself; 14 by Mizuhiki's own relay, sign-in and
  contracts; 4 by the smart-account lane's key rule; 8 by chain rules that refuse the route for everyone and are
  recorded as such, not as post-quantum refusals (the EIP-712 extension, and a transaction with no chain id).
  A keyless first signer is refused first with `pqc/8` (no classical fallback); the multi-signer rows therefore use a
  co-signer with its own registered key, so that its valid signature passes for itself and the owner's slot is the one
  tested. One extension can carry only one ML-DSA-87 signature, so a legitimate two-signer transaction between two
  keyed accounts cannot be built; the control shows the checker still judges both.
- **What it measures.** The owner's QOR balance before and after each attempt (any fee the thief makes the owner pay)
  and over both phases (equal at the start and after the last attempt), the contract's own error name for any call
  that reached a contract (the call replayed with `eth_call` at the block before it, decoded against our ABIs), and
  eighteen checks of the account afterwards: keys, QOR and fUSD at the thief's address, authz grants, fee allowances,
  delegations, linked keys, code at the EVM address, the fUSD allowance, that fUSD offers no off-chain approval
  (a `permit` call is refused), the owner's fUSD, the page name and the window.
- **The record.** `apps/web/public/evidence/qday-drill.json`, committed and served at `/evidence/qday-drill.json`. The
  proof page imports it at build time and reads every listed contract call back from the chain in the visitor's
  browser, so the page cannot show a result the record does not hold.
- **Exit code.** Non-zero if any attempt goes through, any check or control fails, any refusal is unclassified, or the
  owner paid any fee to the thief in any phase. Since W3.5 (8j) the second phase is the owner using the relay rather
  than an owner window.

## 8j. The relay: no EVM window on a user's account (Win plan W3.5)

**Since W7.1 (8s):** the relay and an owner's own send no longer use any EVM window: each action is a
`MsgCrossVMCall` inside a hybrid-signed native transaction, which the explorer reads as quantum-safe, and the browser
checks that transaction on both nodes. Everything below about what the relay accepts, its limits and its queue still
holds; the window upkeep, the EVM receipt and the window opened for an own send are what changed.

Read from our contracts (`contracts/src/*.sol`: no function reads `msg.sender` or `tx.origin`; every owner, actor and
guardian action carries an ML-DSA-87 signature checked through `pqcVerify`, over a digest binding domain, chain,
contract, signer, nonce and action; `commit` binds a secret only its maker knows), the EVM window rules
(`repos/qorechain-sdk/packages/ts/src/pqc/evm-window.ts`, `@qorechain/evm` constants: at most 17,280 blocks, 1,000
transactions and 16 targets), the smart-account messages (`codegen/qorechain/abstractaccount/v1/tx.ts`,
`abstractaccount.ts`, `qorechain-core/x/abstractaccount/types`) and probes on testnet (2026-11-29).

- **Why.** The drill (8i) showed one cost left: while an owner had an EVM window open, a thief with the classical key
  could make the owner pay for reverted calls. The cure is to open no window on a user's account. Since the
  contracts check the signature and never the sender, any account may send an owner's signed call.
- **Smart-account lane, tested and not used.** A treasury account can link an ed25519 key with only the `evm`
  permission (`MsgRegisterAuthenticator`, at most 30 days: 31 was refused, `authenticator TTL ... exceeds maximum
720h`) and a separate relayer can submit `MsgExecuteEVM` for it with no window open (probe tx `DC77099C…`, anchor
  recorded). Two findings ruled it out: the call's logs are not served by `eth_getLogs` on either testnet node (none
  for our contracts across 25 blocks around it), and our indexer and proof page read exactly those logs; and the
  spending rule sent with the link was not attached to the key (`hasSpendRule: false`). The transaction must also
  provision at least the signed gas limit (`provisions 464794 gas for the call, less than the signed gas_limit`).
- **The design.** A dedicated relay account (`RELAY_PHRASE`, git-ignored `services/api/.env.local`, keys registered,
  provisioned by `pnpm --filter @mizuhiki/api relay:provision`) holds the only EVM window, scoped to our three
  contracts, up to 200 actions and about 6 hours, reopened when it has under one action or 60 blocks left. The browser
  signs each action with the owner's ML-DSA-87 key as before and posts the calldata to `POST /relay`; the API sends it
  from the relay's window and pays the gas. Relayed calls are ordinary EVM transactions, so their logs reach the
  indexer (checked: relayed anchor `0x6cd95bf2…` is returned by `eth_getLogs`).
- **What the relay accepts** (`packages/chain/src/relay.ts`, `services/api/src/routes/relay.ts`). A signed-in session
  (SIWQ, which needs the account's registered ML-DSA-87 key). A call to one of our three contracts, decoded against
  the contract it is addressed to, naming one of the product's own write functions, in canonical ABI encoding. For a
  signed call, the signer named in the call must be the session's own account. The call must succeed in simulation
  from the relay's address and fit under 2,000,000 gas: a call the contract would refuse is answered with the
  contract's error and never sent.
- **Limits, by class** (`relayClassOf`). "protect": an owner's capsule safety actions (check in, refuse a release,
  cancel, release now), on a budget of their own (50 a day per account, 300 per network address, 3,000 overall), with
  5 of the queue's places kept for them and sent down to a lower relay balance than anything else. A check-in is
  relayed only for an owner with an "if I go quiet" capsule armed on chain (the API's capsule rows, each read back
  from the vault), and not again within an hour (the vault's shortest quiet time is a day); the others revert
  unless a capsule is in the state they change. Each owner's first 10 safety actions a day are guaranteed: the overall
  and network caps apply only beyond them, so others using those caps up cannot block an owner's check-in or refusal
  (capsule churn, create then cancel, still costs the ordinary budget for every create). "unsigned": a name commitment and finalising a capsule, which always pass
  simulation, on their own small budget (20 a day per account, 1,000 overall). "signed": everything else (100 a day
  per account, 300 per network address, 5,000 overall). Counted and recorded inside one database transaction under
  an advisory lock, so calls arriving together cannot pass a limit together (tested: twelve at once, two admitted).
  30 requests a minute per signed-in account. One signed call per signer and contract in flight at a time (the next
  needs the contract nonce this one uses), and at most 25 calls queued, beyond which the relay answers that it is busy;
  a place is taken at the check itself, so a burst cannot pass it together.
- **Sending.** One at a time per relay account: an in-process queue, and a Postgres advisory lock held while the
  window is checked and the transaction signed and broadcast, so a second process on the same database cannot
  interleave. Inside it: the balance checked, the window kept open, the call simulated again on a node that has the
  last receipt's block, the transaction signed locally so its hash is known before it is broadcast, then broadcast
  once, with no automatic retry (a retry of a transaction the node took would come back as "already known"). After a
  broadcast error the hash is looked up: only a definite refusal with the transaction nowhere to be found is
  answered "nothing was sent"; anything else hands the caller the hash to watch. The API answers as soon as the node
  has the transaction, and the queue waits for the receipt (up to 60 s) before the next send. Accepted requests are logged
  (`relay_log`: account, signer, contract, function, class, a keyed hash of the network address, status, transaction)
  and the log is kept 30 days; refused requests are not stored. Errors are logged without calldata.
- **The browser checks the chain, not the relay's word.** `relaySubmit` waits for the receipt on QoreChain's EVM
  endpoint itself and checks that the transaction calls this contract with exactly this calldata and succeeded. A
  relay that answers with another transaction is refused (tested with a lying relay). If the call reverted and the
  signer's contract nonce moved, the signed step can no longer be used (it was sent another way, or another of the
  owner's steps went first), and the owner is told exactly that, with the outcome left to the screen that reads it. A request with no answer is reported as "may still go through", never as "nothing was
  sent". A refused session is replaced once, then the request is asked again. A refusal is believed only when the
  contract agrees: if the relay says the contract refuses but the browser's own simulation passes, the owner is told
  so and offered to send it themselves.
- **Sending it yourself, only on a yes.** Whenever the relay does not deliver (this copy runs none; it is busy, low
  on test QOR or at a limit; it gave no answer, an unconfirmed or failed send, or a transaction that is not this
  step; it gave a refusal, or a relayed step failed on chain, that the contract does not back when the browser asks
  it), and for a capsule owner's safety actions any reason except the relay's two final answers to a check-in
  (nothing to protect, or one within the hour), the app asks the owner (`OwnSendConsent`), stating the reason, the cost (up to about 0.2 test QOR each
  time, usually about 0.1) and the risk: a window for that one step (one transaction, that contract, one action's
  fee, about two minutes), during which a classical key alone could use that transaction first. Sending the same
  signed step again is safe even when the relay's copy may still land: the contract's nonce lets one copy take
  effect. On a yes, `sendOwnOnce` first asks the contract whether it would accept the step (a refused step opens no
  window), then opens the window, sends, and closes whatever is left (a used window reads as closed). With no
  question set up (scripts), or on a no, nothing is sent. Every other answer stands: a contract refusal the browser
  confirms, another account's action, a call the relay does not carry, or a relayed step that failed on chain.
- **Windows left by the old app.** When an account unlocks on a copy that runs a relay, a window still open from
  before the relay is closed with the owner's post-quantum key (`OldWindowCloser`). Settings shows any window still
  open, with a button to close it.
- **Proxy trust.** `X-Forwarded-For` is believed only for `TRUST_PROXY_HOPS` hops and only when the connection comes
  from a known proxy address (`TRUST_PROXY_FROM`, default loopback, where the tunnel runs), so a direct connection
  cannot claim another network address (`services/api/src/lib/proxy.ts`).
- **What a relay can and cannot do.** It cannot change or invent an action: the contract checks the owner's signature
  over the exact action. It can refuse or delay one (the owner can then send it themselves, on a yes). A signed step it
  withholds stays valid until the owner's next action on that contract uses its nonce; a deadline inside the signed
  action would end that, which needs a contract change (noted for W3.3). A stolen relay key can only spend the relay's
  own test QOR. One API process sends for one relay account; a second process on another database, or the
  integration tests, need their own (the tests use a persona of their own).
- **Screens.** Sign-up loses its "Allow on-chain actions" step and proofs lose "Opening a signing window"; sign-up
  now costs an account about 0.06 test QOR, its two key registrations. Settings → On-chain actions says how actions
  are sent, today's count against the limit and the relay's address, or that this copy runs no relay.
- **Scripts and tests** without a relay configured send from the signer's own session window, so contract tests and
  fixtures run without the API.

## 8k. No server of ours in the trust path (Win plan W3.1)

Read from `packages/chain/src/recipients.ts`, `registry.ts`, `rooms.ts`, `capsules.ts` and every caller in
`apps/web/src`; the PQC module's query service (`repos/qorechain-sdk/proto/qorechain/pqc/v1/query.proto`); the
contracts' storage layout (`forge inspect`, kept in `contracts/storage-layout.json`); QoreChain's endpoint docs
(`docs/getting-started/connecting-to-testnet.md`) and testnet manifest; and probes of the public endpoints
(2026-11-29). An independent review of the first version found that one lying node could still decide a name's owner
(it reported a block from before the registry existed, the honest node failed to answer there and was dropped); this
design is the rewrite that closes it.

- **What decides a recipient.** Who owns a name (`ownerOfName` and `cardHashOf` in MizuhikiRegistry), the owner's
  ML-DSA-87 key and its proof of possession (`/qorechain.pqc.v1.Query/Account`), and the owner's ML-KEM-1024 key
  (`/qorechain.pqc.v1.Query/KEMKey`). Also, for rooms and capsules: a room's owner, epoch and membership hash and a
  member's role (registry storage), and a capsule's stored status, plan hash, guardians and the owner's last check-in
  (vault storage), which decide who a room key is sealed to and whether a guardian hands pieces over. The card and
  the page come from our API, but each is checked in the browser against these.
- **Which nodes.** CometBFT RPC on `rpc-testnet.qore.host` and `rpc-testnet-2.qore.host`. Their `/status` shows the
  second is always node `465fb632…` ("rpc2-ovh") and the first answers from other machines (seen as "rpc0-ovh" in
  every probe but one, which answered as "rpc0-aws"); all hosts sit behind the same Cloudflare addresses.
  They are not the documented endpoints (the docs and manifest name `rpc-testnet` only), and both are run by
  QoreChain: this guards against one node being wrong, behind or tampered with, and takes our server out of the
  path; it does not guard against QoreChain itself. The EVM endpoints were not used for this: `evm-testnet` and
  `evm-testnet-2` report the same peers and heights, so that they are different machines is NOT VERIFIED.
- **One block, the same chain.** Both nodes' `/status` heads must be within 5 blocks of each other (measured: 0 to 1
  apart); the lower one is the height every answer is read at; both nodes must report the same block hash there
  (`/blockchain`). A node that claims an old or a future head is refused, never used to pin the other.
- **The reads.** `abci_query` at the pinned `height`, for the
  two PQC queries and for contract storage (`/cosmos.evm.vm.v1.Query/Storage`; `EthCall` is not served over ABCI, and
  `x-cosmos-block-height` on REST fails the CORS preflight). Every answer must be byte for byte the same on both nodes
  and report the pinned height. Contract slots and packed offsets come from the Solidity layout
  (`test/layout.test.ts` pins them to `contracts/storage-layout.json`); a capsule's "opens at" is computed from its
  stored fields exactly as `CapsuleVault.opensAt` does. The two PQC answers are decoded by a small reader checked
  against the SDK's own codec, so pages do not load the whole SDK.
- **Few requests.** Every read made in the same moment goes to each node in one JSON-RPC batch POST (at most 10 calls, the most the nodes accept;
  both nodes accept the CORS preflight for `POST` with `content-type`), and the same question at the same block is
  asked once. One request per read was tried first: a guardian's screen sent hundreds at once and the public
  endpoints began answering without CORS headers, which a browser reports as a failed request. CometBFT answers a
  batch of one with a bare object, not a list of one; both are read.
- **Inside the public hosts' limit.** QoreChain's testnet hosts accept 1,200 requests per 60 seconds from one address
  and then block it for 60 seconds (docs.qorechain.io, Networks, "Limits on the public endpoints"); the block answers
  429 without CORS headers. Each program paces itself to at most 240 requests a minute per node in bursts of 60
  (`NODE_BUDGET`), leaves a node alone until a 429's `retry-after` ends, remembers capsules both nodes agreed are
  released or cancelled (final in `CapsuleVault`), lets capsule screens and the hand-over pass's first scan reuse a
  live capsule's two-node read for up to 15 s (never after this program wrote, never a one-node read; opening a
  capsule and every server-side check read afresh), reads a capsule in two round trips, and turns a burst of capsule
  events into one reload. Lists and the hand-over pass's scan read only a capsule's status (`readCapsuleStatus`: the
  record's first three words, and the check-in for a live "if I go quiet" capsule); reads of one capsule asked for at
  the same moment share one trip; and a browser keeps finished capsules (two-node reads only) in its own storage, so a
  reload does not read them again. Those kept entries are not authenticated, so they only ever spare a screen or a
  scan a read: handing pieces over, opening a capsule, and the pass's decision to stop watching one always use what
  both nodes said in that page's own session. An entry is used only if its whole shape checks, under a key naming the
  network, the vault and the format. Measured on a test guardian with 29 capsules, idle for a minute: 134 requests to
  both nodes together, with the per-tab limit at 480. A REST
  refusal (429, 403) or outage is a failure, never read as "no account" or a balance of 0. Browsers call REST, RPC
  and EVM JSON-RPC directly, so each visitor has their own budget; our server's own reads (sign-in checks, the
  contract relay) share this Mac's one budget, which caps how many relayed actions per minute the hosted demo can
  carry. Tests that run many browsers from one machine share one budget too.
- **Proven equal to the contracts' own answers.** `services/api/test/integration/twonodes.test.ts` reads real names,
  rooms, roles, capsules, check-ins and keys from the contracts' events on testnet and checks every storage-derived
  value against the view functions (`resolve`, `rooms`, `roleOf`, `capsule`, `opensAt`, `lastCheckIn`) and the
  `pqcKeyStatus` precompile and REST KEM registry.
- **The chain's clock.** Capsule windows and a guardian's hand-over use the time of the agreed block (`/blockchain`
  reports it with the hash, and both nodes must report the same), never one node's word (`chainNow`); a live test
  checks it equals that block's EVM timestamp.
- **Lists that come from our server are proved before anything is sealed to them.** A room's member list must hash
  to the membership hash QoreChain holds for the current epoch before the new room key is sealed to it
  (`changeMembers`). That list is everyone the current key was sealed to: every active member plus anyone who left
  during this epoch (`epochMembers`); the room screen's own chain check uses the same list. An admin device's
  automatic key change that fails waits 30 s before trying again. Every capsule guardian and every recovery contact must have the owner's own signed invite
  naming them and their signed acceptance, checked against their ML-DSA-87 key on chain (`proveGuardians`,
  `proveContacts`); a server that adds or swaps a person is refused with nothing sealed.
- **Names next to addresses.** Every @name shown for an address (inbox senders and recipients, chat authors, member
  lists, join requests, guardians, contacts) is our server's suggestion until QoreChain confirms
  `ownerOfName[keccak256(name)]` is that address (`holdsName`, both nodes, one block, never on one node). Otherwise the
  short address is shown. An inbox sender counts as verified only if the signature is from the very address shown.
- **Notes on QoreChain.** Facts our server must not hide or roll back are written as notes (`packages/chain notes.ts`):
  AnchorBook entries by their author's own ML-DSA-87 key, under a fingerprint of the author, a scope and an entry
  number, the 32-byte value in the entry's `kind`. Readers read an author's entries in order on both nodes at one block.
  Notes hold the page floor, guardian and contact removals (written before the server keeps the new set), and for a
  room: its approval switch with the history choice, revoked invite links, removals and blocks (by an admin), unblocks,
  a person's own leaving, and members' rights.
- **Who may join a room.** An invite link's seed also derives an ML-DSA-87 key; the inviter signs a record naming its
  public half. A join request is signed by the person asking and, over the same bytes, by the link key; a member's
  suggestion is signed by that member (`packages/core roomjoin.ts`). An admin's device lists, approves or lets in only
  requests it has proved (`provenRequests`): the member list matches the on-chain membership hash; the inviter or
  suggester is a current member who is owner or admin on QoreChain (`roleOf`) or holds "add" by rights changes an
  on-chain admin signed; every signature checks against keys on chain; the link is not revoked by a note from an on-chain admin or its own creator; the person is not blocked
  by an admin's note; and the proof is newer than their last removal, block or leave (notes, by block time) and than
  their last departure in the signed stream, and not dated ahead of QoreChain's clock. Rights come from an on-chain
  admin's newest rights note, else from rights changes an on-chain admin signed. While any room line's author key
  could not be read ("unchecked", retried), nothing is proved. A demoted admin's notes stop counting: approval then
  follows the remaining admins' newest note, or needs approval when there is none. Removal and block notes are written
  before the key changes (a failure stops the change before anything moved). At most the 50 oldest requests are
  checked per run, authors' notes read in parallel. Letting
  people in without asking needs QoreChain's newest approval note (by an on-chain admin) and the signed setting both to
  say so, the link unexpired by QoreChain's clock, and the history choice from that same note; a room with no note waits for an
  admin. Saving settings writes a note when the switch or history choice differs from the newest note of every
  on-chain admin, the member list checked against the chain first. Use limits stay the server's to enforce. Links made before this have no record and are
  refused at join.
- **Guardians and recovery contacts.** Confirming or removing someone is the owner's signed decision: a new version of
  a guardian or contact set listing each person with the hashes of their invite and acceptance
  (`packages/core peoplesets.ts`). The owner's device seals pieces only to exactly the newest set it has seen, each
  person's two signatures checked again. Every removal is also a note holding the new set's version, written once the server has the set; a set
  older than that note or than one this device has seen counts as empty at that version, so nobody is confirmed until
  the owner checks their words again (a rolled-back list gains nothing, on any device). People the server marks
  confirmed but who are not in the set show as "check their words".
- **Payments that release something.** A shop delivery hands over product keys only after reading the payment on
  both nodes (`committedTx`: identical bytes, height and result, the bytes hashed to the id, the same block on both),
  decoded here with the cosmjs-types codec.
- **Pages a sender may seal by.** Revoking a pass, or turning off the offline reader, records a floor on QoreChain: an
  AnchorBook entry under a fingerprint of the owner and an entry number, its `kind` the page version published without
  that reader (`pagefloor.ts`). Senders check the floor on every send (a page kept from before is fetched again) and
  refuse a signed page older than it, so a served old page cannot add back a revoked reader. A served old page can
  still show older text, prices or links the owner has since changed; payments always go to the page owner's address.
- **Proof certificates.** Anchors are read from AnchorBook's and the first registry's storage on both nodes at one block
  (`readAnchors`, `readAnchorBy`); a live test checks them against both contracts' own `anchorOf` for real anchors.
  Only the transaction link shown beside an anchor comes from one EVM node.
- **Answers that are not answers.** A node's batch answer that is not an answer object (null, a number) counts as
  unanswered and refuses; a head with no readable time refuses; every read settles within 30 s, waiting included; a read
  that gave up while waiting is not sent; at most 1,200 reads wait for one node in one program, and congestion is
  reported as busy, never as a node down or lying. API routes that read QoreChain before answering are limited to 30 a
  minute per account. A block number from a write is believed only within 5 blocks of the nodes' heads.
- **Disagreement refuses.** Different answers, a node far behind or ahead, different block hashes, or a node that
  answered its head but then failed a query: nothing is sealed or uploaded, and the person is told QoreChain's two
  public nodes gave different answers, with a "Check again". A node that misbehaves is never treated as "down".
- **One node down.** Only a node that cannot be reached at all (a network error, a timeout, an error page from the
  proxy) counts as down. Then nothing is read until the person says yes in "Only one QoreChain node answered"; a yes
  holds ten minutes in that tab, the answering node's latest block must be under 15 minutes old by the device's
  clock, and a message's receipt says it was checked on one node. A yes is for that missing node only. Work nobody
  is watching (a guardian's background hand-over pass) never uses one node and never asks; it waits for the next run.
  The API process goes on with one node and logs a warning: its reads guard its own rules, and people's browsers
  check for themselves. The delivery helper, which seals products to buyers, never uses one node. Server rendering of
  titles and previews never uses one node.
- **Read after write.** After a transaction this program saw mined, reads wait (up to about 10 s, once) until both
  nodes have its block, so a name just claimed does not read as free in the next moment. The block number comes from
  one EVM node's receipt, so it is believed only near the two nodes' own heads.
- **What the person sees.** A message's receipt: "Keys checked: On both QoreChain nodes at block N, read by this browser" (or
  "On one QoreChain node at block N, read by this browser: the other did not answer and you chose to go on"). The
  public page, forms and file requests show "QoreChain's nodes disagree about @name" with a retry; the inbox shows
  "Not checked yet" and invoices "could not be checked just now", never a forgery, when the nodes cannot be asked.
- **Tests.** Unit: two fake nodes in every state (agree, disagree, a lying head, a fork, a node that answers its head
  but fails a query, a node answering garbage, one down with a yes or a no, a stale single node, both down, read after
  write), the protobuf reader against the SDK codec, the layout pin. Integration: the live cross-check above.
  End-to-end: node 2 made to lie in the browser about the signing key, the owner, the sealing key and the chain head;
  node 2 down with "Wait" and with "Go on with one node".

## 8l. Contracts, second release: deadlines, a timed reservation, owner-bound ids (Win plan W3.3)

Read from the four contracts and their tests, QoreChain's precompile docs (`docs/developer-guide/evm-precompiles.md`,
`build-before-qday/workshop-2`), the EVM module's query service (checked on testnet: `/cosmos.evm.vm.v1.Query/Code`
answers the same bytes on both nodes, equal to `eth_getCode`), QoreSign's signing functions, and the strongest
rival's contract suite (Ava: fuzz, ten invariants, shared vectors, four real-signature tests). An independent review
of the first draft found one high, two medium and eight low or informational issues; every one is handled below or
in "What stays".

- **A deadline in every signed action.** `PqAuth` signs `keccak256(DOMAIN_V2, chainid, contract, signer, nonce,
deadline, actionHash)`. A call after its deadline is refused (`Expired`), and so is one whose deadline is more than
  an hour ahead of the block (`DeadlineTooFar`). The app signs for ten minutes of chain time, with the time and the
  action counter read on both nodes at one block (8k), never one node's word. So a step a relay holds back dies on
  its own; before, it stayed usable until the owner's next action on that contract used its nonce, and could then be
  landed in place of a newer one (a held "release now" instead of the owner's later "cancel").
- **The signed bytes say what they are.** The key signs `"Mizuhiki signed action v2\n"` followed by the digest, not
  a bare 32 bytes, so no tool that signs raw bytes with that key can be led into signing a Mizuhiki action, and a
  Mizuhiki signature cannot pass for another protocol's message. Signatures must be exactly 4,627 bytes and keys
  2,592 (FIPS 204, ML-DSA-87).
- **One copy only, even when the owner sends it.** `sendSigned` (packages/chain/src/submit.ts) signs and hands the call
  to the relay; if the owner is asked to send it themselves, the own copy is signed again with a fresh deadline for the
  same action counter, and refused if the counter has moved (the first copy, or another step, already went through).
- **Name reservations last two minutes, and are made the moment a name is chosen.** A reveal needs a reservation
  between two minutes and a day old (`MIN_COMMIT_AGE`, `MAX_COMMIT_AGE`, chain time). The case it is for: a relay that
  holds a claim back learns the name; to claim it for itself it must reserve afresh and wait two minutes, while the
  owner's reservation is already usable. The browser gives the relay 15 seconds (answer and receipt) for a name claim,
  then asks the owner to send it themselves, which leaves them about a minute and a half to say yes. Sign-up reserves
  the name when it is chosen, through the relay without a session (the relay takes only `commit` that way, ten a day
  per network), so the two minutes pass while the person goes through the rest; only the fastest sign-up waits, with
  a countdown. Whether a name is free is read from the registry in the browser, on both nodes (apps/web/src/lib/names.ts),
  so Mizuhiki's server never sees a name before it is reserved.
  - _Considered and not adopted:_ letting an older reservation win over a claim already made (the reviewer's first
    suggestion). It removes the time pressure, but anyone holding rolling reservations of popular names could then take
    a name from a new user after they claimed it and began sharing it, which is worse than plain squatting. First claim
    wins; the reservation age is what protects it.
- **Room and capsule ids start with their creator's address** (`BadId` otherwise), so nobody who learns an id before
  it is on chain (the relay sending the create, anyone watching the mempool, the server holding a capsule's guardian
  invites) can create one under it first. A room's app id is the creator's address and 10 random bytes; its on-chain
  id is the address and 12 bytes of SHA-256 of the app id. Anyone holding an id learns who created it, which members
  and guardians are shown anyway.
- **Capsules fail closed.** If QoreChain's post-quantum precompiles stopped answering, owners could not sign the
  check-in or cancel that would stop a release. So `finalize` probes both (with at least 120,000 gas left, so nobody can
  fake silence by starving the probe; checked on testnet at the floor) and on silence records the outage and releases
  nothing; anyone may also record one with `noteOutage`, and the owner's app does when a check-in fails that way. Once
  the precompiles answer again nothing opens until a day after the last outage recorded, and `opensAt` says so, so the
  owner's screen shows how long they have. Finalising and recording an outage are safety actions to the relay. A plan carrying another
  mode's time is refused, so what is signed, stored and logged is one plan. Replacing guardians ends a pending request
  from a guardian who is no longer one. A room is handed over only to an account that has a post-quantum key.
- **The relay's check-in answers are checked.** "You checked in within the hour" is believed only when both nodes show
  it; "not needed" never is (the app checks in only for an owner it has seen holding an armed "if I go quiet" capsule).
  Otherwise the owner is offered to send the check-in themselves. Before, a relay saying either to every check-in could
  have kept an owner's quiet clock from ever restarting.
- **The move.** All three contracts were deployed again (`tests/testnet/src/deploy-v2.ts`, which checks each one's code
  on both nodes against this build before recording it). The first release stays in the deployment record as `v1`:
  proof anchors made in its AnchorBook are still read, and notes written there count up to `v1.until`, the block at
  which the product moved; a v1 note from a later block is ignored, so an old open tab or a held-back write cannot
  change what counts. Its names, rooms and capsules were test data and were made again (`cutover-v2.ts`). The relay
  refuses calls to the old addresses (they are not in `CONTRACTS`).
- **Checkable by anyone.** `pnpm --filter @mizuhiki/testnet verify:contracts` builds the contracts and compares them
  with the code on both nodes; the proof page does the same comparison against the recorded build in the visitor's
  browser.
- **What stays.** One action counter per account per contract, shared by all of an owner's capsules: within a step's
  ten minutes a relay holding two steps signed for the same counter chooses which lands. A guardian may ask again right
  after a refusal (the owner's remedy is removing them, which now also ends their request). An owner whose reveal is
  held back and who does not answer the question within about a minute and a half can lose the name to the relay; the
  claim is public and the relay's reservation visibly younger. QoreChain's precompile code is not public; it was
  exercised on testnet with real keys, not read.

### Tests (contracts/test)

- Unit tests for every function and refusal, and `Authority.t.sol`: every signed function the same five ways (another
  account's key, another action's signature, expired, too far ahead, the honest call and its replay).
- Fuzz tests for every external function (1,024 runs; 20,000 under `FOUNDRY_PROFILE=deep`).
- Invariants: a handler drives the three contracts with random sequences of every action from four honest accounts and
  an attacker, against its own model; the model must agree with every call (fail_on_revert) and ten invariants must
  hold after each (256 runs of 128 calls; 2,000 of 256 under `deep`).
- Shared vectors: packages/chain writes a scripted sequence of every signed action with the app's own code (call data,
  digests, real ML-DSA-87 signatures); `Vectors.t.sol` replays it and each call must compute the same digest and land.
- Real signatures: `FOUNDRY_PROFILE=realsig` runs every unit, fuzz and vector test with real ML-DSA-87 keys and
  signatures, made and verified through `vm.ffi` by the QoreSign functions the app uses.
- Mutation testing (slither-mutate): see SECURITY_REVIEW.md.
- Live: `pnpm --filter @mizuhiki/testnet test` attacks the deployed contracts with real keys; the most important
  refusals are sent as real transactions (record in `apps/web/public/evidence/contracts-live.json`).

## 8m. `pnpm verify`: every public claim, checked from outside (Win plan W1.3)

One command anyone can run from a clone, with no wallet, no account and no secret: `pnpm verify`
(`tests/testnet/src/verify.ts`). It prints PASS or FAIL per check with the chain's own answer, then the counts, and
exits 1 on any failure. CI runs it on every push to main, daily and on demand (`.github/workflows/verify.yml`), with
`CI=true` so a check it cannot make (Foundry missing) fails instead of being skipped.

- Where it looks. The live site's `/deployment.json` (a static route built from the same `CONTRACTS` and API address
  the pages use) names the API; `MZK_SITE` and `MZK_API_URL` point it elsewhere. Every chain read goes through the
  two-node snapshot (8k) with `oneNode: "never"`, so a single lying node fails the run.
- What it checks. (1) Both nodes agree at one block. (2) The site names this repository's network, contracts and code
  hashes. (3) Each contract's code on both nodes has the recorded hash, equals a fresh `forge build` byte for byte,
  and was created by its recorded deployment transaction. (4) Each demo page the landing shows: the name's owner from
  the registry, its ML-DSA-87 key registered with proof of possession, the page's signature against that key for that
  name and account, and the sealing card verified against the account's ML-KEM and ML-DSA keys with its hash equal to
  the registry's. (5) Every transaction the site and the records cite (`proof-transactions.json`, `qday-drill.json`,
  `contracts-live.json`, `stolen-key.json`), by kind: a hybrid native-lane transaction must carry an ML-DSA-87 layer
  that verifies here against the signer's registered key (QoreSign `inspectTransaction`, bytes hashed to the id first);
  a key registration must be an enrollment that succeeded; a contract call must have succeeded on our contract in the
  same block on both lanes; recorded attacks must have reverted. (6) The published stolen key (below).
- The published stolen key. A real testnet account (`apps/web/public/evidence/stolen-key.json`) holding test QOR and
  fUSD, whose classical secp256k1 private key is published on purpose and whose ML-DSA-87 key is registered with proof
  of possession and kept off the repository (`pnpm --filter @mizuhiki/testnet stolen-key` sets it up; its keys come
  from fresh random bytes, not a phrase, so the published key reveals nothing else). Verify sends, for real: its whole
  balance with the classical key alone, the same with a forged ML-DSA-87 signature, an EVM transfer with a fee well
  above the minimum, and simulates a registry write in its name with a forged signature. Each must be refused for the
  post-quantum reason, named in the chain's words (a refusal for a fee or a nonce fails the check), and the balances
  must be unchanged. Refused before any block, so they cost nothing.
- Proof it catches a lie (`tests/testnet/test/verify.test.ts`): a lying server between verify and the real site or API
  names another registry, changes a signed page after signing, and serves another account's card; each run exits 1
  with the right check failing and the honest ones passing.
- Found on its first run, and fixed: names re-claimed in the move to the second release carried a freshly made card's
  hash instead of the card each account publishes (`cutover:v2 --align-cards` put the published hash back for all 39,
  after checking each card against the account's keys); two proof cards pointed at first-release contracts (now the
  current ones, each card with its kind).

## 8n. Replies to anonymous senders (Win plan W2.1)

A visitor with no account can send a sealed message to a page, upload files to a file request, or answer a form. Until now
the owner could not answer ("Anonymous: there is no way to reply"). The visitor now keeps a private status link; through
it they see that what they sent arrived and, if the owner allows, that it was opened, and they read the owner's sealed
reply. Nothing identifies the visitor, and the server can read none of it. The three doors share one mechanism (the seed,
key, id, link, signature, expiry, limits and privacy rules below are the same for each); "What the three doors add" says
where they differ.

Read first: the drop service (`services/api/src/routes/drop.ts`), the inbox (`routes/inbox.ts`, `inbox/Detail.tsx`),
the link-key pattern (invoice links, `packages/core/src/seal.ts` `linkKeys`; room invites, `rooms/invite`, and the
results snapshot, `forms/results/snapshot.ts`: the key after `#`, never sent) and THREAT_MODEL A1 and A2.

**The seed.** The visitor's browser makes one 32-byte random seed per message. Two things derive from it, each under its
own hash domain, so neither reveals the other (`packages/core/src/replies.ts`):

- the reply key pair: `sealKeysFromSeed(SHA-256("mzk:reply-key:v1\n" || seed))`, a QoreSeal ML-KEM-1024 + X25519 pair, the
  same key type the app seals to everywhere;
- the status id: the first 16 bytes of `SHA-256("mzk:reply-id:v1\n" || seed)` as 32 hex characters (128 bits).

**The link.** `https://<site>/status/<id>#k=<seed, base64url>&o=<owner address>`. Everything after `#` stays in the
browser (a fragment is never put in a request or a Referer); the page sets `referrer: no-referrer` as well. The path holds
only the id, which is what the server needs to find the status. `o` is the account the visitor wrote to, so a reply signed
by any other account is refused. The visitor saves the link (copy, a text file, or open it); closing the receipt first asks
once if none of those was done. Mizuhiki has no copy of the seed and cannot recover a lost link.

**What the message carries.** The sealed payload gains `replyTo: { v: 1, id, mlkem, x25519 }`: the status id and the
public half of the reply key. It is inside the envelope sealed to the owner, so only the owner reads it. The drop request
carries `status: { id }` (the id only, never the key, never the public key). The drop service accepts it only for
`kind` in `STATUS_KINDS` (`message`, `filedrop`, `form`; `packages/core/src/replies.ts`), and registers the status only
when this request is the one that stored the envelope (or an exact replay of it), so nobody can attach a status of their
own to someone else's envelope. A drop that is refused (a closed request, a closed form, a missing request) stores
nothing, so it keeps no status either.

**What the server keeps** (migration `0023_anon_replies.sql`):

- `reply_status(id_hash PK = SHA-256(id), envelope UNIQUE, owner, created_at, expires_at, opened_at)`: one status per
  envelope, keyed by the hash of the id, so a copy of the database holds no usable link. `expires_at` is the envelope's
  retention end (30 days), moved on to a full retention period after each reply.
- `reply_messages(hash PK, id_hash FK cascade, sig, created_at)`: the owner's sealed replies. The bytes are in the blob
  store, held for the owner (`reply:<id_hash>` hold, same expiry) so the blob sweeper keeps them exactly as long as the
  status answers; `sig` is the owner's signature record, served beside the reply.
- `accounts.show_opened boolean default false`: whether anonymous senders may see "opened".
- A sweep (every 10 minutes, with the blob sweep) deletes expired statuses; their replies cascade; "delete my page"
  removes the owner's statuses and releases the `reply:` holds.

**Routes** (all content-blind):

| Route                                   | Who                 | What                                                                                                                                                                                                                                        |
| --------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /drop/:address` + `status: {id}`  | anyone              | as before, for a message, a file request upload (`filedrop`) or a form answer (`form`); also returns `status: true` when the status was set up                                                                                              |
| `GET /status/:id`                       | anyone with the id  | `kind` (`message`, `filedrop` or `form`), `deliveredAt`, `expiresAt`, `owner`, `openedShared`, `opened`/`openedAt` only while shared, `replies: [{hash, at, sig}]`; one 404 for unknown, malformed and expired ids; 60 a minute per address |
| `POST /owner/inbox/:hash/reply`         | the owner (session) | sealed reply bytes and the owner's `reply` signature; refused unless the status belongs to this owner's envelope, the signature names this reply, this status and that message, and fewer than 20 replies exist                             |
| `GET /owner/inbox/:hash/replies`        | the owner           | the replies already sent to that message (hash, time), for the thread                                                                                                                                                                       |
| `GET`/`PUT /owner/reply-settings`       | the owner           | `showOpened`                                                                                                                                                                                                                                |
| `GET /owner/inbox`                      | the owner           | each anonymous item with a status (message, upload, form answer) carries `reply: { count }`                                                                                                                                                 |
| `GET /owner/forms/:id/stats`            | the owner           | each response whose respondent kept a status carries `reply: { count }` too, so the results panel offers a reply only where one can be sent                                                                                                 |
| `PATCH /owner/inbox/:hash {read: true}` | the owner           | also records `opened_at` the first time, only while the owner allows it (marking unread never takes it back); the inbox and a form's results panel both send it when the owner opens an item                                                |

**The owner's reply.** The owner's device opens the message, reads `replyTo`, checks it (lengths, and the FIPS 203
encapsulation-key check on the ML-KEM key), and seals the reply under purpose `mzk:reply:<id>` to the visitor's reply key
and to the owner's own key (so the sent copy opens on any of the owner's devices). It signs, with the account's hybrid key
(a new signed kind `reply`), `{ status: SHA-256(id), envelope: <reply hash>, inReplyTo: <message hash>, at }`, then posts.
The purpose binds a reply to its status: a reply for one link does not open under another.

**The visitor reads.** The status page asks the server only for `/status/<id>`. It then fetches each reply's blob,
checks the bytes hash to the name the server gave, opens it with the key derived from the seed, and checks the owner's
signature: the signer must be the account in the link's `o`, the signed body must name this reply and this status, and the
signature must verify against that account's ML-DSA-87 key read from QoreChain on both nodes (the same check an owner's
inbox does for a signed sender). Unreachable nodes show "Not checked yet" and are tried again, never "Verified". The
account's @name is shown only once QoreChain confirms it. The page checks again every 15 seconds while it is visible.

**"Opened" and the owner's choice.** The status always says delivered. It says opened only while the owner has switched
on Settings, Replies, "Show when I open their message" (off by default). The choice is read when the visitor looks, so
the owner can withdraw it; while it is off the fields are absent from the answer, not sent as false, and the page says
"Opened: not shown". "Opened" is the first time the owner opens the item in the inbox, or answers it.

**What the three doors add.** Nothing is new on the server except the list of kinds, the `kind` in the status answer (read
from the envelope the status belongs to; it says "message", "files" or "answers" on the page and is something the visitor
chose and the server already holds) and `reply` on the form results list. There is no migration: `reply_status` is keyed by
the envelope's hash, whatever the envelope is.

- File request uploads (`MessageSheet`, the same sheet an upload to a request uses): the "Let <name> reply to me" switch,
  on by default for anonymous senders, is now offered for uploads too; the reply address goes inside the sealed upload next
  to `request`, the status id goes beside the `filedrop`. A signed sender is not offered it, as for messages. The receipt
  says "files"; "Upload more files" asks once, as Done does, while the link has not been kept.
- Form answers (`FormRunner`, `forms/submit.ts`): the same switch on the last screen only (and not in the owner's preview,
  which sends nothing). `FormAnswerPayload.replyTo` carries the address inside the sealed answers, and the owner's results
  parser accepts it (a malformed one is ignored, never a reason an answer fails to open). The ending shows the link card;
  an ending that sends people on by itself (`redirect`) does not while the respondent holds a link they have not kept: it
  shows "Continue to <host>" instead, which asks once before leaving, as does an ending's own button. With the switch off
  nothing changes: the redirect happens as before. A form's extra readers and pass holders can read the address, and can no
  more reply than for a message (the route needs the owner's session and signature).
- Where the owner answers: the inbox detail for an upload or a form answer (the same reply sheet, now `inbox/AnonReply.tsx`,
  shared with the results panel, with the same words and the same signed `reply`), and the response panel of the form's
  results, which shows the thread and a "Reply sealed" button when the answers carry a valid address and the server holds
  the status (otherwise it says there is no way to reply). A file request's page links an upload to the inbox ("Open in the
  inbox to reply").
- "Opened": opening a response in the results panel is opening it: it is marked read and the server is told, exactly as when
  an inbox item is opened, so it is recorded only while the owner allows it. The inbox now also tells the server when an item
  that came with a status is opened though it was already read, which is how an answer to a form with notifications off
  (it arrives read) can ever show "Opened". The server's rule is unchanged: first time only, and only while allowed.

**Beating the nearest alternatives.** Email-style "reply to" addresses identify the sender; a hosted chat would hold the
messages in the clear. Here the visitor is identified by nothing, the reply key never leaves their browser (it is derived
from a seed that exists only in a URL fragment), and a reply is both confidential (sealed to a key only they hold) and
authenticated (signed by the owner's post-quantum key, checked against QoreChain, not against us). Weaknesses that remain
are in THREAT_MODEL A10.

**Not built here.** The visitor cannot answer the owner's reply through the link (they send a new message). A lost link
cannot be recovered. A visitor's second device needs the link copied over. Items an account sends (replies, invoices,
orders, payment notes) take no status: they are answered through the sender's account.

### Tests

- Unit (`packages/core/test/replies.test.ts`): the seed alone makes key and id; the seed is only in the fragment; the id
  and the stored hash reveal nothing; a damaged or incomplete link is refused; the reply address carries no secret half;
  a reply opens only with the key from the right seed (not another seed, account, status, purpose, or one flipped byte).
- Integration (`services/api/test/integration/replies.test.ts`, a real Postgres and testnet keys): the status is set up
  by the drop and only by the request that stored the envelope; every unknown, malformed, upper-cased and expired id gets
  one identical answer; the database holds only the hash; "opened" is absent until allowed, shown after, hidden again on
  withdrawal, and unchanged by marking unread or by anyone else's session; a reply stores sealed bytes, is served with its
  signature, opens only with the visitor's key (and the owner's own copy with the owner's); refused without a session, for
  another account, for a message with no status, for each wrong signature field and for a forged signer; the twentieth
  reply is the last; the sweep and "delete my page" remove everything.
- End to end (`tests/e2e/specs/replies.spec.ts`, desktop and phone, two separate browser contexts): the whole flow with
  the key never in any request the visitor's browser made, the database checked directly; every bad link state; a message
  sent without a link; a link naming another page.
- File request uploads and form answers: unit (`apps/web/test/unit/replies.uploads.test.ts`: what a form respondent's browser
  seals and sends, with and without the link; how the owner's device reads the address from an upload, an answer and the
  results; `packages/core/test/replies.test.ts`: the kinds and the address inside sealed answers). Integration
  (`services/api/test/integration/replies.uploads.test.ts`, a real Postgres and testnet keys, once for an upload and once
  for a form answer): status set up only by the request that stored the item and says what it is; one answer for every bad
  id; the database holds only the hash; another account cannot attach, open, reply to or list it; every wrong signature
  field is refused; "opened" only while allowed, including an answer that arrived read; a closed or missing request, a
  closed form and every other kind of drop keep no status and store nothing; the form results list and the inbox carry
  `reply`. End to end (`tests/e2e/specs/replies.uploads.spec.ts`, desktop and phone, a visitor with no account and the
  owner in separate contexts): a file request upload and a form answer, read and answered in the inbox and in the results
  panel, read on the link, the key in no request the visitor made; with the link switched off; a redirecting ending.

## 8o. The knot is the key (Win plan W2.3)

Every key and every sealed item has a mizuhiki knot drawn from its fingerprint, so two people can compare by eye
before they compare digits. It is a picture to compare at a glance, not a check: see "What it is not" below.

- The mapping (`packages/core/src/knot.ts`, version 1). `digest = SHA-256("mizuhiki:knot:v1" || 0x00 || bytes)`; the
  description is read from the digest's bits in a fixed order, so every byte of the input decides every field and one
  changed bit redraws the knot. Fields: the form (a woven ring, an oval weave or a bow), the weave (one of eight pairs
  of leads and bights, from 2 and 3 up to 4 and 5), a bow's ears and wraps, the hand (which strand lies over where two
  cross, or which way a bow's band leans), two different cord colours, an accent colour that is neither, and an
  ornament (none, bead, seal, blossom, coin, tassel). Two leads and five bights is the plum-blossom knot (ume-musubi),
  three and four the awaji knot (awaji-musubi), the other weaves flower knots (hana-musubi), a bow cho-musubi. The
  version is inside the digest's label, `knotFromFingerprint` throws for any version it does not hold, and six frozen
  vectors in the tests fail if the mapping changes, so a later mapping can never redraw a knot already seen: it must
  bump `KNOT_VERSION` and add vectors beside the old ones.
- The drawing (`packages/ui/src/knotGeometry.ts`, `KeyKnot.tsx`; `<Knot fingerprint size />` renders it too). A woven
  ring is a Turk's head: one closed cord at radius `R + A cos(B t)` and angle `L t`, resampled evenly, its self-crossings
  found on the sampled cord and given over and under in turn along it; each "over" is redrawn on top as a short piece
  of the same cord whose colour runs one step past its outline, so no seam shows. A weave of `L` leads and `B` bights
  must cross itself `B (L - 1)` times, and the tests check the drawing for all sixteen rings and ovals. A bow is built
  by hand: ears, two tails, a band. Every cord is two strands side by side (first colour at full width, second on one
  half, along an offset path) under an ink outline, the sticker style of the rest of the app. Path data is relative and
  rounded to a tenth, so a knot is about 10 to 50 KB of markup and the same text on a server and in a browser.
- Colours are `--knot-<name>` tokens in `tokens.css`, each the brand palette by reference; the high-contrast theme
  names its own eleven and keeps the brand gold, all under a black outline. Cord width follows the weave's crossing count and the picture's
  size; the tying animation (cords draw in, crossings settle, the ornament pops) is on the receipt and the design page's
  demo only, and stops under reduced motion. Each knot is a labelled image: its words and the first eight digits of its fingerprint, and
  `data-knot`, a 12-digit hash of its description.
- Where it shows, from bytes the screen already prints. The sender's seal receipt and the owner's opened item (and
  the sent copy): the envelope's SHA-256, which the API stores as the item's id, so they draw the same knot. A public
  page's footer: the fingerprint (first eight bytes of the SHA-256 of the key) of the owner's ML-DSA-87 key as the
  visitor's browser read it from QoreChain while checking the page. The `/onchain` key cards: the same fingerprint
  for the signing key, and the sealing key's. `keyFingerprint` in core is the one function behind both, so the page
  footer and `/onchain` cannot drift apart. The design page has an input that redraws the knot as you type.
- What it is not. About 396,000 different knots exist (2^18.6), so someone can grind a key whose knot looks the same
  after some hundreds of thousands of tries. The digits beside every knot are what to check, and the knot is never
  used to decide anything. Measured on 10,000 random inputs (SHA-256 in counter mode, fixed seed, the same on every
  run): 8-byte fingerprints gave 9,882 different knots and 118 identical pairs of 49,995,000 (0.00024 %), against
  an exact expectation of 126.6 from the mapping's own probabilities; 32-byte hashes gave 9,881 and 121. Two random
  inputs draw the same knot about once in 395,000 pairs. Pairs that agree on knot, loops, twists and both cord
  colours, which is what two people notice first, are about 15,000 in 10,000 inputs (0.03 % of pairs, 3,100 kinds).
- Tests. Core: determinism, version, golden vectors, every field in range over 20,000 inputs, every value reachable,
  one flipped bit changing the description at each of 40,000 byte positions, the collision measurement above.
  UI: crossing counts and one pass over per crossing, nothing outside the 200 by 200 box at 24, 48 and 160 px with
  every ornament, picture snapshots for six fixed inputs, the colour tokens in both themes, reduced motion. End to
  end (`tests/e2e/specs/knot.spec.ts`, desktop and phone): the sender's receipt and the owner's opened item, in two
  browsers, show the same `data-knot` as the core library computes from the stored envelope hash; a public page's
  footer and `/onchain` show the knot of the fingerprint a QoreChain read made by the test returns; one changed byte
  draws another knot; reduced motion stops the tying; zero console errors.

## 8p. Pay with QOR (Win plan W2.2)

Read from the AMM page (docs.qorechain.io/architecture/amm, `llms.txt`), the SDK's proto
(`repos/qorechain-sdk/proto/qorechain/amm/v1/tx.proto`, `query.proto`), `repos/qorechain-core/x/amm` (message
validation, error registry; the keeper in the public core build is a stub, so swap behaviour was settled on testnet),
`repos/qorechain-wallet-adapter` (0.6.0, the npm release) and QoreSign's `registration.ts`. Every number below was read
from `qorechain-diana` with the REST routes the page lists, or measured by the live scripts.

- **One transaction, two messages.** A payer who holds QOR but not the fUSD an invoice, order or pay link asks for sends
  `MsgSwapExactOut` (`/qorechain.amm.v1.MsgSwapExactOut`: sender, pool_id, denom_in, token_out, max_in) and then the
  usual `MsgSend` of exactly the amount due, with the payment memo. A Cosmos transaction is atomic: tx
  `78BA6793...E46B` swaps and then fails its payment, is committed with code 5 (insufficient funds, message index 1),
  and the chain shows no swap, no fUSD moved and only the 0.04 QOR fee spent.
- **Exact-out, not exact-in.** The payee receives exactly the amount due, so the invoice, the order's `paidOnChain`
  sum and `/pay/:owner/:ref` all see what they always see. The payer's cost is capped by `max_in`: the chain's quote
  plus 1%, rounded up, shown before signing as "At most", and enforced by the pool (the whole transaction fails with
  `amm` "slippage tolerance exceeded" when the price is past it). "Minimum received" is the exact amount. Only the
  shortfall is bought: a payer who holds part of the fUSD swaps the rest.
- **The pool.** `pool_by_denoms` finds the uqor / fUSD pool (pool 2: constant product, `swap_fee_bps` 30 taken from the
  input and included in the quote's `amount_in`, `max_swap_impact_bps` 500). It is shared and traded, so its price
  moves between reads, and it is small (about 177 fUSD of reserve), so one swap can buy about 8 to 9 fUSD: above that
  the chain refuses with "impact N bps over the pool price, cap 500 bps". The screen then says how much the pool can
  take at once and sends nothing. No pool, a paused pool, a switched-off module and a pool too small are each their own
  sentence (`planSwapPay`, `explainRefusal`).
- **The quote is the chain's; the curve is checked against it.** `quote/exact_out` is what is shown and signed.
  `packages/chain/src/amm.ts` also holds the constant-product curve (`ceil(ceil(Rin*out/(Rout-out))*10000/(10000-fee))`,
  the fee `ceil(in*30/10000)`, the impact `ceil(10000*(1-marginal/execution))`), which reproduces seven recorded
  quotes and the four refusals exactly (`test/amm.test.ts`); it only sizes what the pool can take, for the message.
- **Asked again before signing.** The review quotes and simulates the whole transaction (gas about 310,000, fee about
  0.03 QOR). Right before signing the screen quotes again (`confirmSwap`): if the most it can now cost is above the
  limit the person saw, nothing is sent and the new numbers replace the old ones. A lower price signs the lower limit.
  The balance check is against the limit plus the fee, so a payer is never signed up for a swap their QOR might not cover.
- **What the receipt says comes from the chain.** `swapFillOf` reads the pool's `amm_swap` event from the committed
  transaction (amount in, amount out): the receipt's "Swapped X QOR to Y fUSD" is what the pool took, not what was quoted.
- **Nothing else changed.** The indexer reads every `MsgSend` in a transaction by message index, the shop's
  `paidOnChain` loops over all messages, and `/pay/:owner/:ref` reads the indexed rows, so a transaction whose first
  message is a swap is read exactly like any other payment: checked on testnet for a pay link, an invoice (Paid on the
  payer's page and in the owner's list) and a shop order.
- **Where it is offered.** "Pay with QOR" is a method wherever fUSD is due: the pay sheet (pay links and invoices) and the
  shop's pay panel (checkout and order pages). A wallet short of fUSD that picks "Pay with my Mizuhiki wallet" is offered
  the swap in the message that says so. QOR payments never show it.

### Keplr and Leap, through the official wallet adapter

- **The split.** QoreChain wants an ML-DSA-87 signature in the body and a classical one over it. Keplr and Leap can only
  make `SIGN_MODE_DIRECT`, so `@qorechain/wallet-adapter`'s `QoreChainSigner` puts the ML-DSA-87 layer into the body
  first and the wallet signs that body as it would any other. The account is a plain secp256k1 account (a Cosmos
  address, `/cosmos.crypto.secp256k1.PubKey`), not an Ethereum-style one; Ledger and Ethereum-style keys are refused
  with a sentence, before anything is sent.
- **The post-quantum key comes from a recovery code, not from the wallet.** The adapter withdrew the wallet-signature
  derivation in 0.3.0 (a signature a page can ask for twice is not a secret). The page makes a random recovery code
  (`generatePqcRecoveryCode`: 256 bits, checksummed, bound to the address), shows it once, and registers the key with a
  classical-only `MsgRegisterPQCKeyV2` the wallet signs (the one message a classical key may send; gas used 279,706 of
  500,000). A returning account types the code back; it must make exactly the registered key, or it is refused. The
  code and the key stay in memory for the open sheet and are never stored or sent. Lost code: the account cannot pay
  from here, and the screen says so before the key is registered.
- **What the wallet signed must be what was asked.** The page asks Keplr not to let the person change the fee or the
  memo (`preferNoSetFee`, `preferNoSetMemo`) and checks that the document it got back is byte for byte the one it sent:
  an edited fee or memo would no longer match the post-quantum layer, so it is refused with nothing sent. A wallet that
  declines is a person's choice and says "No money moved". Gas is fixed at 400,000 (fee 0.04 QOR; the swap-and-pay
  used 268,117, a plain payment 167,472).
- **The adapter is loaded when it is needed** (`import()` in `extwallet.ts`), like the SDK, so no page pays for it.

### Tests

- `packages/chain/test/amm.test.ts` (curve against the chain's quotes, the cap, `max_in`, the message against the SDK's
  own encoding, the plan in every state, `swapFillOf`), `refusal.test.ts` (the pool's refusals), `extwallet.test.ts`
  (the hybrid transaction the adapter builds, verified with QoreSign's own verifier for both halves, and every way a wallet
  can misbehave), `apps/web/test/unit/swapLines.test.ts`, `paySwap.test.ts`.
- `pnpm --filter @mizuhiki/testnet pay-swap:live` (QOR-only payer, partial holder, the atomic failure, the refusals) and
  `pay-ext:live` (registration from a recovery code, swap-and-pay and a plain payment through the adapter): real
  transactions, each judged on balances, committed messages and events.
- `tests/e2e/specs/payswap.spec.ts` (pay link, invoice, shop checkout) and `payext.spec.ts` (Keplr), desktop and phone.

### Not covered

- The real Keplr and Leap extensions are not driven (they cannot be installed in a test browser here). A stand-in
  injected as `window.keplr` answers `enable`, `experimentalSuggestChain`, `getKey` and `signDirect` as Keplr's API
  documents and signs for real; the page, the adapter, the transaction and QoreChain are real. Leap uses the same
  interface (`window.leap`) and is not run separately.
- QoreX does not offer the swap: its extension has no swap screen and how it shows an AMM message is not verified.
- The price is the pool's: a shared test pool, with no value. The quote comes from the same public REST host as balances;
  `max_in` bounds what a wrong quote could cost, and the receipt is read back from the chain.

## 8q. Seal to @name from anywhere (Win plan W2.4)

Read from `apps/web/src/lib/send.ts`, `lib/passKeys.ts`, `public/verifyPage.ts`, `public/MessageSheet.tsx` and
`PublicPage.tsx`; `packages/chain/src/recipients.ts`, `pagefloor.ts`, `nodes.ts`; `services/api/src/routes/drop.ts`
and `pages.ts`; `apps/web/public/embed.js`, `proxy.ts` and `next.config.ts`. The new code is `packages/send`
(`@mizuhiki/send`), `apps/web/public/embed/send.js` and the frame it opens, `apps/web/src/embed` and
`apps/web/app/embed/send/[name]`.

- **What it is.** Anyone can seal a message or files to a `@name` without the app: a library, a command line
  (`mizuhiki send @name <file|-> [--message text]`) and a one-line button for another website. All three run one
  code path, and it makes the checks the app makes before it seals, in this order, stopping at the first failure:
  the page and card our server serves; the name's owner, the owner's ML-DSA-87 key and its proof of possession, read
  from both QoreChain nodes at one block, and the page's signature against that key (`verifyPage`); the owner's page
  floor, so a page older than the one the owner last recorded is refused; the card's signature and sealing key against
  the ML-DSA-87 and ML-KEM-1024 keys on both nodes (`resolveOwnerChecked`); the extra readers (an accountant's pass) from
  that same checked page. Then, as the app's `sendSealed` does for an anonymous sender: files in 4 MiB AES-256-GCM
  pieces uploaded as ciphertext, one envelope sealed to the owner and those readers with no recipient hints, the
  anti-spam stamp for that exact envelope, the drop, and a refusal of any answer that does not name the sealed hash.
  A recipient checked more than 30 seconds ago is checked again before sealing, and the floor is read once more
  right before.
- **Copy, not a rewrite.** `verifyPage` moved into the package unchanged and `apps/web/src/public/verifyPage.ts` now
  re-exports it, so the public page, `/judge`, the command and the button run one copy (`judge.test.ts`, which
  exercises it through the app's path, still passes). `sendSealed` and the recipient steps are copies of the app's code
  for the anonymous case; the app's own `sendSealed` is not replaced by them, because it also signs as the sender,
  makes status links and re-seals forwards and replies. Both are covered by tests, but a change to one is a change to
  make in the other.
- **The page also decides.** The owner's message block is honoured as the Message sheet honours it: a page with
  messages off is refused ("does not take private messages on their page"), files are refused where the block takes
  none, and the block's size limit applies. The stamp, size and retention rules stay the server's.
- **No API change.** Nothing in `services/api` changed. The command runs in Node, where CORS does not apply; the
  frame runs on our own origin, which the API already allows. The command reads the API's address from the site's
  `/deployment.json` (`--api` or `--site` override it) and refuses a non-https address unless it is on this machine.
- **The command line.** `packages/send/src/run.ts` reads arguments and files and reports; the checks and the
  sealing are the library's. Exit codes: 0 sent, 1 unexpected, 2 the input is wrong, 3 no such page or messages off,
  4 a check failed, 5 could not check or send right now, 6 the server would not take it. Every refusal says what
  happened to the data first ("Nothing was sent."). When only one of QoreChain's two nodes answers it refuses, as the
  app does until the person says yes; `--allow-one-node` is that yes, and the receipt says it was one node. `pnpm
--filter @mizuhiki/send build` bundles the command with its dependencies into `dist/mizuhiki.mjs`, the package's `bin`
  (about 1.1 MB; the package is still `private`, so nothing is published).
- **The button.** `apps/web/public/embed/send.js` follows `embed.js`: one `<script src=".../embed/send.js"
data-name="aria">` (or `data-mizuhiki-send="aria"` on the owner's own link), no dependencies. It opens a dialog
  holding a frame, `/embed/send/<name>`, so the checks, the keys and the sealing run on our origin and never in the
  host page. The frame is sandboxed (`allow-scripts allow-same-origin allow-forms`), the page behind it is made
  `inert` while it is open, and the only thing the frame may ask of the page is to close the dialog (a
  `postMessage` checked for origin and for the frame's own window). The frame looks the page up on the server, as the
  public page does, and the browser checks it against QoreChain before anything is sealed; it sends anonymously only
  and never uses an account on the device. `proxy.ts` lets this one path be framed (`frame-ancestors *`, as forms are)
  and leaves `embed/send.js` out of the nonce policy as it does `embed.js`; every other page keeps `frame-ancestors
'none'`. `next.config.ts` clears `X-Frame-Options` for it alone.
- **Under a strict policy.** The host page may allow only our script and our frame (`script-src` and `frame-src` on
  our site, `default-src 'none'`). The script styles through the CSSOM (`element.style`), which `style-src` does not
  block in any engine. A `<style>` element is blocked by that policy, and so is a constructable stylesheet in WebKit: the first
  version used one and failed there, which is why none is used. Hover and press are
  done in script; the browser's own focus ring is left. The button and the dialog sit in open shadow roots, so the
  page's own CSS cannot restyle them, and Escape from inside the frame closes the dialog (the frame asks).
- **What it does not do.** It cannot sign as the sender, give an anonymous sender a status link for replies, or take a
  payment: those are the app's. It sends from a page the owner published, so a page without a message block cannot
  be reached. Firefox and WebKit (Playwright's Safari engine) are covered by the end-to-end test; Safari itself, a real iPhone
  and an Android browser are NOT VERIFIED. The frame's checks read QoreChain's two public nodes from the visitor's browser, the same budget the
  public page uses.
- **Tests.** Unit (`packages/send/test`, offline, with real signatures, card checks, sealing, file encryption and
  the stamp, and an in-memory API that enforces the drop route's rules): `verifyPage` in every failing state; the
  resolve steps (server names another owner, the chain says the name is someone else's, a changed page, a key the
  chain does not hold, a forged card, no card, a page under the floor, messages off, extra readers, nodes disagreeing
  or down); the seal (the stored envelope opens with the owner's key and the pass key and nobody else's, files
  decrypt, the stamp is for that envelope, limits, a re-check when stale, a moved name, a raised floor, a server that
  answers with another hash, cancel); the API client; the one-node consent; the command and every exit code.
  Integration (`services/api/test/integration/send.test.ts`, the real API and testnet): a message and a file sent
  through the front door and opened with the persona's key and a pass key; four ways a lying server is refused with
  nothing stored; the command as a real process, with a file, with standard input, `check`, and its exit codes.
  End to end (`tests/e2e/specs/send-embed.spec.ts`: Chromium on desktop and a phone, Firefox and WebKit): the button
  on a plain page under `default-src 'none'; script-src SITE; frame-src SITE`, no policy violation, an axe scan of the
  closed and the open dialog and the frame, the sealed send, the receipt's digits equal to the hash the database
  holds, the envelope opened with the persona's key and the file decrypted, Done and Escape closing with focus
  returned, the slider and the owner's own link, a name nobody holds, a name that cannot be one, the frame's headers.

## 8r. Measured on a mid-range phone (Win plan W2.5)

How it is measured: `tests/e2e/specs/perf.ts` puts a Pixel 7 profile on a page through the DevTools protocol (4x CPU
slowdown, 150 ms round trip, 1.6 Mbps down and 750 Kbps up, the Lighthouse mobile constants) and injects the reference
web-vitals library (the copy Next.js ships). Budgets are enforced by `tests/e2e/specs/perf.spec.ts` on a production
build only (`pnpm test:e2e:prod`; a dev server's numbers say nothing about what a person gets) and printed by
`tests/e2e/tools/vitals-report.ts`.

Budgets: LCP 2.5 s, FCP 1.8 s, CLS 0.1, INP 200 ms and 300 ms of blocking time on every public page, cold cache. Each
journey step has a target (what a person should get) and an enforced limit (the measured worst case with a margin);
a step over its target is reported on every run. Sign-up, first send, first open and pay are timed from the tap to the
result on screen, with the chain's two public nodes answering for real.

What the first measurement found, and what changed: every page waited for one 810 KB stylesheet (203 KB on the wire)
holding the 872 font-face rules of the two Japanese brand fonts, so FCP and LCP sat at 2.3 to 2.7 s on every page, text
pages included. `tools/font-split.mjs` now splits it: the part every page loads is 50 KB (2.4 KB on the wire) and holds the
Latin slices and the characters Mizuhiki's own copy uses; the rest loads when a page first shows another script
(`LateFonts.tsx`). The page shell set its relay, capsule store and consent hooks through modules that load viem, the
contract tables and the signing libraries, so a legal page shipped them: those settings now live in
`packages/chain/src/hooks.ts`, which imports nothing, and the recovery-phrase helpers moved out of the key-derivation
module. The proof pages' reads of owner and signing key, and a sender's checks of the page, the floor and the card, no
longer wait for one another (the refusals come in the same order as before).

Not met, and why: a visitor's first send is "page ready to write" in about 7 s and "sealed, stored, receipt" in 8 to 9 s
on this profile. About 4.6 s of the first is the page's scripts arriving at 1.6 Mbps (the route carries about 550 KB
of compressed script: the verification code needs viem, the post-quantum libraries and the QoreChain SDK), then the
trust protocol's rounds against the two nodes, each needing the one before (head block, its hash, then the query at
that block). Cutting the first needs less script on the public page (splitting the chain library so the SDK and the
wallet adapters load only for a payer) or a read that does not need the head round first; cutting the second needs a
decision about how long a recent check may be reused, which is a security decision, not a performance one.

Limits of the numbers: CPU slowdown does not slow WebCrypto or work done off the main thread (the passphrase
key stretching is faster here than on a phone); 4x on an M-series laptop is a mid-range phone only roughly; the local
server speaks HTTP/1.1 with gzip, a hosted one HTTP/2 with brotli (fewer bytes, one handshake more).

## 8s. Win plan 2: quantum-safe writes, the classical-key break, sealing to any address, contracts that hold money and time (W7)

Why: the second rival study (80 Encrypted Apps projects, `~/qorechain/research/competition/2026-12-08/group-*.md`)
found four places where a rival does something meaningful that we do not: every on-chain write shown as
quantum-safe (Agama, Bellaso, Cista, Truebill), a one-click break of the classical half (Tirai, Lockhouse,
TravelSeal), sealing to any registered address (DeadDrop, Ava, Coffer, Whisper), and a contract, not a promise,
holding a buyer's money and a recovery's wait (Sealwork, Folio, Symbolon). This section is the technical plan for all
four. Every fact below was read from the source or run on testnet on 2026-12-08; probe transactions are listed.

### W7.1 Every write quantum-safe on the explorer

**Today.** The relay (8j) sends each owner action as an EVM transaction from its own window. The explorer and
`get_pq_status` give EVM transactions the tier "classical": the owner's ML-DSA-87 signature is checked inside the
contract, but the transaction around it is secp256k1 only. A juror who clicks one of our writes sees "classical".

**Facts checked.**

- `MsgCrossVMCall` (`repos/qorechain-core/proto/qorechain/crossvm/v1/tx.proto`, SDK `qorechainTypes.crossvm`) lets a
  native account call an EVM contract inside a native transaction, executed in that transaction (not queued). The
  module's keeper is closed source (`x/crossvm/keeper_stub.go`), so behaviour was established on testnet.
- Probe `019A6365…1FE0` (height 11506370): our dev account called `MizuhikiRegistry.commit` this way. Code 0, gas
  310,900; `get_pq_status` reads tier `pqc`, one hybrid layer, ML-DSA-87 verified, sign-bytes v2; the contract's
  state changed (`commitTime` set, read back at that block and not at the one before).
- A call the contract refuses fails the whole transaction (probe with bad calldata: "execution reverted", nothing
  committed). So "code 0" means the call ran and did not revert.
- **The call's EVM logs are served nowhere**: `eth_getLogs` over that block returns nothing for the registry, and the
  native transaction's events carry only `crossvm_request` (message id, target, sender) and `crossvm_response`
  (status `executed`). The 2026-11-29 smart-account probe saw the same.
- The calls can be found: `tx_search` on both nodes' CometBFT RPC with
  `crossvm_request.target_contract='<contract>'` returns the transaction, and its body holds the exact calldata.
- Historical state reads work: `eth_call` at an old block height answers with that block's state.
- `MsgCrossVMCall.funds` cannot reach the EVM ("the evm lane cannot transfer funds; send them separately").

**Design.**

- The relay sends each accepted action as a `MsgCrossVMCall` from the relay account, hybrid-signed by `sendTx`
  (`packages/chain/src/native.ts`), instead of an EVM transaction. The contracts are unchanged: they never read
  `msg.sender`, and the owner's ML-DSA-87 signature over the action is checked inside, as today. The relay no longer
  needs an EVM window at all, so window upkeep (8j) is removed and so is that attack surface.
- What the relay checks before sending is unchanged (session, signer, contract, function allowlist, canonical
  encoding, simulation, budgets). Simulation moves to the native simulate endpoint with the same message.
- The browser's proof that the relay did what was asked (`relaySubmit`) reads the native transaction on two nodes:
  code 0, exactly one `MsgCrossVMCall`, target = this contract, payload = exactly this calldata, `crossvm_response`
  status `executed`, and the hybrid layer present. A lying relay is still caught.
- **Events without logs.** A new `chainEvents(contract, fromHeight, toHeight)` in `packages/chain` returns one list
  of decoded contract events from two sources: EVM logs (all history before the switch, and any owner's own EVM send)
  and executed cross-VM calls found by `tx_search` on both nodes. For a cross-VM call it decodes the calldata against
  the contract's ABI and builds the event the contract would have emitted; every field that the contract takes from
  its state (block time, room epoch, nonce, ids) is read with `eth_call` at that block, never computed by us. A
  per-function table maps each write function to its event, with a unit test per function that compares the rebuilt
  event with the real log from a local Anvil run of the same call.
- Users: the indexer (`services/indexer/src/indexer.ts:140`), the proof page and certificates (`proof.ts:170`), the
  on-chain page (`onchain.ts:220`), the rooms record on `/judge` (`roomsRecord.ts:99`), `pnpm verify`.
- An owner's own send (`sendOwnOnce`, the fallback when the relay does not deliver) also becomes a hybrid
  `MsgCrossVMCall` from the owner's own account: no EVM window, so the "a classical key could use the window first"
  risk in that dialog goes away, and so does the dialog's warning.
- On-chain page and README: each write links to the explorer with its tier; `/onchain` counts writes by tier.

**Tests.** Unit: calldata-to-event for every write function against Anvil logs; relay message building; the
browser's receipt check (wrong target, wrong payload, refused call, missing hybrid layer). Integration: relay end to
end against a testnet persona. Live: a full journey whose every write reads tier `pqc` on `get_pq_status`. Drill:
re-run all phases; a stolen classical key of the relay cannot send a cross-VM call (native lane requires ML-DSA).

### W7.2 Break the classical key, in one click (extends `/judge` section 3)

**Facts checked.** QoreSeal's default envelope is hybrid (`repos/qoreseal/spec/qoreseal-v1.md` §2, §5.2;
`packages/ts/src/kem.ts` `hybridSharedSecret`: SHA3-256 over the ML-KEM-1024 and X25519 shared secrets); opening
needs both halves (`envelope.ts` `open`, a missing half gives `DECRYPTION_FAILED`). Our `seal` always uses hybrid
(`packages/core/src/seal.ts:37`). A native transaction needs the ML-DSA-87 layer (drill record, 136 of 136 refused).

**Already built** (W1.1c, `apps/web/src/judge/ThiefSection.tsx`, `thief.ts`): `/judge` section 3 publishes the
classical signing key of a throwaway account (`public/evidence/stolen-key.json`) and lets anyone spend with it live;
the chain refuses (pqc codes 20 and 21, no EVM window). What is missing is the other half of the promise: that the
stolen classical key cannot open what was sealed.

**Design.** A new step in the same section, "Open its mail with the stolen key", on the same throwaway account:

1. The account gets a sealing key and card like any Mizuhiki account; its X25519 secret (the classical half of its
   sealing key, what a quantum computer would recover from the public key) is added to the published file. Its
   ML-KEM-1024 and ML-DSA-87 secrets are never published.
2. "Seal a line to it": the visitor writes a line; it is sealed in their browser exactly as every Mizuhiki message
   is, and, for comparison, also with the strongest pre-quantum design (X25519 + AES-256-GCM).
3. "Break the classical key": with the published X25519 secret the page opens the classical copy (shown in full) and
   runs QoreSeal's own `open` on the Mizuhiki envelope with that secret and a stand-in for the missing half: it is
   refused, and the page shows QoreSeal's error and the one-line reason (the ML-KEM-1024 half is still needed).
4. "Harvest now": the same is run on a real envelope our server stored for that account earlier (fetched as any
   outsider can), to show that recorded traffic stays closed.
5. "Check it yourself": the envelope bytes and `tools/qday-check.mjs`, a script that repeats step 3 outside our page.
   The step's result joins the section's verdict list, and `/judge`'s summary line counts it.

**Tests.** Unit: classical copy opens, hybrid envelope refuses with the classical half only, opens with both. e2e on
the live site: the three buttons, the refusal texts, balance unchanged, zero console errors, phone and desktop.

### W7.3 Seal to any QoreChain address

**Facts checked.** Any account can register an ML-KEM-1024 key (`MsgRegisterKEMKey`, algorithm 2, needs its
ML-DSA key; no proof of possession of the KEM secret). It is read with `/qorechain.pqc.v1.Query/KEMKey` (we read it
this way on two nodes, `packages/chain/src/recipients.ts:45`). Our send path today needs a Mizuhiki card (for the
X25519 half) and refuses without one (`apps/web/src/lib/send.ts:111`). QoreSeal also defines an ML-KEM-only mode,
chosen explicitly by the sender. QoreX exposes no open or decrypt call to pages (`qorechain-docs/docs/qorex/
dapp-integration.md:28`; wallet adapter refuses KEM messages), so an envelope for a QoreX user cannot be opened inside
QoreX today. Found on the way: the card hash stored on the registry is not compared when sending.

**Design.**

- **Send.** The send box, `@mizuhiki/send`, the CLI and the embed accept a `qor1…` or `0x…` address as well as
  `@name`. For an address the browser reads its ML-DSA and ML-KEM keys on two nodes at one block (possession of the
  ML-DSA key proven, algorithm 2). If the address has a Mizuhiki card that matches the chain, the envelope is hybrid
  as today; if not, it is sealed in QoreSeal's ML-KEM-only mode to the on-chain key, and the screen says so in one
  line ("quantum-safe, sealed to the key this address registered on QoreChain"). No key on chain: refused with how
  the recipient can register one. Proof of work and limits as for a drop.
- **Delivery.** Stored like a drop, listed under the recipient address (ciphertext metadata only).
  `/open` lets the address holder sign in with any wallet that proves the address (QoreX, Keplr, Leap or a
  Mizuhiki account; SIWQ with the registered ML-DSA key), lists what is waiting, and offers each as a standard
  QoreSeal v1 envelope file. Opening happens wherever the matching KEM secret lives: in Mizuhiki for a Mizuhiki
  account (also for an account whose keys were made with QoreSeal's standard derivation from its phrase, imported by
  the holder), or in any QoreSeal app. Nothing is ever opened on our server.
- **The other direction.** "Open a sealed file" in the inbox takes any QoreSeal v1 envelope sealed to the owner's key
  by another app (hybrid or ML-KEM-only) and opens it locally.
- **Fix found on the way.** The sender compares the card's hash with the hash recorded on the registry for that
  address and refuses a mismatch (today a stale card could only downgrade to ML-KEM strength, spec §7, but the check
  costs one read).
- **Honest limit, shown on `/open`:** a QoreX user can collect and download the envelope, but cannot open it inside
  QoreX until QoreX offers an open call; we will file that request with the QoreChain team (Prateek posts).

**Implementation decisions (W7.3, read before building).**

- One resolver, `addressRecipient` (`packages/chain/src/recipients.ts`): at one block on both nodes it reads the
  ML-DSA-87 key (registered, algorithm 1, possession proven), the ML-KEM-1024 key (algorithm 2) and the card hash on
  the registry. A card from our server is used only if its hash equals the registry's and it verifies against both
  keys: then hybrid. No card on our server: ML-KEM-only, said on screen. A card that does not match the registry, or
  a registry hash with no card behind it: refused, never silently downgraded (`resolveOwnerChecked` gets the same
  registry comparison for every existing send).
- Server, `POST /drop/:address`: an address with no Mizuhiki account is taken when both its keys are on chain (read
  from one node by the server, as `pqKeyOf`; the sender's browser has already read both), and only with an ML-KEM-only
  message with no file pieces (its holder collects the envelope alone); the envelope, kind and proof of work are checked
  before any chain read, and a failed read is refused as such. Everything else (limits, expiry) as for a drop. Items are kept under the address, so they also appear in its inbox if it later uses Mizuhiki.
- Sign-in for `/open` with any wallet that signs QoreSign message-signing-v1 (QoreX `signArbitrary`; the SDK's
  `signMessage`): `POST /auth/message/challenge` gives a plain sentence with the site, the address, a one-time nonce
  and an expiry (QoreX signs readable text only); `POST /auth/message/verify` checks the classical half for the
  address and the ML-DSA-87 half against the key registered on chain (`verifyMessage`, `requirePq`), and issues a
  normal session: the proof is the same hybrid signature SIWQ carries. Keplr alone signs ADR-36 only and is refused
  with the reason; an account that can hold an ML-KEM key always has an ML-DSA key.
- `/open` lists the address's items and offers each envelope as a `.qseal` file (the QoreSeal v1 bytes, untouched),
  with the honest line about QoreX; a Mizuhiki account is sent to its inbox instead.
- Inbox, "Open a sealed file": any QoreSeal v1 envelope, hybrid or ML-KEM-only, with any purpose the user names (or
  QoreSeal's standard ones), opened on the device with the account's keys; nothing uploaded.

**Tests.** Unit: address parsing, ML-KEM-only seal and open with the standard library, mismatch refusals (no key, key
not proven, wrong algorithm, card hash mismatch). Integration: drop to an address, list and fetch after SIWQ, nothing
listed without it. e2e: a Mizuhiki account receives from an address-only send; a fresh testnet account registered
with the SDK (not Mizuhiki) receives a sealed message, downloads it and opens it with the QoreSeal library in Node;
an envelope made by the QoreSeal library opens in our inbox.

### W7.4 Shop money held by a contract

**Facts checked.**

- Payments today are native `MsgSend` to the seller with memo `mzk:ord:<ref>`; refunds are a seller's `MsgSend` back
  with `-r` and are not enforced (8b; `apps/web/src/shop/engine.ts:444`, `services/api/src/routes/shop.ts:1042`).
- A bank send to a contract address is credited to it inside the EVM at 1 uqor = 10^12 wei (probes `A5C0F45B…`,
  `915DFF2C…`). fUSD's bank coin (`erc20:0x9714…63CA`) and its ERC-20 balance are two separate ledgers (bank send of
  1 unit left `balanceOf` at 0); `MsgConvertCoin` with another address as receiver credits that address's ERC-20
  balance (probe `70ACEBB9…`, gas 450,149). `MsgCrossVMCall` cannot carry funds.
- CosmWasm cannot be used: code upload is "Nobody" on testnet (`/cosmwasm/wasm/v1/codes/params`).

**Design: `ShopEscrow` (Solidity, same `PqAuth` base, deployed beside the other three).**

- **Pay.** One hybrid-signed native transaction from the buyer: `MsgSend` of QOR to the escrow (or `MsgConvertCoin`
  of fUSD with the escrow as receiver) plus `MsgCrossVMCall` to `deposit(ref, seller, token, amount, deliverBy,
refundUntil, guaranteed, refundTo, buyerSecretHash, deliverer)`. The contract counts what it holds per token
  (`accounted`) and accepts the deposit only if its balance rose by at least `amount` above that; both messages are
  in one transaction, so nobody can come between them. All terms come from the seller's signed product record and
  the order request and are recomputed by every reader. The memo stays `mzk:ord:<ref>` so the order flow, the
  indexer's linking and `paidOnChain` keep working (`paidOnChain` gains the escrow form: send to the escrow, deposit
  call with this ref, seller and amount, same transaction, code 0).
- **Deliver.** The deliverer (seller device or the named delivery agent) records `delivered(ref, deliveryHash)`,
  ML-DSA-signed by the seller or that agent, relayed as in W7.1. The hash is of the sealed delivery envelope, so a
  later dispute can show what was sent.
- **Refund.** The seller can refund any amount up to what is held, any time before release (ML-DSA-signed). The
  buyer can take the whole deposit back with the secret their device kept at checkout (`buyerSecretHash`, like the
  review secret): if nothing was recorded as delivered by `deliverBy`, or at any time before `refundUntil` when the
  seller chose "guaranteed refund" for the product. Money only ever goes to `refundTo`, so revealing the secret on
  chain gives nobody else anything.
- **Release.** After delivery and after `refundUntil`, anyone may call `release(ref)` and the seller is paid (QOR as
  native value; fUSD as its ERC-20, which the seller's next transaction from Mizuhiki converts back to the bank coin
  with `MsgConvertERC20`; the wallet shows both forms as one fUSD balance until then). The seller's device and the
  delivery agent call it when due; the relay carries it on the "unsigned" budget.
- **Commissions** hold the deposit (`ref`) and the rest (`ref-2`) as two escrow entries; **tips** go straight to the
  seller as today (no promise to keep); **calls** release after the booked time plus `refundUntil`.
- **Who can pay into escrow.** The Mizuhiki wallet, QoreX, Keplr and Leap all sign native transactions; whether
  QoreX and Keplr show and sign a transaction holding `MsgCrossVMCall` and `MsgConvertCoin` is NOT VERIFIED and is
  checked first, on the real extensions. A payer who sends by hand (any wallet, memo) cannot call the contract: that
  path stays a direct payment and the checkout says so ("paid straight to the seller: refunds are the seller's
  promise"). The product editor chooses: escrow for every wallet that can, or direct only.
- **Screens.** Product page and checkout: "Your payment is held by a contract until delivery" with the terms; receipt:
  held, delivered, refundable until, released, with explorer links; buyer "Get my money back" when the contract
  allows it, greyed with the reason when not; seller Sales: held, due for release, refund.
- **Fixed on the way** (found in the map of the shop): a late payment after an order expired could double-book a
  call slot; a split payment is shown as accepted but delivery refuses it; a discount code at its last use can fail
  the delivery agent's check by counting the order itself; a refund can exceed what was paid.

**Tests.** Foundry: every path (deposit accounting with QOR and ERC-20, front-running attempts, double deposit,
deliver by the wrong key, refund by seller, buyer refund before and after `deliverBy` and `refundUntil`, release
timing, re-entrancy, commission pairs), fuzz on amounts and times, invariant "held = sum of open entries". Live
contract tests with real ML-DSA signatures. Integration and e2e: buy, deliver, release; buy, no delivery, buyer
refund; guaranteed refund; seller partial refund; commission; manual path unchanged. QCAI audit on `ShopEscrow`.

**Built and proven so far (2026-12-08/09).** `contracts/src/ShopEscrow.sol` deployed at
`0xf6b66ea6934e5a1e812e8a55c9d87c1b34da3833` (tx `0x38b7d813…`), code equal to the build on both nodes. One
hybrid-signed native transaction paid 1,000 units into it for each token and called `deposit` (QOR `6571C2FF…`, fUSD
`9239CBF6…`, both tier `pqc`); a seller refund signed with ML-DSA-87 sent each back (`7DA86BAD…`, `2F5B4BBB…`), and
`heldTotal` returned to 0. 120 Foundry tests plus invariants; the review's one finding (a delivery recorded after
`deliverBy` could block the undelivered refund) is fixed: `deliver` refuses after `deliverBy`.

**Implementation decisions.**

- **Product record.** Two new fields, signed with the rest: `protection: "escrow" | "direct"` and, inside `refund`,
  `guaranteed: boolean` and `deliverDays` (how long the seller promises to deliver; default 3, at most 90). A record
  without `protection` is read as `"direct"`, so every product published before this keeps exactly its old meaning.
  New products default to `"escrow"`. The editor says in one line what each choice means for the buyer.
- **Terms.** Every reader (buyer's browser, server, deliverer) computes the deposit terms from the signed record and
  the order with one shared function (`escrowTerms`, beside `orderTotal`): `orderRef = keccak256("mzk:ord:" ++ ref)`,
  seller's EVM address, the named delivery agent for instant delivery or none, token, the total, `deliverBy`
  (deposit time + `deliverDays`, read from the chain's clock), `refundSeconds` (`refund.days` when guaranteed, else 0),
  `refundTo` (the paying account's EVM address), `buyerSecretHash` and `salt` (random, made in the buyer's browser and
  kept with the order on that device, like the review secret). The server's answer is checked against them.
- **Paying.** The buyer's browser builds `[MsgSend to the escrow | MsgConvertCoin to the escrow, MsgCrossVMCall
deposit]` (with the "pay with QOR" swap in front when chosen) and signs it with whichever wallet is paying: the
  Mizuhiki wallet (`sendTx`), Keplr or Leap (`sendViaWallet`, our own hybrid encoding) or QoreX (`signAndBroadcast`;
  its adapter refuses only key and account-authority messages; NOT VERIFIED on the real extension until checked).
  The memo stays `mzk:ord:<ref>`. A hand-sent payment cannot call the contract, so that path is a direct payment and
  the checkout says so.
- **Knowing it was paid** (`paidOnChain`, escrow form): the deposit transaction read on both nodes holds the transfer
  to the escrow and the `deposit` call whose terms equal the recomputed ones, code 0; then the entry is read from the
  contract on both nodes: status Held (or later), held amount, seller. The indexer finds escrow payments with one
  `tx_search` for cross-VM calls to the escrow per pass and links them by memo, as it links direct payments.
- **Delivering.** After the sealed delivery is posted, the deliverer records `deliver(id, deliveryHash)` through the
  relay, signed with the seller's or the agent's key. An order shows "delivered" to the buyer only once the chain
  has the record; a record that cannot be made before `deliverBy` is reported to the seller.
- **Releasing.** `release` needs nobody's key and pays only the seller: the API's keeper calls it through the relay for
  due entries (and the seller's dashboard and the delivery agent do too when they see one), on the relay's unsigned
  budget.
- **Refunds.** The seller's refund sheet signs `refund(id, amount)` for escrow orders (the old `-r` transfer stays for
  direct ones). The buyer's receipt shows "Get my money back" when the contract allows it: `refundUndelivered` after
  `deliverBy`, or `claimRefund(id, secret)` in a guaranteed window. Both pay only `refundTo`, so the relay carries them
  without a session, on a small per-network budget; the buyer can also send it themselves.
- **fUSD comes back as its ERC-20.** A refund or release in fUSD credits the ERC-20 form. The wallet screens show both
  forms as one fUSD balance and turn the ERC-20 part back into the bank coin (`MsgConvertERC20`) in the account's
  next transaction, or on "Move to wallet balance".
- **Old orders and commissions.** Orders paid before this keep the direct flow. A commission makes two entries (deposit
  and the rest) with the same terms otherwise; a call releases after its booked time plus any guaranteed window.

### W7.5 The spare key's wait kept by a contract

**Today.** The 48-hour wait and the owner's cancel are a timestamp in our database; the server releases the pieces
when it passes (8d; `services/api/src/routes/recovery.ts:715`, `:855`). `THREAT_MODEL.md:42` says a dishonest server
could release early or hide the alarm.

**Design: `RecoveryVault` (Solidity, `PqAuth`).**

- `open(owner, attemptId, oneTimeKeyHash)`: unsigned, made when a new device starts recovery (the one-time key's hash
  binds the attempt to that device).
- `approve(attemptId, contact)`: ML-DSA-signed by a contact after comparing the six words; counted against the
  threshold the owner set on chain (`setContacts(owner, contactsHash, threshold)`, owner-signed, changed whenever the
  pieces are re-split). When approvals reach the threshold the wait starts at block time.
- `veto(attemptId)`: ML-DSA-signed by the owner, any time before release ("It wasn't me").
- `finalize(attemptId)`: anyone, after 48 hours, if not vetoed.
- **The piece moves only after the chain says so.** A contact's device approves on chain at once, and seals its piece
  to the one-time key only after it reads `Released` for that attempt on two nodes (the CapsuleVault pattern,
  `apps/web/src/capsules/engine.ts:666`). Our server can no longer hand pieces over early or hide a veto: it never
  holds a piece that is not already released on chain. The contact is reminded by web push at release time and the
  app finishes the hand-over on its next open; the requester sees each piece arrive.
- **Test recovery** keeps its no-wait path (owner signed in, nothing released to anyone else) and never touches the
  vault.
- **Honest limit, on screen:** recovery now needs each contact to come back once after the wait (or keep the app open);
  that is the price of the server no longer being trusted with the timing.

**Tests.** Foundry: threshold counting, a contact approving twice, a removed contact, veto before and after the
threshold, finalize early, finalize after veto, a re-split during an attempt. Integration and e2e: a real recovery
with three contacts in separate contexts and a shortened wait on a local chain stand-in; the live contract with the
full 48 hours is PENDING by design, as today.

**Built and proven (W7.5).**

- Chain: `packages/chain/src/recovery.ts` reads attempts, setups and approvals from storage on both nodes (layout
  pinned by `packages/chain/test/layout.test.ts` against `forge inspect`) and writes `setContacts`, `approve` and
  `veto` signed by the owner or contact; `open` and `finalize` go through the relay without a session
  (`ANONYMOUS_CALLS`), or from a funded sender.
- Owner: sealing pieces records the contacts and threshold on the vault first, numbered past both the server's and
  the vault's version (a re-split whose save failed leaves the vault ahead); `PUT /owner/recovery/pieces` refuses
  pieces whose version, threshold or contact list the vault does not hold. Pieces made before the vault are moved onto
  it when the owner opens the spare key page (`recordContactsOnChain`, nothing re-split). "It wasn't me" vetoes on
  chain, then cancels on the server.
- New device: opens the attempt bound to its one-time key, then posts the request naming it; the server refuses a
  request for an owner on the vault without a matching open attempt under the current version. Status, approvals and
  release time shown on every screen are the contract's.
- Contacts: "They match, approve" signs the approval; the piece is refused by the server and by the contact's own
  device until both nodes read `Released`; on the next app open after the release the device hands it over by itself.
- Keeper (`services/api/src/lib/recoveryKeeper.ts`, beside the escrow keeper): records due releases through the relay
  and tells the contacts (live event and web push).
- Requests with no attempt (test runs, accounts not yet moved onto the vault) keep the server-kept path.

Proof: `services/api/test/integration/recovery.test.ts` on testnet, 9/9: pieces refused until on chain, NO_ATTEMPT
for a missing or foreign attempt, approvals counted, a stranger's approval and veto refused, pieces refused before the
release, the owner's veto cancelling, a re-split superseding an attempt and the removed contact refused, the server's
2-second timer ignored for a contract wait. The one simulated step is the release itself in the after-release test
(the chain read reports that attempt released); the contract's release rules are Foundry-tested. The live 48-hour
release is `tests/e2e/specs/recovery.after-wait.spec.ts`, run once the wait started by `recovery.spec.ts` has passed.

### W8 QoreX buyers and readers, without waiting for QoreX

**Facts checked (2026-12-09/10, real QoreX 0.4.2 and testnet).** QoreX refuses `MsgCrossVMCall` and `MsgConvertCoin`
("cannot show what … does"), and refuses `MsgRegisterKEMKey` from any site ("managed by the wallet itself, not by a
website"; `qorechain-docs/docs/qorex/dapp-integration.md#wallet-only`); it offers pages no decryption. It signs a plain
`MsgSend` and `signArbitrary` (hybrid, ML-DSA-87 half included). A plain bank send of QOR to an address with no code
credits its EVM balance (1 uqor = 1e12 wei); a contract later created there with CREATE2 by a native cross-VM call
holds and can move it (probe tx `FEB99844…`, `qa-evidence/2026-12-09/w73/create2-probe.ts`). Bank fUSD sent the same
way stays on the bank side (ERC-20 balance 0), so this cannot carry fUSD.

**W8.1 Escrow for QoreX buyers, QOR products: one-time deposit addresses.** A new contract, `EscrowDepositAddresses`,
next to the unchanged `ShopEscrow`:

- `addressOf(terms)`: the CREATE2 address of a `DepositProxy` whose salt is the hash of the escrow terms. It is fixed
  by the terms, so nobody can take or redirect what is paid there; the buyer's browser computes it locally from the
  proxy's code (never from a server or one node) and checks it against the contract.
- The QoreX buyer signs one plain `MsgSend` of the order's QOR to that address (memo names the order).
- `open(terms)`, callable by anyone (our keeper, through the relay): creates the proxy there. Its constructor hands
  exactly `terms.amount` to the escrow and records the deposit in one call (`depositFor`, which reverts as a unit), and
  sends anything else (an overpayment, or everything if the terms are refused or the amount did not arrive) to
  `terms.refundTo`, the buyer. Money is never left at the address; a later stray send there is swept back to the buyer
  by `sweep()`.
- Server and app: `/orders/:ref/tx` takes the send and the terms; the address must be `addressOf(terms)` and the terms
  must honour the order's offer (`escrowTermsProblem`); the keeper opens due addresses; the deposit is read from the
  open transaction on both nodes and counts like any other escrow deposit.
- fUSD products bought with QoreX stay paid straight to the seller, said before paying (bank fUSD cannot reach a
  contract without `MsgConvertCoin`).

**W8.1 as built.** `EscrowDepositAddresses` `0x2741d40e…` (tx `0x2291ca7a…`, block 11598392; an earlier build at
`0xbd86f1aa…` was replaced before use so that `open` became repeatable). Decisions taken while building:

- The checkout announces the address (`POST /orders/:ref/escrow-address`, terms checked against the order: its
  reference, seller and QOR) before QoreX signs, and refuses to pay if that fails, so no money is ever sent to an
  address our keeper is not watching. The keeper reads every announced address for 14 days (`transfer.recipient`
  search; unopened every minute, opened hourly), stores what arrived (`storeDeposit`, checked on chain) and opens it.
- A payment counts only from a send to exactly `addressOf(terms)` by the account `terms.refundTo` names, and only once
  the escrow entry exists (`readDeposit(hash, viaAddress)`); until then the order shows it as `pending`, and a delivery
  refuses it. Opened with no entry (late, short) it is `returned`. Deliverers get the terms in the order view and check
  each against the chain themselves (`paidOnChain` with `viaAddress`).
- `open` called again on an opened address returns whatever arrived since to the buyer (`Swept`), so a late or second
  payment comes back without the buyer's key; the keeper does it when the hourly read finds a balance there.
- `open` is relayed without a session and as a keeper call (`relay.ts`); it can pay only the escrow entry or the buyer.
- The buyer's escrow box shows a waiting payment, the one-time address on the explorer, and "Move it in now" (the same
  `open`, from the browser through the relay).
- Tests: Foundry 11 (fuzzed), unit (address vector read from the deployed contract), and testnet integration in
  `services/api/test/integration/shop.test.ts` (paid, pending, opened, delivered and released; wrong payer; short;
  late; announced and found with no report; a late second send returned).

**W8.2 Reading at /open: a reader key the wallet vouches for.** At /open the browser makes a QoreSeal key pair (kept in
this browser's storage, with a printable backup) and the holder signs, with QoreX `signArbitrary`, a reader card naming
it: address, keys, issued time, site. Our server keeps the card; a sender's browser verifies it against the address's
ML-DSA-87 key on both nodes (proven possession) and seals to it (hybrid) in addition to, or instead of, the on-chain
ML-KEM key. The holder then opens items on /open with that key. The card's signature is the same proof the chain's own
key registration rests on (the account's ML-DSA-87 key); revoking is a newer card.

**W8.2 as built.** `packages/chain/src/readerCard.ts`: a reader card is our own signed text ("Mizuhiki reader card
v1": what signing does, site, chain, address, SHA3-256 of the ML-KEM-1024 key, X25519 key, time), carrying the full
ML-KEM-1024 key, because QoreSeal's recipient card binds to an ML-KEM key on chain that a QoreX address cannot publish
from a site. `verifyReaderCard` checks the site against this deployment's hosts, the key against its hash, and the
wallet signature (`verifyMessage`, ML-DSA-87 half required) against the address's proven key read on both nodes.

- Server: `reader_cards` (one per address), `GET/POST /reader-cards`; a card is stored only after the same check,
  only over an older one (one conditional upsert), never for a Mizuhiki account, and not dated ahead. The drop route
  takes hybrid messages with files for an address with a card; without one, ML-KEM-only messages as before.
- Senders (web and `@mizuhiki/send`): Mizuhiki card first, then the reader card (mode `reader`, sealed hybrid, files
  allowed), then the on-chain ML-KEM key. The receipt says which.
- /open: after the wallet sign-in, "Make my reader key" shows 12 words once (PDF sheet), asks for three of them back,
  and has QoreX sign the card; the words are kept wrapped by a non-extractable browser key, as buyer keys are, and
  bring the key back on another device. Items sealed to it open in the page, files included; others are saved as
  envelopes. A new key replaces the card; older items need the older words.
- Not prevented, and said in THREAT_MODEL: our server can withhold the card (senders then use the on-chain ML-KEM key
  or refuse) or serve an older card of the same holder (still the holder's own key).

**Tests.** Foundry for the deposit contract (address equals CREATE2; exact deposit; over-, under- and wrong-token
payments refunded; refused terms refunded; second open refused; sweep; id parity with ShopEscrow). Integration on
testnet (deposit address paid by plain send, opened by the relay, counted). Unit for the reader card. Live e2e with
the real QoreX for both.

### Order and gates

W7.1 first (every later contract write rides on it), then W7.4 and W7.5 (new contracts, one deploy, one QCAI run),
then W7.3, then W7.2 (it shows the others off). Each item runs the engineering loop; contracts get Foundry with fuzz
and invariants, live tests with real ML-DSA signatures, the security review and QCAI before the live site moves; the
Q-Day Drill is re-run after W7.1 and after the deploy; CBOM, `pnpm verify`, README, `/judge`, tour and the fest text
are updated last.

### Probe transactions (testnet, 2026-12-08)

`019A6365…1FE0` cross-VM call, tier pqc; bad-calldata and funds-carrying cross-VM calls refused in simulation;
`A5C0F45B…` and `915DFF2C…` bank sends to a contract and a fresh address (10^12 wei per uqor); `DDAE7476…` bank
send of fUSD (ERC-20 balance unchanged); `70ACEBB9…` `MsgConvertCoin` to another address (ERC-20 balance 1).

## 9. Sources behind the facts used here

- QoreSign 0.2.0 source: `repos/qoresign/packages/ts/src` (`sign.ts`, `message.ts`, `network.ts`, `siwq.ts`).
- QoreSeal 0.1.0 source and spec: `repos/qoreseal/packages/ts/src`, `repos/qoreseal/spec/qoreseal-v1.md`.
- EVM window rules: `repos/qorechain-sdk/packages/ts/src/pqc/evm-window.ts` (nonce advance, `maxValue` includes fees, 17,280-block cap, rotation closes the window).
- QoreX page API: the `integrate-qorex` skill and `repos/qorex-integrations`.
- Live chain facts: spec section 10 (transactions listed there); `get_chain_info` on testnet (sign-bytes v2, PQC precompiles active, min gas price 0.1 uqor).
- AMM: docs.qorechain.io/architecture/amm; `repos/qorechain-sdk/proto/qorechain/amm/v1`; `repos/qorechain-core/x/amm`.
- Wallet adapter 0.6.0: `repos/qorechain-wallet-adapter` (README, `src/index.js`, `src/recovery.js`, `src/signbytes.js`).
