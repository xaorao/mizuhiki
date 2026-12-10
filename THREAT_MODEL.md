# Mizuhiki threat model

What we protect, who might attack it, and how each attack is stopped or, where it cannot be, how its cost is stated to the user. The promises this must keep are the security statements shown in the product:

1. Everything sent to a page is sealed on the sender's device. Mizuhiki cannot read it.
2. Addresses, payment amounts and timing are public on chain. Contents are not.
3. If you lose your phrase and have no spare key, your sealed items cannot be recovered.
4. Anyone with an invoice link can read that invoice.
5. A room member you remove keeps what they already saw.
6. QoreSeal is version 0.1.0 and its design is awaiting an external review.
7. Shop delivery uses a delivery helper that can read the files it delivers (only for products the seller switches to Instant delivery).
8. Anyone with a private status link can read the replies behind it. Mizuhiki cannot, and cannot get a lost link back.

## Assets

| Asset                                                                                                           | Why it matters                                                   |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Sealed contents (messages, files, form answers, invoice details, notes, room messages, products, capsule files) | the product's core promise                                       |
| The owner's phrase and derived keys                                                                             | full control of the account and every sealed item                |
| Name → address binding and the recipient card                                                                   | if forged, visitors seal to an attacker                          |
| Page manifest                                                                                                   | if forged, a page could ask for payment to an attacker's address |
| Capsule plan and timing                                                                                         | early release or blocked release harms the owner or the family   |
| Room membership and epoch keys                                                                                  | removed members must not read new messages                       |
| Funds (testnet)                                                                                                 | payments go to the address the payer intended                    |

## Attackers and defences

### A1. Our own server (or anyone who takes it over)

Can: read and change everything in the database and blob store, serve modified JavaScript, drop or delay items, see metadata.

