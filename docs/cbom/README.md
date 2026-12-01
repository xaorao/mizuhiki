# Cryptography bill of materials

Every algorithm, protocol and cryptographic library Mizuhiki uses, and where: a CycloneDX 1.6 CBOM made with
[QoreScan](https://docs.qorechain.io/developer-tools/qorescan) (QoreChain's own tool) plus an inventory of the off-chain
code that QoreScan does not read. `pnpm cbom:check` keeps it true.

| File                                                         | What it is                                                                                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`cbom.json`](cbom.json)                                     | The CBOM: QoreScan's findings merged with the inventory. Every algorithm carries the file and line of each use.                                  |
| [`crypto-agility.md`](crypto-agility.md)                     | How each algorithm could be replaced, and what is hard.                                                                                          |
| [`qorescan.snapshot.json`](qorescan.snapshot.json)           | QoreScan 0.1.0's own output, unedited: the contracts, three accounts, six TLS endpoints and QoreChain's network settings, on the date inside it. |
| [`tools/cbom/inventory.mjs`](../../tools/cbom/inventory.mjs) | The hand-written part: which lines of our code use which algorithm and why, and every library that carries cryptography.                         |

## What is in `cbom.json`

- `crypto/algorithm/*`: each algorithm, with its standard, NIST category, classification and the evidence (file and line, or endpoint) where it is used. ML-KEM-1024, ML-DSA-87, X25519, secp256k1, Ed25519, AES-256-GCM, SHA-256, SHA3-256, SHAKE256, Keccak-256, HKDF, PBKDF2, HMAC, the platform random generator, and the algorithms QoreScan saw on the TLS endpoints.
- `crypto/protocol/*`: how they are combined. The sealed-item envelope (QoreSeal), signed records, contract action authorisation, Sign In With QoreChain, the device vault, Web Push, native-lane signing, and one entry per scanned TLS endpoint.
- `crypto/key/*` and `crypto/certificate/*`: the account keys QoreScan read from QoreChain (public keys only) and the certificates the endpoints presented.
- `lib/npm/*` and `lib/runtime/*`: every cryptographic package in `pnpm-lock.yaml` with its version, and the platform's Web Crypto, WebAuthn and `node:crypto`. Each says which algorithms it provides.
- `contract/*`: the three deployed contracts, with address, deploy transaction and code hash, and the algorithms they rely on.
- Properties named `qorescan:*` were written by QoreScan; properties named `mizuhiki:*` come from our inventory.

## What `pnpm cbom:check` fails on

It reads files and never the network; CI runs it on every push (the `cbom` job in [`ci.yml`](../../.github/workflows/ci.yml)).

- The committed `cbom.json` differs from what the tree now produces. Run `pnpm cbom:build` and review the diff: it is the list of cryptographic uses that appeared, moved or went.
- A line of raw cryptography (Web Crypto, `node:crypto`, a hash, signature or key-derivation call, WebAuthn, Web Push, Solidity hashing or a precompile call) that no inventory entry names. A new hash or cipher cannot arrive unnoticed.
- A package imported by product code that is neither in `libraries` nor in `nonCryptoPackages`, an import path of a listed library that is not listed, or a cryptographic-looking package in `pnpm-lock.yaml` that is neither in `libraries` nor in `lockIgnore`.
- An inventory entry that matches no code any more.
- A `cbom.json` that is not a valid CycloneDX 1.6 BOM (checked against the schema in the pinned `@cyclonedx/cyclonedx-library`), or has a dangling `bom-ref`.
- An algorithm the CBOM lists that `crypto-agility.md` has no row for.
- In CI, QoreScan scanning `contracts/src` again and finding something other than the snapshot holds.

Test code (`**/test/**`, `*.test.ts`, `tests/e2e`) is out of scope; operational scripts (`tests/testnet/src`, `tools`) are in.

## Commands

| Command           | What it does                                                                                                                                                                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm cbom:check` | The check above.                                                                                                                                                                                                                                                                       |
| `pnpm cbom:build` | Rewrites `cbom.json` from the snapshot, the inventory, the code and the lockfile. Refuses while anything is unclassified.                                                                                                                                                              |
| `pnpm cbom:scan`  | Runs QoreScan (the `qorescan` binary on `PATH`, or `QORESCAN=/path`) against the contracts, the three accounts, the TLS endpoints and the testnet, and rewrites the snapshot. Needs the network. Run it when the contracts, the endpoints or QoreChain change, then `pnpm cbom:build`. |

Install QoreScan from [its repository](https://github.com/qorechain/qorescan) (`go install github.com/qorechain/qorescan/cmd/qorescan@v0.1.0`, or `npx @qorechain/qorescan`).

## What it does not establish

- QoreScan is an inventory aid, not a certification. This CBOM lists what is used; it does not say that any of it is used correctly. For that, see [THREAT_MODEL.md](../../THREAT_MODEL.md) and [SECURITY_REVIEW.md](../../SECURITY_REVIEW.md).
- The snapshot is a moment in time. Nothing re-scans the live network automatically, so a change on QoreChain or at a TLS endpoint shows up only when someone runs `pnpm cbom:scan`.
- The offline check is text matching, as QoreScan's Solidity scan is. It does not follow imports, and a use through an alias it has no pattern for is missed until a pattern covers it. It cannot see cryptography inside a dependency beyond the lockfile's names.
- QoreScan 0.1.0 sees the contracts' `pqcVerify` and `pqcKeyStatus` addresses (`PqAuth.sol` lines 18 and 19) but not the calls made through them, because it blanks string literals and does not follow constants. The inventory adds the call sites ([`PqAuth.sol`](../../contracts/src/PqAuth.sol#L51), [`#L75`](../../contracts/src/PqAuth.sol#L75) and the two key-status calls).
- The API's hostname in the snapshot is a Cloudflare quick tunnel and changes whenever the tunnel restarts; `pnpm cbom:scan` reads the current one from the live site's `deployment.json`.
- Not scanned: the database at rest, the Cloudflare tunnel's connection from our machine, push services, `api.anthropic.com`, and the relay and sponsor accounts.
- The schema files used to validate come from the pinned `@cyclonedx/cyclonedx-library` (Apache-2.0).