- Contents: sealed in the browser before upload; the server has no key. **Stopped.**
- Forged recipient card, manifest or name owner: the visitor's browser reads who owns the name from `MizuhikiRegistry` itself (`assertOwnsName`), then verifies the manifest's hybrid signature against that owner's on-chain ML-DSA key and the card against the on-chain ML-DSA and KEM registries (`resolveOwner`). The same holds for forms, file requests and products, and for every @name an owner types (invoice, compose, passes, rooms, capsules, gifts): the account comes from the chain, not from our server. These reads (who owns the name, the ML-DSA-87 key, the ML-KEM-1024 key, and for rooms and capsules their stored state) go from the browser to two separate public QoreChain nodes directly, never through our API, at one block both have and with the same block hash, and the answers must be identical (ARCHITECTURE 8k). A node that answers differently, claims another head or fails a query refuses the send with nothing sealed; a node that cannot be reached at all is used around only on the person's yes, and a message's receipt says so. Lists our server keeps are proved before anything is sealed to them: a room's member list against its membership hash on chain; join requests by the joiner's and the link key's signatures under an inviter's signed record; capsule guardians and recovery contacts by the owner's newest signed set and each person's signed invite and acceptance. Names shown next to addresses are checked on chain. A shop delivery reads the payment on both nodes. A served old page cannot bring back a revoked pass: senders refuse pages below the floor the owner recorded on chain. Not covered: a device that never saw the newest guardian or contact set cannot tell a rollback to an older one. Both nodes are run by QoreChain, so this guards against one bad or tampered node, not against QoreChain itself. A server that swaps any of them is detected and the page shows a hard error, never a fallback. Page titles and link previews use a record's words only after the web server has made the same check, so changed words never reach a tab or a chat preview. **Stopped.**
- Payment address swap: the pay sheet takes the address from the verified manifest and shows it in full on the review screen. **Stopped.**
- Swap price (Pay with QOR, ARCHITECTURE 8p): a wrong or stale quote cannot cost more than the limit the person saw. The limit is signed into the swap (`max_in`), the pool refuses the whole transaction past it, the price is asked again right before signing and a worse one stops with nothing sent, and the payee is paid exactly the amount due in the same atomic transaction. The receipt is read from the pool's own event on chain. A wallet that edits the fee or memo before signing (Keplr, Leap) is refused, because it would break the post-quantum layer. The recovery code that makes a Keplr or Leap account's ML-DSA-87 key is held in memory only, never stored or sent. **Stopped; a lost recovery code cannot be recovered, and the screen says so first.**
- Serving malicious JavaScript: this is the limit of every web-delivered encryption product, and it is stated plainly on the privacy page. A server that is taken over can serve changed code, and no header can stop that (it would serve changed headers too, which is also why Subresource Integrity adds nothing here). What we do stop is someone else's script running on our pages: a Content-Security-Policy with a fresh nonce on every page (`proxy.ts`) lets only our own scripts run (JavaScript eval refused; WebAssembly compilation allowed for the HarfBuzz font subsetting behind the PDFs the app makes), connections go only to this site, our API, the QoreChain EVM endpoint and the two QoreChain nodes the browser checks keys and owners on, and no third-party script is ever loaded. Only published forms may be framed, because owners embed them on their sites. **Injected scripts stopped; a compromised server stated.**
- Dropping or delaying items: the sender keeps a receipt with the envelope hash; the owner can see gaps against receipts. Denial of service is not prevented. **Stated.**
- Rooms: messages are sealed under the room's epoch key and signed by their author; members' devices check each signature against the author's on-chain key, hide a message whose author was not in the room during that key period, and count a re-uploaded copy once. The member list we serve is checked on the member's device against the membership hash recorded on QoreChain for the current key, and a mismatch is shown as a warning. We cannot read rooms; we can withhold or delay messages, and we could misstate _past_ membership to a device (only the current list is checkable against the chain). The relay checks at upload that the poster is a member but keeps no record of who posted. **Contents stopped; forged membership detected; withholding and past-membership claims stated.**
- Shop: we never hold a product key unless the seller turns on Instant delivery (then the helper holds it, and the product page says so). Whoever delivers checks the payment on QoreChain itself, recomputes the order reference from the stored request (so swapping the buyer's key for ours is caught), prices with the signed records the buyer saw, and refuses an old, lower-priced version paid more than an hour after the seller published a newer one. Product records are signed by the seller and checked in every buyer's browser. We can withhold orders or delay delivery. **Contents and keys stopped; underpaying and key swaps detected; withholding stated.**
- Passes: the pass key's public half reaches senders only inside the owner's signed page, checked in the sender's browser against the owner's key on chain, so we cannot add a reader. The invite is signed by the owner and the acceptance by the holder, each checked against their key on chain; the owner's device seals anything to the holder only after the owner compares six safety words read from the holder's on-chain key (a swapped card or key gives different words). Keys and re-sealed copies are sealed on the owner's device. We can see that a pass exists, its scope, and which items it covers (hashes, times); we can withhold copies. **Readers stopped from being added; key swaps detected; pass metadata stated.**
- The relay (ARCHITECTURE 8j, 8l), which sends owners' signed contract actions: it cannot change or invent one, because the contract checks the owner's ML-DSA-87 signature over the exact action, and it cannot fake a result, because the browser reads the receipt from QoreChain itself and checks the transaction carries exactly this call. It can refuse, delay or give a false reason for any action: whenever it does not deliver, and for a capsule owner's safety actions whatever its reason, the owner is asked whether to send the step themselves (signed again for the same action counter, so only one copy can land), and the browser asks the contract itself, or reads both nodes, before believing a refusal or a "no check-in needed". It can hold a signed action for at most its deadline, ten minutes of chain time; after that the contract refuses it. Within those ten minutes, if the owner signs a second step for the same counter, it chooses which lands. It can try to take a name an owner is claiming, by holding the owner's claim and claiming the name for itself: it must first reserve the name and wait two minutes, while the owner's reservation (made when the name was chosen) is already usable and the owner is asked after 15 seconds to send the claim themselves. Mizuhiki's server never sees a name before it is reserved: availability is read from the chain in the browser. A new room's or capsule's id starts with its creator's address, so it cannot create one under an id it saw first; the cost is that anyone holding such an id (a link, a guardian invite) learns who created it, which members and guardians are shown anyway. **Bounded: no theft, no forged action; delay and refusal are possible, and a held name claim the owner does not answer within about a minute and a half.**
- Recovery (spec 5.13): pieces of the phrase exist on our side only as envelopes sealed to each contact on the owner's device, and answers only as envelopes sealed to the new device's one-time key. We can see who the contacts are and when requests and answers happen. When a recovery starts, the attempt, its wait and the owner's veto are RecoveryVault's on QoreChain, not ours (ARCHITECTURE 8s, W7.5): the owner's device records the contacts and threshold there (ML-DSA-87 signed) before any piece is stored, each contact approves there with their own key after checking six words from the one-time key with the owner by voice, the contract starts a 48-hour wait at the threshold, and the owner's "It wasn't me" vetoes it there. A contact's device hands its piece over only for the attempt it recomputes from the owner and the one-time key, read released on both nodes, for its own piece set and with its own approval, so we cannot release a piece early, un-veto a recovery or swap the key. A no-wait test run is answered only with the owner's signed record naming its one-time key. We can still hide a request from the owner's alarm (the attempt stays visible on chain) or withhold answers. Accounts whose pieces predate the contract are moved onto it the next time the owner opens the spare key page; until then the earlier server-kept wait applies to them. **Pieces, phrase and timing stopped; a hidden alarm and withholding stated.**
- Sealing to any QoreChain address (ARCHITECTURE 8s, W7.3): the sender's browser reads the address's ML-DSA-87 and ML-KEM-1024 keys on both nodes and, with no card, seals to the ML-KEM key alone; a card our server serves is used only if it is the one the account recorded on the registry, so we cannot swap in an older or another card. The holder signs in at /open with a wallet's message signature whose ML-DSA-87 half is checked against the key on chain. We see that an address received something, its size and when; we can withhold it. ML-KEM-only items lack the X25519 layer of hybrid items. **Contents stopped; card swaps detected; withholding stated.**
- Offline reader: its public key reaches senders only in the owner's signed page. Our item list for it is released only to whoever opens a challenge sealed to that key; the items themselves still need the key. **Stopped.**
- Capsules (spec 5.14): contents are sealed per recipient to a fresh seed; seeds exist on our side only as pieces sealed to guardians, and after release as pieces re-sealed to recipients. When a capsule opens is decided by CapsuleVault on QoreChain, not by us; guardians' devices check the owner's signature on the plan, its hash against the chain and the chain's stored status before handing anything over, so a server that swaps recipients or claims an early release is refused. We can withhold envelopes or delay notifications. **Contents and timing stopped; withholding stated.**
- Metadata (who sent to whom, when, sizes): visible to us; envelopes to owners use the anonymous flag; senders are anonymous unless they choose to sign. **Stated at the point of action.**

### A2. A visitor or any outsider

Can: send anything to any page, read public pages and the chain, probe the API.

- Holding a seller's stock or call times with unpaid orders: an unpaid order holds for an hour, and one network address can hold at most three unpaid orders per seller (stored only as a hash). **Reduced.**
- Spam and storage abuse: size caps shown up front, per-recipient and per-IP-hash rate limits, a proof-of-work stamp bound to recipient, size and minute, expiry of stored ciphertext. **Reduced.**
- Reading someone else's items: envelopes are useless without the key; owner endpoints need a SIWQ session bound to the address, checked against the on-chain key. **Stopped.**
- Testing whether a known key is a recipient: owner-bound envelopes use the anonymous flag (no recipient hints). Rooms and passes keep hints by design and say readers are visible to members. **Stopped for owner items.**
- Impersonating a sender: a "signed" badge appears only for a QoreSign hybrid signature over the envelope hash, verified against the signer's on-chain key; unsigned items say "anonymous". QoreX payers show "verified by payment" because the transfer proves the address. **Stopped.**
- A forged reader card (W8.2), so senders seal an address's mail to an attacker's key: every sender's browser checks the card's wallet signature against the address's proven ML-DSA-87 key read on both nodes, its ML-KEM key against the hash it signed, and its site against this deployment's hosts; our server checks the same before storing. **Stopped.** A holder tricked into signing a card on a phishing page: the text says what signing does and "Sign this only on" our host, and QoreX shows the requesting site; a card naming another site is refused. **Reduced**, as for any wallet message signature.
- Our server withholding a reader card or serving an older one of the same holder: senders then seal to the on-chain ML-KEM key (or refuse), or to the holder's older reader key. Confidentiality holds either way (both keys are the holder's); the holder may need older words or another app to read. **Accepted, documented** (no on-chain record of reader cards: QoreX cannot write one).
- Payments to a one-time escrow address (W8.1) taken or redirected: the address is CREATE2 from the terms, so only the entry they describe or the buyer can receive it; opening is anyone's, and late or extra payments go back to the buyer. A tab closed after paying: the address was announced first and the keeper opens it. **Stopped.**
- Malicious files: files open in the owner's browser as downloads or sandboxed previews (images and PDF only, rendered from blob URLs in a sandboxed frame); no HTML or script previews. **Reduced.**
- Replaying a captured envelope or drop: envelopes are content-addressed, duplicates are ignored; contract actions carry nonces. **Stopped.**
- Deleting someone else's stored copy by knowing its hash (security review H1): blobs live while a hold on them is live, every hold belongs to one account and one purpose, and each route adds or releases only its caller's own holds (`lib/holds.ts`). Releasing one's own hold, discarding a draft, deleting one's page or closing one's room never shortens anyone else's copy; bought products stay held for each delivered order even if the seller deletes the product or the page. **Stopped.** Keeping a copy alive needs its hash, and anyone with the hash could already download and keep it, so holding it longer reveals nothing new. **Stated.**
- Blocking someone's recovery (security review H2): a request needs a proof-of-work stamp bound to the name and the request's secret, a full set of open requests never blocks a new one (the oldest request no contact has answered makes room, and answers come only after a contact compares six words by voice), and contacts can turn a request down, which cancels it once too few are left for the threshold. Whether an account has recovery contacts is visible to anyone who tries; who they are is not. **Stopped; existence stated.**
- Using our server to send requests elsewhere (security review L1): push subscriptions are accepted only for the browsers' own push services, and a subscription stays with the account that registered it. **Stopped.**
- Blocking someone's proof by anchoring its fingerprint first (security review M2): anchors live in AnchorBook, one record per account per fingerprint, so an earlier anchor by someone else never stops the author's own, and the certificate lists every account with its own time and transaction. A record proves that account had the document by then, not that it wrote it, and the certificate says so. **Stopped; authorship stated.**
- Getting around per-network limits with a forged X-Forwarded-For (security review L3): the API trusts that header only through the number of proxies set in `TRUST_PROXY_HOPS` (0 by default, when it faces clients directly), so a client cannot pick its own address. **Stopped.**
- Using up a seller's discount code with orders never paid (security review L2): a code's uses count only paid orders and orders still inside their hold. **Stopped.**
- Changing a room's joining rules or message lifetime without being an admin (security review L4): admins only, on the server as in the app. **Stopped.**
- A fake file request, or a real request reworded: the request is a record signed with the owner's ML-DSA key; the API keeps it only if it matches the key on chain, and the uploader's browser checks the record, the page and the name's owner again before showing anything to upload to. A request id under another page's name is refused. **Stopped.**
- Uploading to a closed request or after its deadline: the drop service refuses it ("Nothing was stored") unless the owner allows late uploads, which are stored and marked late. A per-request limit of 60 uploads a minute adds to the per-network limits. **Stopped / Reduced.**
- Learning who else uploaded, or what: nothing about other uploads is served to uploaders; names, notes and file names are sealed (the naming rule runs on the uploader's device). The owner's list shows only counts, sizes and times. **Stopped.**

### A3. A removed room member, pass holder or guardian

- Posting after removal: the relay refuses it, and even if it accepted one, members' devices hide a message sealed after the author's last key period. **Stopped.**
- Reading new room messages: every removal rotates the epoch; the new epoch key is sealed only to remaining members (verified: `UNKNOWN_EPOCH`). **Stopped.** Old messages they already held remain readable to them. **Stated (promise 5).**
- A revoked or expired pass: the owner's device re-signs the page without that pass key, so senders stop sealing to it, the server stops listing new items for it and refuses new copies; a room pass removal changes the room key; a form pass removal takes them off the form's signed reader list. Items already sealed or copied to them remain readable to them, and the revoke screen says so in those words. A sender's browser that loaded the page before the revoke can seal to the old key for up to a minute (its cache); those items are not listed to the holder. **Stopped going forward; kept items stated.**
- A pass holder trying to read beyond the pass: a period key is its own scoped key (one per pass), listed only for its window and kinds; the server lists only the owner's items in that window and kind to the holder; the holder cannot post in a pass room (no send or file rights, checked by the relay) or change anything. **Stopped.**
- A removed guardian: their share is invalidated by re-splitting the capsule key and re-sealing shares to the current guardians. **Stopped going forward.**
- A removed recovery contact: their piece is deleted from our side and a new set is sealed for the others, but the phrase cannot change, so a piece they copied still combines with enough other old pieces. The remove screen says this and points to a new account. **Stated.**
- A stranger claiming to be the owner on a new device: they need the threshold of contacts to answer (each comparing words with the real owner by voice) and then 48 hours during which every owner dashboard shows a red bar with Cancel. Requests are limited to 10 per network per hour and 3 open per account. **Stopped unless contacts are fooled and the owner is away for 48 hours; stated.**
- Guardians colluding early: if a threshold of guardians agree they can combine shares before release. **Stated to the owner at setup.**

### A4. Someone with a stolen classical (secp256k1) key

The Q-Day Drill case: an attacker who can forge or has stolen the classical half.

- Native transactions: the chain requires the hybrid signature, so a classical-only transaction is refused. **Stopped by the chain.**
- EVM transactions: refused without an authorisation window, and a window can be opened only with the post-quantum key. Mizuhiki opens none on a user's account: contract actions are signed on the device and sent by Mizuhiki's relay (ARCHITECTURE 8j). Only if the relay cannot send a step, and the owner says yes when asked, is a window opened for that one step (one transaction, one contract, about two minutes); during it a classical key alone could use that transaction first, costing the owner that step's fee and nothing else. **Stopped by the chain; one-step exposure only on the owner's yes.**
- Through Mizuhiki itself: signing in needs the account's registered ML-DSA-87 key, so the classical key alone gets no session; the relay sends a signed call only for the account that signed it, only to our three contracts and only if the contract accepts it in simulation, so a forged, copied or token-moving call is answered without anything being sent. **Stopped.**
- Our contracts check an ML-DSA-87 signature for every owner and guardian action, whoever sends it, so the classical key alone cannot claim a name, change a room, check in, cancel or approve a capsule. **Stopped.** (Before the relay, an owner's open window let the attacker's reverted calls spend part of its fee budget; with no window on the account that cost is gone.)
- Rehearsed as the fest's Q-Day Drill describes (`pnpm --filter @mizuhiki/testnet drill`, record in `apps/web/public/evidence/qday-drill.json`, served at `/evidence/qday-drill.json`): a fresh account with ML-DSA-87 and ML-KEM-1024 registered, holding QOR, fUSD and a page name. Its classical key makes 136 attempts in seven groups (moving value including governance, IBC and staking-reward routes; taking over keys and authority; the EVM lane including legacy transactions with and without a chain id; the same send in other sign modes; a two-signer transaction with the owner second; the smart-account lane; Mizuhiki's sign-in and relay), every native-lane one classical-only and with a forged ML-DSA-87 signature and sent with a high fee and no dry run, once while the owner is idle and once while the owner records three fingerprints through the relay: 68 attempts in each. Run on 2026-12-01 on the live relay (account qor1cv7dgv6358h46u2rcvlnre53rj9wgre52vr36l, normal transaction D20A0E8F…): 136 of 136 stopped; the owner lost 0 QOR in both phases (its balance before the first attempt and after the last is identical); its three relayed actions were recorded, sent by the relay; 18 of 18 checks of the account afterwards (keys, grants, allowances, delegations, linked keys, code, fUSD allowance, no off-chain approval on fUSD, balances, page name, no window open during or after, no relay transaction for the thief) passed. By reason: 110 stopped by the post-quantum rule itself (codes pqc/20, pqc/21, pqc/234 and pqc/26, or the EVM-window refusal in the same words); 14 by Mizuhiki's own relay, sign-in and contracts; 4 by the smart-account lane's rule that the stolen key is not a linked key; 8 by chain rules that refuse the route for everyone, not for a post-quantum reason: the EIP-712 Web3 extension is not registered on this chain (`unable to resolve type URL`), and a transaction without a chain id is refused at the JSON-RPC and again when wrapped as a native transaction (`sdk/28`). Five controls (each in the record): the owner's own ML-DSA-87 layer makes the Textual construction go through, so the thief's Textual refusals are only the missing signature; Amino JSON and EIP-191 are refused even with the owner's own layer, and the EIP-712 extension is refused for an account with no post-quantum key at all, so those routes are closed for everyone; with the owner first and its own valid signature, the co-signer second is the one refused, so every signer is checked on its own.
- Sealed contents: ML-KEM-1024 hybrid with X25519; breaking the classical half alone does not open them. **Stopped.**

### A5. A lost or stolen device

- Lost device: the phrase restores everything on a new device; with no phrase and no spare key the data is gone. **Stated (promise 3).**
- Stolen, locked device: the vault is wrapped under the passphrase (PBKDF2-SHA-256 600k) or a passkey; the attacker must guess the passphrase offline. Minimum passphrase strength is enforced with a strength meter. **Reduced.**
- Stolen, unlocked device: keys are in memory only while unlocked; idle lock and "Lock now". **Reduced.**
- Recovery contacts: the phrase splits 2-of-3 with Shamir; any single contact learns nothing; the shares are sealed to each contact's key. **Stopped below threshold.**

### A6. The network and the chain endpoint

- Tampered chain answers: a node could lie about a key, who owns a name, a room's members or a capsule. Mitigation: every read that decides who something is sealed or released to is made by the browser itself on two QoreChain nodes at one agreed block, and the answers must be byte for byte the same (ARCHITECTURE 8k); a card's ML-DSA signature must also match the key read that way. Both nodes are run by QoreChain, so QoreChain lying the same way on both could still redirect seals. Balances, sequences, broadcasts and the proof page's reads go straight from the browser to QoreChain's REST and RPC, never through our server. **Reduced, stated.**
- Reorgs and finality: payments count as paid only after the transaction is committed with code 0. **Stopped.**

### A7. The delivery agent (opt-in)

Can read files of products the seller switched to Instant delivery. **Stated (promise 7)** on the product page and in the seller's settings. Default is seller-device delivery, which the agent never sees.

### A8. The crypto itself

QoreSeal 0.1.0 has had no external review; our chunked file sealing is our own construction on AES-256-GCM. Both are named on the security page. **Stated (promise 6).**

### A9. Someone draining the starter grant (testnet sponsor)

The sponsor sends 0.3 test QOR once to a new account so sign-up needs no faucet (ARCHITECTURE 8h).

- Asking twice for one account: one row per address, claimed before the send, so two requests at once cannot both be
  paid; an address that has ever been on chain or holds any QOR is refused. **Stopped.**
- Asking for an address you do not control: the request must carry that address's classical-key signature over a
  one-time challenge from our server; a reused or expired challenge is refused. **Stopped.**
- Many fresh keys from one network: a proof of work per request (18 bits by default), 6 requests per 10 minutes and 5
  grants a day per network address. **Slowed.**
- Many fresh keys from many networks: the global daily cap (300) bounds the loss at 60 test QOR a day, which has no
  value. **Bounded.** When the cap or the sponsor's balance runs out, sign-up falls back to the faucet with that reason.
- Learning who signed up from where: the network address is stored only as a keyed hash (HMAC with a secret derived
  from the sponsor's phrase), which cannot be brute-forced back without that secret. **Stopped.**
- The sponsor's key: on the server only, git-ignored, testnet only (the chain configuration is the testnet by type).
  Taking the server takes the remaining test QOR, nothing else: the sponsor holds no one's data and signs nothing for
  anyone. **Bounded.** Tests: `services/api/test/integration/grants.test.ts`, `tests/e2e/specs/signup.spec.ts`.

### A10. Replies to anonymous senders (ARCHITECTURE 8n)

A visitor with no account keeps a private status link (`/status/<id>#k=<seed>&o=<owner>`) for a message, files uploaded to a
file request, or the answers to a form; the owner answers from the inbox, or for a form from the results panel. The seed makes a
reply key pair and the id in the visitor's browser and exists only in the link's fragment. The reply key's public half travels
inside the sealed item (the message, the upload or the form answers). The three doors share every rule below.

Our server (or anyone who takes it over):

- Reading a message or a reply: sealed in the browser; the reply key comes from a seed the server never receives (a fragment is
  never put in a request or a Referer, and `referrer: no-referrer` is set on the page). Tests: the seed is in no request the
  visitor's browser made (e2e, every request recorded); the database holds only the hash of the id. **Stopped.**
- Forging a reply: sealing to the visitor needs the reply public key, which is inside the message sealed to the owner; and any
  reply it made up would fail the visitor's check of the owner's hybrid signature against the owner's ML-DSA-87 key on QoreChain,
  made on both nodes in the visitor's browser. A reply signed by any account other than the one in the link is refused. **Stopped;
  nodes that cannot be reached show "Not checked yet", never "Verified".**
- Attaching its own, or someone else's, status to a message, an upload or a form answer: a status is registered only by the request
  that stored the envelope (or an exact replay of it); one status per envelope and per id; only for those three kinds of drop (every
  kind an account sends, or the owner files for themselves, is refused with nothing stored); a request or form that refuses the
  drop (closed, ended, missing, flooded) stores nothing and so keeps no status. The owner's reply signature names the status the server
  registered, so a sender who puts another id inside the message cannot make a reply land anywhere but the status they registered.
  **Stopped.** (Tests: `replies.test.ts`, `replies.uploads.test.ts`.)
- Withholding: it can delete a status or a reply, or say nothing is there; the visitor sees the same page as for an expired link.
  Denial is not prevented. **Stated.**
- "Delivered" and "Opened" are the server's word, not proof: it could show or hide either. The only proof the owner read a
  message is a reply, signed by the owner and checked against the chain. The page says "Opened" only while the owner allows it,
  and the owner can withdraw it; this is the server's enforcement of the owner's choice. **Stated.**
- Metadata: it sees the status id of every look-up, the owner's address, whether what arrived was a message, an upload or a form
  answer (it already stores that kind, the status answer repeats it so the page can say "files" or "answers", and the holder of
  the link chose it), which of an owner's form answers carry a status (the results list says so, to the owner), when the message arrived, when it was opened (recorded only
  while the owner lets senders see opens, so turning that on later reveals nothing from before) and when replies were stored, their sizes, and each look-up's network address. A visitor is
  anonymous to the owner, not to us: later visits from one network address can be tied to the send from it. **Stated.**
- Logs: the API never writes a status id or a status look-up's network address to its log (the id is replaced by `:id`). The
  tunnel in front of it and the website's host keep their own access logs, which carry the path. **Stated.**

Someone who holds a status link (forwarded, copied into a chat, read from a shared computer's history or a synced browser):

- Can see the status and read every reply, because the key is the link. The receipt says so beside the link; it is promise 8. They
  cannot send, reply, change the status or read the original message (it is sealed to the owner only). **Stated.**
- Guessing a link: 128-bit ids; every unknown, malformed or expired id gets one answer; 60 look-ups a minute per address; the
  status route never confirms that an id ever existed. **Stopped.**
- A lost link is lost: nothing on our side can recover the key, so a reply is unreadable. The receipt says this; closing it
  before the link is copied, saved or opened asks once. **Stated.**

Others:

- A hostile sender: the owner's reply is sealed to the key the sender named, so the sender can read it (that is the point); the
  owner's quote of the message is of what the sender wrote. A malformed reply address is refused before anything is sealed
  (lengths and the ML-KEM-1024 encapsulation-key check). Up to 20 replies per message, counted under a lock so replies sent at once cannot pass it; 60 reply posts an hour per owner. **Bounded.**
- A pass holder (accountant) who reads messages of a period, or a form's extra reader, can read the reply address and seal to it,
  but cannot post (the route needs the owner's session) and cannot sign as the owner, so the visitor's check refuses it. **Stopped.**
- A form answer or upload with a damaged reply address: the owner's results parser ignores a malformed one (it never stops the
  answers opening) and the reply is offered only after the same length and ML-KEM-1024 key checks as for a message. A respondent
  can only damage their own answer. **Stopped.**
- A form embedded in another site's frame: the link card is shown inside the form's own frame (`embed.js` sends no
  messages in or out of the frame), which the embedding site's scripts cannot read. Copying may be refused by the browser inside
  a frame; the card then says to select the link and copy it by hand (the link is shown in full, selectable). Whether a browser
  lets "Save" and "Open" work inside a given site's frame is not something we control or have tested. **Stated.**
- Losing the link by following the ending: an ending that redirects by itself (or has a button off the page) would drop a
  respondent's only copy of the key. While they hold a link they have not kept, the redirect waits for them and the first click
  off the page asks once; with the switch off nothing changes. **Stopped (usability).**
- The owner's own device or session compromised: it holds the keys that sign replies, as for every other signed action (A5). **Stated there.**
- Metadata the owner chooses to share: "Opened" reaches the sender only while Settings, Replies, "Show when I open their message"
  is on (off by default). **Owner's choice.**

### A11. Sending from outside the app: the command, the library and the embeddable button (ARCHITECTURE 8q)

`@mizuhiki/send` makes the checks the app makes (the name's owner, the page's and the card's signatures, the sealing key, the
page floor, each against both QoreChain nodes) before it seals; the command and the library run on the sender's own machine, the
button's frame on our origin.

Our server (or anyone who takes it over):

- Swapping the owner, the page, the card or a reader the page lists: each is compared with QoreChain's answer, and the send is
  refused with the reason. Tests: a server that names another owner, changes the page after it was signed, serves another
  account's card or another owner's page, each refused with nothing stored, against the real API and testnet
  (`services/api/test/integration/send.test.ts`); every refusal state offline (`packages/send/test`). **Stopped.**
- Answering a drop with a different hash than what was sealed: the receipt is refused. **Stopped.**
- An API address other than the one meant: the command takes it from the site's `/deployment.json` or the person's `--api`. What
  travels is sealed and the keys come from QoreChain, so a wrong API cannot read or redirect a message, only withhold it; a
  non-https address is refused unless it is on this machine. **Reduced.**

A website that embeds the button:

- Trust in our script: `embed/send.js` runs in the embedding page's own origin, so the page trusts Mizuhiki's site to serve it
  honestly, as with any third-party script. A site that wants to pin it uses `embed/send.v1.js`, which never changes, with the
  Subresource Integrity hash in the README; a unit test holds the README's hash to the file. **Reduced** (a site that loads the
  unpinned script trusts our site).

- Reading what a visitor types or attaches, or the sealed bytes: the sealing runs in a frame from our origin (sandboxed, a
  different origin from the page), so the page cannot reach into it; the page is told only to close the dialog, and that message
  is accepted only from the frame's own window and our origin. The frame never uses an account on the device and sends
  anonymously. Test: the page's text never holds what was typed, and `contentDocument` of the frame is null (Chromium, Firefox).
  **Stopped.**
- Changing or hiding what the dialog says: the dialog's bar and the frame are inside shadow roots and a frame the page cannot
  restyle; the bar names Mizuhiki and the frame names the recipient. A website that does not load our script can show anything
  it likes, as with any link. **Reduced.**
- Framing the send frame to trick a click (clickjacking): it can be framed by any site, like a form. All it can make a visitor do
  is send something they wrote to the owner named in the address, and the frame says whom. **Bounded.**

## Things we explicitly do not claim

- That metadata is hidden from us.
- That a removed member forgets what they saw.
- That screenshots can be prevented.
- That web delivery of the app is immune to a compromised server.
- That "Delivered" or "Opened" on a status link is proof. They are our server's word; only a reply signed by the owner proves the owner read it.
- That a capsule is a cryptographic time lock. It is a threshold-and-wait lock enforced by guardians and a contract.

## How this is checked

- Unit tests for every crypto path, including tampering (flipped bytes, reordered chunks, wrong purpose, wrong AAD).
- Contract tests for bad signature, replay, wrong signer, wrong contract, wrong chain, expired windows, on Foundry and again on testnet with real ML-DSA-87 signatures.
- End-to-end tests where a removed member, an outsider and a revoked pass holder each try to open what they must not.
- A server-compromise test: a modified card and a modified manifest served by a tampered API must produce a hard error in the visitor's browser.

### The published stolen key

The account in `apps/web/public/evidence/stolen-key.json` is safe only while QoreChain refuses anything signed with its
classical key alone. Never open an EVM authorisation window for it, never grant from it, and never send real funds to its
address on any network: on a chain without that rule, anyone can take them. Its fUSD has no off-chain approval
(`permit`), checked on chain. **Stated.**
