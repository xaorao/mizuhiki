// The hand-written part of the cryptography inventory: every algorithm, protocol and library Mizuhiki uses, and which
// lines of the repository use each one. tools/cbom/build.mjs expands it into CycloneDX 1.6 components and merges it with
// QoreScan's scan of the contracts, the deployed accounts and the TLS endpoints (docs/cbom/qorescan.snapshot.json).
//
// A "use" is a file glob and a pattern: every code line in a matching file that matches the pattern becomes one piece
// of evidence (file and line) for that asset, so line numbers are never typed by hand. A use that matches nothing, or a
// line of raw cryptography (scan-source.mjs) that no use covers, fails `pnpm cbom:check`.

const use = (files, pattern, role) => ({ files: [files].flat(), pattern, role });

// ---- algorithms ------------------------------------------------------------------------------------------------------

const PQ = "post-quantum";
const VULN = "quantum-vulnerable";
const SYM = "symmetric";

/** key, then the CycloneDX facts; the classification and NIST IR 8547 wording follow QoreScan's catalog. */
const alg = (id, name, f, uses) => ({ kind: "algorithm", id, name, ...f, uses });

const ALL = "**";
const TESTNET = "tests/testnet/src/*.ts";

export const algorithms = [
  alg(
    "ml-kem-1024",
    "ML-KEM-1024",
    {
      primitive: "kem",
      parameterSet: "1024",
      functions: ["keygen", "encapsulate", "decapsulate"],
      classical: 256,
      nist: 5,
      oid: "2.16.840.1.101.3.4.4.3",
      standard: "FIPS 203",
      family: "ML-KEM",
      class: PQ,
    },
    [
      use(
        "packages/core/src/seal.ts",
        /\b(qsSeal|qsOpen)\(/,
        "sealItem and openItem: every sealed item is encapsulated to each reader's ML-KEM-1024 key (QoreSeal)",
      ),
      use(
        ALL,
        /\b(deriveSealKeys|sealKeysFromSeed|generateSealKeys)\(/,
        "a reader's ML-KEM-1024 and X25519 key pair derived from a seed or recovery phrase (QoreSeal, HKDF-SHA-256)",
      ),
      use(
        "apps/web/src/rooms/crypto.ts",
        /\b(sealBatch|openBatch|openEpochKey)\(|\bnew EpochKeyManager\b/,
        "room epoch keys are sealed to each member's ML-KEM-1024 key; room messages are batches under that key (QoreSeal)",
      ),
    ],
  ),
  alg(
    "ml-dsa-87",
    "ML-DSA-87",
    {
      primitive: "signature",
      parameterSet: "87",
      functions: ["keygen", "sign", "verify"],
      classical: 256,
      nist: 5,
      oid: "2.16.840.1.101.3.4.3.19",
      standard: "FIPS 204",
      family: "ML-DSA",
      class: PQ,
    },
    [
      use(
        "packages/core/src/signed.ts",
        /\b(signMessage|verifyMessage)\(/,
        "every signed record (page, card, form, invoice, product, room, receipt, reply...) carries a QoreSign hybrid message signature",
      ),
      use(
        [
          "packages/core/src/seal.ts",
          "packages/chain/src/recipients.ts",
          "services/api/src/routes/pages.ts",
          "apps/web/src/judge/lies.ts",
        ],
        /\bverifyRecipientCard\(/,
        "a recipient card is checked against the ML-DSA-87 key registered on chain before anything is sealed to it",
      ),
      use(
        [
          "apps/web/src/onboarding/setup.ts",
          "services/delivery-agent/src/*.ts",
          "tests/testnet/src/personas.ts",
          "tests/testnet/src/stolen-key.ts",
        ],
        /\bsignRecipientCard\(/,
        "the account signs its recipient card (its X25519 key and the hash of its ML-KEM-1024 key) with ML-DSA-87 and secp256k1",
      ),
      use(
        "packages/chain/src/evm.ts",
        /\bpqSign\(/,
        "signs a contract action digest; the contracts verify it with the pqcVerify precompile (PqAuth, ARCHITECTURE 8l)",
      ),
      use(
        "packages/core/src/roomjoin.ts",
        /\b(pqSign|pqVerify|pqKeyFromSeed)\(/,
        "a room invite link's secret derives an ML-DSA-87 key that signs the join request, which proves the person holds the link; the server sees neither the secret nor the key",
      ),
      use(
        [
          "packages/chain/src/native.ts",
          "packages/chain/src/attack.ts",
          "packages/chain/src/extwallet.ts",
          "tests/testnet/src/*.ts",
        ],
        /\bsignHybrid\(|\bpqKeyFromSeed\(/,
        "native-lane QoreChain transactions carry a hybrid secp256k1 + ML-DSA-87 signature (QoreSign)",
      ),
      use(
        [
          "services/api/src/lib/auth.ts",
          "services/api/src/routes/grants.ts",
          "services/delivery-agent/src/*.ts",
          "apps/web/src/account/AccountProvider.tsx",
          "apps/web/src/lib/starterGrant.ts",
          "tests/testnet/src/qday-drill.live.ts",
          "tests/testnet/src/watch.ts",
          "tests/testnet/src/watch-setup.ts",
          "tests/testnet/src/stolen-key.ts",
        ],
        /\b(signSiwq|verifySiwq)\(/,
        "Sign In With QoreChain: the account proves itself with a hybrid signature over a one-time server challenge",
      ),
      use(
        "services/api/src/lib/auth.ts",
        /\bverifyMessage\(/,
        "a wallet's sign-in at /open: QoreSign message-signing-v1 (QoreX signArbitrary), its ML-DSA-87 half checked against the key registered on chain (ARCHITECTURE 8s, W7.3)",
      ),
      use(
        "packages/chain/src/readerCard.ts",
        /\bverifyMessage\(/,
        "a reader card's wallet signature (QoreX signArbitrary), its ML-DSA-87 half checked against the address's key on chain by our server and every sender (W8.2)",
      ),
      use(
        "packages/core/src/account.ts",
        /\bderiveCanonicalPqKey\(/,
        "the account's canonical ML-DSA-87 key, derived from the recovery phrase and the address (QoreSign)",
      ),
      use(
        "contracts/src/PqAuth.sol",
        /pqcVerify|PQC_VERIFY/,
        "PqAuth._authorise checks every action's ML-DSA-87 signature with the pqcVerify precompile (0x0A01); QoreScan finds the constant, this finds the call sites",
      ),
      use(
        "contracts/src/PqAuth.sol",
        /pqcKeyStatus|PQC_KEY_STATUS/,
        "PqAuth._pqKey reads the signer's registered ML-DSA-87 key and its possession proof with the pqcKeyStatus precompile (0x0A02)",
      ),
      use(
        "packages/chain/src/capsules.ts",
        /"function (pqcKeyStatus|pqcVerify)\(/,
        "the app asks the same two precompiles whether QoreChain's post-quantum service is answering, before it relies on a capsule's timer",
      ),
      use(
        "tests/testnet/src/contracts.live.ts",
        /\bpqSign\(/,
        "the live contract suite signs real actions with real ML-DSA-87 keys",
      ),
    ],
  ),
  alg(
    "x25519",
    "X25519",
    {
      primitive: "key-agree",
      curve: "Curve25519",
      functions: ["keygen", "keyderive"],
      classical: 128,
      nist: 0,
      oid: "1.3.101.110",
      standard: "RFC 7748",
      family: "ECDH",
      class: VULN,
      note: "The classical half of QoreSeal's hybrid mode. Sealed items stay confidential while either ML-KEM-1024 or X25519 holds.",
    },
    [
      use(
        "packages/core/src/seal.ts",
        /\b(qsSeal|qsOpen)\(/,
        "the classical half of the hybrid key agreement in every sealed item (QoreSeal)",
      ),
      use(
        "packages/core/src/account.ts",
        /\bderiveSealKeys\(/,
        "a reader's X25519 key is derived from the same seed as its ML-KEM-1024 key",
      ),
      use(
        "packages/core/src/qday.ts",
        /\bx25519\.(utils\.randomSecretKey|getPublicKey|getSharedSecret)\(|\bqsOpen\(/,
        "the Q-Day demo on /judge (W7.2): a line sealed classically with X25519 opens with the published X25519 secret; QoreSeal's hybrid open with that secret alone is refused",
      ),
    ],
  ),
  alg(
    "aes-256-gcm",
    "AES-256-GCM",
    {
      primitive: "ae",
      parameterSet: "256",
      mode: "gcm",
      functions: ["encrypt", "decrypt"],
      classical: 256,
      nist: 5,
      oid: "2.16.840.1.101.3.4.1.46",
      standard: "FIPS 197, SP 800-38D",
      family: "AES",
      class: SYM,
    },
    [
      use(
        "packages/core/src/qday.ts",
        /name: "AES-GCM"/,
        "the Q-Day demo's classical seal (W7.2): AES-256-GCM under an X25519-derived key, the strongest pre-quantum design",
      ),
      use(
        "packages/core/src/seal.ts",
        /\b(qsSeal|qsOpen)\(/,
        "wraps each item's data key and encrypts the item itself (QoreSeal)",
      ),
      use(
        "apps/web/src/rooms/crypto.ts",
        /\b(sealBatch|openBatch)\(/,
        "room messages are encrypted as QoreSeal batches under the room's epoch key",
      ),
      use(
        "packages/core/src/vault.ts",
        /name: "AES-GCM"/,
        "wraps the recovery phrase on this device under a passphrase-derived or passkey-derived key",
      ),
      use(
        "packages/core/src/files.ts",
        /name: "AES-GCM"/,
        "encrypts each chunk of an uploaded file under a random per-file key, before upload",
      ),
      use(
        "packages/core/src/shop.ts",
        /"AES-GCM"|name: "AES-GCM"/,
        "encrypts a product's content under a per-product key; the key is sealed to each buyer",
      ),
      use(
        "apps/web/src/inbox/model.ts",
        /name: "AES-GCM"/,
        "encrypts the inbox's local cache under a key derived from the owner's sealing seed",
      ),
      use(
        "apps/web/src/rooms/engine.ts",
        /name: "AES-GCM"/,
        "encrypts a room's local cache under a key derived from the account's sealing seed",
      ),
      use(
        "apps/web/src/shop/engine.ts",
        /name: "AES-GCM"/,
        "wraps a buyer's 12-word key in browser storage under a non-extractable device key",
      ),
      use(
        "apps/web/src/open/readerKey.ts",
        /name: "AES-GCM"/,
        "wraps an address's 12-word reader key in browser storage under a non-extractable device key (W8.2)",
      ),
    ],
  ),
  alg(
    "aes-128-gcm",
    "AES-128-GCM",
    {
      primitive: "ae",
      parameterSet: "128",
      mode: "gcm",
      functions: ["encrypt", "decrypt"],
      classical: 128,
      nist: 1,
      oid: "2.16.840.1.101.3.4.1.6",
      standard: "FIPS 197, SP 800-38D",
      family: "AES",
      class: SYM,
    },
    [
      use(
        "services/api/src/lib/push.ts",
        /vapidDetails/,
        "Web Push payloads are encrypted by the web-push library with the aes128gcm content encoding (RFC 8291)",
      ),
    ],
  ),
  alg(
    "sha-256",
    "SHA-256",
    {
      primitive: "hash",
      parameterSet: "256",
      functions: ["digest"],
      classical: 128,
      nist: 2,
      oid: "2.16.840.1.101.3.4.2.1",
      standard: "FIPS 180-4",
      family: "SHA-2",
      class: SYM,
    },
    [
      use(
        "packages/core/src/bytes.ts",
        /\bsha256\(/,
        "sha256Hex and sha256Bytes: an item's id is the SHA-256 of its sealed bytes",
      ),
      use(
        "tests/testnet/src/qday-check.ts",
        /createHash\(\s*"sha256"\s*\)/,
        "qday-check (W7.2): the ML-KEM-1024 key's fingerprint against the published file, and the stored envelope against its id",
      ),
      use(
        "packages/core/src/files.ts",
        /\bsha256\b[.(]/,
        "file integrity: the whole plaintext's SHA-256 inside the sealed manifest, and one SHA-256 per ciphertext chunk",
      ),
      use(
        "packages/chain/src/recovery.ts",
        /\bkeccak256\(/,
        "the spare key's vault: the hash binding a recovery attempt to the new device's one-time key, and the attempt's id, computed as RecoveryVault computes them (ARCHITECTURE 8s, W7.5)",
      ),
      use(
        "packages/chain/src/xvmEvents.ts",
        /\bsha256\(/,
        "a transaction found by search must hash to the id the two nodes gave for it",
      ),
      use(
        "packages/chain/src/native.ts",
        /\bsha256\(/,
        "a native transaction's hash, computed from its signed bytes before broadcast, so a lost answer can be looked up",
      ),
      use(
        "packages/core/src/pow.ts",
        /\bsha256\(/,
        "proof-of-work stamp for spam control: SHA-256 with leading zero bits",
      ),
      use(
        "packages/core/src/recovery.ts",
        /\bsha256\(/,
        "six words, read aloud, that identify a recovery reader's keys",
      ),
      use(
        "packages/core/src/replies.ts",
        /\bsha256\(/,
        "a reply address's key seed and id are derived from its link secret with SHA-256 under fixed domain strings",
      ),
      use(
        "packages/core/src/roomjoin.ts",
        /\bsha256\(/,
        "the invite link's signing key seed is SHA-256 of a domain string and the link secret",
      ),
      use(
        "packages/core/src/rooms.ts",
        /\bsha256\(/,
        "room membership hash, key distribution hash, the on-chain room id, and the six words two people compare to check each other's keys",
      ),
      use("packages/core/src/shop.ts", /\bsha256\(/, "order request ids and review hashes"),
      use("packages/core/src/capsules.ts", /\bsha256\(/, "the hash of a capsule's plan, anchored on chain"),
      use("packages/core/src/peoplesets.ts", /\bsha256\(/, "the hash of a signed people-set record"),
      use(
        ["packages/chain/src/nodes.ts", "packages/chain/src/onchain.ts"],
        /\bsha256\(/,
        "a transaction fetched from a QoreChain node is hashed and compared with the hash asked for, so a node cannot swap it",
      ),
      use(
        ["services/api/src/lib/auth.ts", "services/api/src/routes/inbox.ts"],
        /createHash\(\s*"sha256"\s*\)/,
        "a session token is stored and looked up as its SHA-256, so the database never holds a usable token",
      ),
      use(
        "services/api/src/lib/blobstore.ts",
        /createHash\(\s*"sha256"\s*\)/,
        "a blob is named by the SHA-256 of its bytes and checked again when read",
      ),
      use(
        "services/api/src/server.ts",
        /createHash\(\s*"sha256"\s*\)/,
        "the internal read key is compared as a digest in constant time, and a bearer token becomes a rate-limit key as its digest",
      ),
      use(
        "services/api/src/routes/relay.ts",
        /createHash\(\s*"sha256"\s*\)/,
        "the keepers' per-process token is compared as a digest in constant time (ARCHITECTURE 8s)",
      ),
      use("packages/db/src/migrate.ts", /createHash\(\s*"sha256"\s*\)/, "a checksum of each applied migration file"),
      use(
        "tests/testnet/src/watch.ts",
        /createHash\(\s*"sha256"\s*\)/,
        "the live watcher checks that the bytes the API stored for a sealed message hash to the id that was sealed",
      ),
      use(
        ["apps/web/src/rooms/engine.ts", "apps/web/src/inbox/model.ts", "packages/core/src/vault.ts"],
        /hash: "SHA-256"/,
        "the hash parameter of HKDF, PBKDF2 and HMAC through Web Crypto",
      ),
    ],
  ),
  alg(
    "sha3-256",
    "SHA3-256",
    {
      primitive: "hash",
      parameterSet: "256",
      functions: ["digest"],
      classical: 128,
      nist: 2,
      oid: "2.16.840.1.101.3.4.2.8",
      standard: "FIPS 202",
      family: "SHA-3",
      class: SYM,
    },
    [
      use(
        "packages/core/src/seal.ts",
        /\b(qsSeal|qsOpen|verifyRecipientCard)\(/,
        "inside QoreSeal: the hybrid combiner, recipient hints and the recipient card's hash of the ML-KEM-1024 key",
      ),
      use(
        "packages/chain/src/readerCard.ts",
        /\bsha3_256\(/,
        "a reader card names its ML-KEM-1024 key by SHA3-256 in the text the wallet signs, as QoreSeal's recipient card does (W8.2)",
      ),
    ],
  ),
  alg(
    "shake-256",
    "SHAKE256",
    {
      primitive: "xof",
      parameterSet: "256",
      functions: ["digest"],
      classical: 256,
      nist: 5,
      oid: "2.16.840.1.101.3.4.2.12",
      standard: "FIPS 202",
      family: "SHA-3",
      class: SYM,
    },
    [
      use(
        "packages/core/src/account.ts",
        /\bderiveCanonicalPqKey\(/,
        "inside QoreSign: the ML-DSA-87 seed is SHAKE256 of a domain string, the address and the recovery phrase",
      ),
    ],
  ),
  alg(
    "keccak-256",
    "Keccak-256",
    {
      primitive: "hash",
      parameterSet: "256",
      functions: ["digest"],
      classical: 128,
      standard: "Keccak submission padding (as used by Ethereum), not FIPS 202",
      family: "Keccak",
      class: SYM,
      transition: "not-nist",
    },
    [
      use(
        "packages/chain/src/evm.ts",
        /\bkeccak256\(/,
        "the action digests the ML-DSA-87 key signs, byte for byte what the contracts compute, and name hashes",
      ),
      use(
        ["packages/chain/src/registry.ts", "packages/chain/src/notes.ts"],
        /\bkeccak256\(/,
        "name reservation commitments and note fingerprints",
      ),
      use(
        ["packages/chain/src/capsules.ts", "packages/chain/src/proof.ts", "packages/chain/src/nodes.ts"],
        /\bkeccak256\(/,
        "storage slots of mappings and arrays, for reads of contract state that two QoreChain nodes must agree on",
      ),
      use(
        "packages/chain/src/onchain.ts",
        /\bkeccak256\(/,
        "the hash of a deployed contract's code, compared with the deployment record",
      ),
      use(
        "packages/chain/src/escrow.ts",
        /\bkeccak256\(/,
        "the shop escrow: an entry's id (the hash of its terms), the order reference it holds, and the hash of the buyer's refund secret, computed as ShopEscrow computes them (ARCHITECTURE 8s, W7.4); and an order's one-time deposit address (CREATE2: the hash of the proxy's code with its terms), computed as EscrowDepositAddresses computes it (W8.1)",
      ),
      use(
        "packages/chain/src/xvmEvents.ts",
        /\bkeccak256\(/,
        "rebuilding a native cross-VM call's events: a name's hash and a name commitment, computed as the registry computes them (ARCHITECTURE 8s)",
      ),
      use(TESTNET, /\bkeccak256\(/, "deploy, verification and live-test scripts: code hashes and test digests"),
    ],
  ),
  alg(
    "hkdf-sha256",
    "HKDF-SHA256",
    {
      primitive: "kdf",
      parameterSet: "256",
      functions: ["keyderive"],
      standard: "RFC 5869, SP 800-56C",
      family: "HKDF",
      class: SYM,
    },
    [
      use(
        "packages/core/src/seal.ts",
        /\b(qsSeal|qsOpen)\(/,
        "inside QoreSeal: each item's key-encryption key is HKDF-SHA-256 of the shared secret, bound to chain id and purpose",
      ),
      use(
        "packages/core/src/account.ts",
        /\bderiveSealKeys\(/,
        "inside QoreSeal: ML-KEM-1024 and X25519 keys from the seed, and the seed from the recovery phrase and key index",
      ),
      use(
        "packages/core/src/vault.ts",
        /name: "HKDF"/,
        "the passkey's PRF secret becomes the key that wraps the recovery phrase",
      ),
      use("apps/web/src/inbox/model.ts", /name: "HKDF"/, "the inbox cache key from the owner's sealing seed"),
      use(
        "packages/core/src/qday.ts",
        /\bhkdf\(|\bqsOpen\(/,
        "the Q-Day demo (W7.2): the classical seal's AES key from the X25519 shared secret; QoreSeal's own open in the break attempt",
      ),
      use(
        "tests/testnet/src/qday-check.ts",
        /\bqsOpen\(/,
        "qday-check's control (W7.2): a throwaway key's envelope opened with both halves, inside QoreSeal",
      ),
      use("apps/web/src/rooms/engine.ts", /name: "HKDF"/, "the room cache key from the account's sealing seed"),
    ],
  ),
  alg(
    "pbkdf2-hmac-sha256",
    "PBKDF2-HMAC-SHA256",
    {
      primitive: "kdf",
      parameterSet: "256",
      functions: ["keyderive"],
      oid: "1.2.840.113549.1.5.12",
      standard: "RFC 8018, SP 800-132",
      family: "PBKDF2",
      class: SYM,
      note: "600,000 iterations with a 16-byte random salt.",
    },
    [
      use(
        "packages/core/src/vault.ts",
        /name: "PBKDF2"|PBKDF2_ITERATIONS =/,
        "turns the device passphrase into the key that wraps the recovery phrase",
      ),
    ],
  ),
  alg(
    "hmac-sha256",
    "HMAC-SHA256",
    {
      primitive: "mac",
      parameterSet: "256",
      functions: ["tag"],
      oid: "1.2.840.113549.2.9",
      standard: "RFC 2104, FIPS 198-1",
      family: "HMAC",
      class: SYM,
    },
    [
      use(
        "apps/web/src/rooms/engine.ts",
        /name: "HMAC"|\.sign\("HMAC"/,
        "the delete token for a room message, derived from the account's sealing seed so its author can delete from any device",
      ),
      use(
        ["services/api/src/routes/grants.ts", "services/api/src/routes/relay.ts"],
        /createHmac\(\s*"sha256"/,
        "keyed hash of a network address, so abuse limits can count a network without storing its address",
      ),
    ],
  ),
  alg(
    "pbkdf2-hmac-sha512",
    "PBKDF2-HMAC-SHA512",
    {
      primitive: "kdf",
      parameterSet: "512",
      functions: ["keyderive"],
      oid: "1.2.840.113549.1.5.12",
      standard: "BIP-39 (2,048 iterations), RFC 8018",
      family: "PBKDF2",
      class: SYM,
    },
    [
      use(
        "packages/core/src/account.ts",
        /\b(deriveClassicalKey|deriveSealKeys)\(/,
        "inside QoreSign and QoreSeal: the BIP-39 seed from the recovery phrase",
      ),
    ],
  ),
  alg(
    "hmac-sha512",
    "HMAC-SHA512",
    {
      primitive: "mac",
      parameterSet: "512",
      functions: ["tag"],
      oid: "1.2.840.113549.2.11",
      standard: "BIP-32, RFC 2104",
      family: "HMAC",
      class: SYM,
    },
    [
      use(
        "packages/core/src/account.ts",
        /\bderiveClassicalKey\(/,
        "inside QoreSign: BIP-32 child key derivation for the account's secp256k1 key, path m/44'/60'/0'/0/0",
      ),
    ],
  ),
  alg(
    "ecdsa-secp256k1",
    "ECDSA secp256k1",
    {
      primitive: "signature",
      curve: "secp256k1",
      functions: ["sign", "verify"],
      classical: 128,
      nist: 0,
      standard: "SEC 2 curve, ECDSA per FIPS 186-5",
      family: "ECDSA",
      class: VULN,
      note: "Required by QoreChain's account model and the EVM. Alone it can no longer authorise anything here: contracts need the ML-DSA-87 signature, and native transactions need the hybrid signature.",
    },
    [
      use(
        "packages/core/src/account.ts",
        /\b(deriveClassicalKey|addressFromPublicKey)\(/,
        "the account's eth_secp256k1 key and address, derived from the recovery phrase (QoreSign)",
      ),
      use(
        "tests/testnet/src/keplr.ts",
        /\b(deriveClassicalKey|addressFromPublicKey)\(/,
        "the test stand-in for Keplr derives a plain Cosmos secp256k1 key and address, as Keplr and Leap hold them",
      ),
      use(
        "packages/core/src/signed.ts",
        /\b(signMessage|verifyMessage)\(/,
        "the classical half of every hybrid message signature (ADR-36, Keccak-256 digest)",
      ),
      use(
        [
          "packages/chain/src/native.ts",
          "packages/chain/src/attack.ts",
          "packages/chain/src/extwallet.ts",
          "tests/testnet/src/*.ts",
        ],
        /\bsignHybrid\(/,
        "the classical half of every native-lane transaction signature",
      ),
      use(
        ["packages/chain/src/evm.ts", "packages/chain/src/attack.ts", "tests/testnet/src/*.ts"],
        /\b(privateKeyToAccount|mnemonicToAccount|generatePrivateKey)\(|\.(signMessage|signAuthorization|signTransaction)\(/,
        "EVM-lane transactions are ECDSA secp256k1 signed by the sending account; the relay sends contract actions, so a user's account opens no EVM window",
      ),
      use(
        [
          "services/api/src/lib/auth.ts",
          "services/api/src/routes/grants.ts",
          "services/delivery-agent/src/*.ts",
          "apps/web/src/account/AccountProvider.tsx",
          "apps/web/src/lib/starterGrant.ts",
          "tests/testnet/src/watch.ts",
          "tests/testnet/src/watch-setup.ts",
          "tests/testnet/src/stolen-key.ts",
        ],
        /\b(signSiwq|verifySiwq)\(/,
        "the classical half of the Sign In With QoreChain signature",
      ),
      use(
        "services/api/src/lib/auth.ts",
        /\bverifyMessage\(/,
        "the classical (ADR-36) half of a wallet's message signature at /open (W7.3)",
      ),
      use(
        "packages/chain/src/readerCard.ts",
        /\bverifyMessage\(/,
        "the classical (ADR-36) half of a reader card's wallet signature (W8.2)",
      ),
      use(
        "tests/testnet/src/stolen-key.ts",
        /\baddressFromPublicKey\(/,
        "the published stolen key's classical address",
      ),
      use(
        ["apps/web/src/judge/ThiefSection.tsx", "tests/testnet/src/verify.ts"],
        /\baddressFromPublicKey\(/,
        "the /judge page and `pnpm verify` derive the published stolen key's address to show it holds only a classical key",
      ),
      use(
        "tests/testnet/src/room-removal.ts",
        /\baddressFromPublicKey\(/,
        "the recorded room-removal run on testnet derives its throwaway members' addresses from fresh classical keys",
      ),
    ],
  ),
  alg(
    "ed25519",
    "Ed25519",
    {
      primitive: "signature",
      curve: "Ed25519",
      functions: ["sign", "verify"],
      classical: 128,
      nist: 0,
      oid: "1.3.101.112",
      standard: "FIPS 186-5",
      family: "EdDSA",
      class: VULN,
    },
    [
      use(
        "tests/testnet/src/qday-drill.live.ts",
        /\bed25519\.(getPublicKey|sign)\(|\bsignMessage\(m:/,
        "Q-Day Drill attacker: a fresh Ed25519 key tries to link itself to the owner's account; the chain refuses it",
      ),
    ],
  ),
  alg(
    "ecdsa-p256",
    "ECDSA P-256",
    {
      primitive: "signature",
      curve: "secp256r1",
      functions: ["sign", "verify"],
      classical: 128,
      nist: 0,
      standard: "FIPS 186-5",
      family: "ECDSA",
      class: VULN,
      note: "VAPID (ES256) for Web Push. The passkey's own credential signature is never checked by Mizuhiki.",
    },
    [
      use(
        "services/api/src/lib/push.ts",
        /vapidDetails/,
        "the server signs a VAPID token (ES256) so push services accept its notifications",
      ),
      use(
        "apps/web/src/lib/passkey.ts",
        /alg: -7/,
        "offers ES256 as a passkey credential algorithm; Mizuhiki only uses the passkey's PRF output, not its signature",
      ),
    ],
  ),
  alg(
    "ecdh-p256",
    "ECDH P-256",
    {
      primitive: "key-agree",
      curve: "secp256r1",
      functions: ["keygen", "keyderive"],
      classical: 128,
      nist: 0,
      standard: "SP 800-56A",
      family: "ECDH",
      class: VULN,
    },
    [
      use(
        "services/api/src/lib/push.ts",
        /vapidDetails/,
        "Web Push message encryption (RFC 8291): the web-push library agrees a key with the browser's subscription key over P-256",
      ),
      use(
        "apps/web/src/settings/engine.ts",
        /pushManager\.subscribe/,
        "the browser creates the push subscription's P-256 key pair and auth secret",
      ),
    ],
  ),
  alg(
    "rsa-pkcs1v15-sha256",
    "RSA PKCS#1 v1.5 with SHA-256",
    {
      primitive: "signature",
      parameterSet: "2048",
      functions: ["sign", "verify"],
      classical: 112,
      nist: 0,
      standard: "FIPS 186-5",
      family: "RSA",
      class: VULN,
      note: "Offered to authenticators as RS256 (-257); never verified by Mizuhiki.",
    },
    [
      use(
        "apps/web/src/lib/passkey.ts",
        /alg: -257/,
        "offers RS256 as a passkey credential algorithm for authenticators that lack ES256",
      ),
    ],
  ),
  alg(
    "bip39",
    "BIP-39 mnemonic encoding",
    {
      primitive: "other",
      functions: ["generate", "other"],
      standard: "BIP-39",
      family: "BIP-39",
      class: SYM,
      note: "Entropy plus a SHA-256 checksum, written as words. The seed it feeds is PBKDF2-HMAC-SHA512.",
    },
    [
      use(
        "packages/core/src/phrase.ts",
        /\b(generateMnemonic|validateMnemonic)\(/,
        "24-word (256-bit) recovery phrases and 12-word buyer keys",
      ),
      use(
        "packages/core/src/recovery.ts",
        /\b(entropyToMnemonic|mnemonicToEntropy)\(/,
        "a recovery reader's seed is written as words to save, and read back from them",
      ),
      use(
        "packages/core/src/shares.ts",
        /\b(entropyToMnemonic|mnemonicToEntropy)\(/,
        "the recovery phrase is turned into its entropy before Shamir splitting, and back into words after the pieces are combined",
      ),
    ],
  ),
  alg(
    "shamir-gf256",
    "Shamir secret sharing",
    {
      primitive: "other",
      functions: ["generate", "other"],
      standard: "Shamir 1979, over GF(256)",
      family: "Shamir",
      class: SYM,
      note: "Information-theoretic: fewer shares than the threshold reveal nothing.",
    },
    [
      use(
        "packages/core/src/shares.ts",
        /\b(split|combine)\(/,
        "splits a recovery secret into pieces, any threshold of which rebuilds it; each piece is then sealed to one trusted contact",
      ),
    ],
  ),
  alg(
    "csprng",
    "Platform CSPRNG",
    {
      primitive: "drbg",
      functions: ["generate"],
      standard: "Web Crypto getRandomValues, Node crypto.randomBytes and randomUUID",
      family: "CSPRNG",
      class: SYM,
    },
    [
      use(
        "packages/core/src/bytes.ts",
        /getRandomValues\(/,
        "randomBytes: every key, nonce, salt and secret made in the app comes from here",
      ),
      use("packages/core/src/qday.ts", /getRandomValues\(/, "the Q-Day demo's AES-GCM nonce (W7.2)"),
      use(
        "packages/core/src/phrase.ts",
        /getRandomValues\(/,
        "unbiased choice of the words to retype when saving a recovery phrase (rejection sampling)",
      ),
      use("packages/core/src/manifest.ts", /getRandomValues\(/, "short random ids for blocks and forms"),
      use("packages/core/src/rooms.ts", /getRandomValues\(/, "a room's id"),
      use("packages/chain/src/capsules.ts", /getRandomValues\(/, "a capsule's id"),
      use("packages/chain/src/registry.ts", /getRandomValues\(/, "the secret of a name reservation"),
      use(
        "packages/chain/src/attack.ts",
        /getRandomValues\(/,
        "the Q-Day Drill's random ML-DSA-87 seed for an attacker's transaction, when none is given",
      ),
      use("apps/web/src/shop/buyer/SealTo.tsx", /getRandomValues\(/, "which three words of a new buyer key to retype"),
      use("apps/web/src/lib/passkey.ts", /getRandomValues\(/, "WebAuthn challenges"),
      use("apps/web/proxy.ts", /randomUUID\(/, "the Content-Security-Policy nonce, fresh for every page request"),
      use(
        ["apps/web/src/invoices/InvoiceEditor.tsx", "apps/web/src/invoices/model.ts"],
        /randomUUID\(/,
        "identifiers of invoice line items (not a secret)",
      ),
      use("services/api/src/routes/relay.ts", /randomUUID\(|\brandomBytes\(/, "ids of relay log entries"),
      use(
        ["services/api/src/lib/auth.ts", "services/api/src/lib/blobstore.ts"],
        /\brandomBytes\(/,
        "sign-in nonces and session tokens; temporary file names",
      ),
      use(
        [
          "tests/testnet/src/stolen-key.ts",
          "tests/testnet/src/verify.ts",
          "tests/testnet/src/qday-drill.live.ts",
          "tests/testnet/src/contracts.live.ts",
        ],
        /(?<![.\w])randomBytes\(/,
        "throwaway keys, secrets and signatures for tests and the Q-Day Drill",
      ),
    ],
  ),
];

// ---- protocols and schemes (how the algorithms are combined) --------------------------------------------------------

const proto = (id, name, description, refs, uses) => ({ kind: "protocol", id, name, description, refs, uses });

export const protocols = [
  proto(
    "qoreseal-envelope",
    "QoreSeal v1 envelope (sealed items)",
    "Every message, file piece, form answer, invoice, shop delivery, room key and capsule share is sealed in the browser to each reader's ML-KEM-1024 key (hybrid with X25519). Purpose strings and the chain id are bound into the key derivation.",
    ["ml-kem-1024", "x25519", "sha3-256", "hkdf-sha256", "aes-256-gcm"],
    [use("packages/core/src/seal.ts", /\b(qsSeal|qsOpen)\(/, "sealItem and openItem")],
  ),
  proto(
    "signed-records",
    "Signed records (QoreSign hybrid message signature)",
    "Pages, cards, forms, products, invoices, rooms, receipts and replies are signed with the owner's secp256k1 and ML-DSA-87 keys over a versioned domain line and canonical JSON. Readers verify against the ML-DSA-87 key registered on chain.",
    ["ml-dsa-87", "ecdsa-secp256k1", "keccak-256"],
    [
      use(
        "packages/core/src/signed.ts",
        /\b(signMessage|verifyMessage)\(|`mizuhiki:\$\{kind\}:v1/,
        "signRecord and verifyRecord",
      ),
    ],
  ),
  proto(
    "contract-action-authority",
    "Contract action authorisation (PqAuth v2)",
    "A contract acts for an account only when it carries that account's ML-DSA-87 signature over a digest of the domain, chain id, contract, signer, nonce, deadline and action. The EVM sender carries no authority.",
    ["ml-dsa-87", "keccak-256", "ecdsa-secp256k1"],
    [
      use("packages/chain/src/evm.ts", /\bpqSign\(|MIZUHIKI_PQ_AUTH_V2/, "the app's signing side"),
      use("contracts/src/PqAuth.sol", /MIZUHIKI_PQ_AUTH_V2|\b_authorise\(/, "the contracts' checking side"),
    ],
  ),
  proto(
    "sign-in-with-qorechain",
    "Sign In With QoreChain (SIWQ)",
    "The API issues a one-time challenge; the owner's device signs it with both keys; the API verifies it against the keys registered on chain and issues a session token, kept as a SHA-256 digest.",
    ["ml-dsa-87", "ecdsa-secp256k1", "sha-256", "csprng"],
    [use("services/api/src/lib/auth.ts", /\bverifySiwq\(|createHash\(/, "challenge, verification and session token")],
  ),
  proto(
    "device-vault",
    "Device vault (passphrase and passkey wraps)",
    "The recovery phrase is stored on a device only as AES-256-GCM ciphertext under a key from the device passphrase (PBKDF2-HMAC-SHA256, 600,000 iterations) or from a WebAuthn PRF secret (HKDF-SHA256). Wrap format is versioned (v1).",
    ["pbkdf2-hmac-sha256", "hkdf-sha256", "aes-256-gcm", "csprng"],
    [
      use("packages/core/src/vault.ts", /name: "(PBKDF2|HKDF)"/, "the two key derivations"),
      use(
        "apps/web/src/lib/passkey.ts",
        /navigator\.credentials|PublicKeyCredential/,
        "WebAuthn create and get with the PRF extension; the authenticator's PRF is HMAC-SHA-256 inside the authenticator",
      ),
    ],
  ),
  proto(
    "web-push",
    "Web Push (VAPID and RFC 8291)",
    "Notifications are sent by the web-push library: a VAPID ES256 token to authenticate the server and aes128gcm content encoding, keyed by ECDH over P-256 with the browser's subscription.",
    ["ecdsa-p256", "ecdh-p256", "aes-128-gcm", "hkdf-sha256", "hmac-sha256"],
    [use("services/api/src/lib/push.ts", /vapidDetails/, "sendNotification with VAPID details")],
  ),
  proto(
    "native-lane-signing",
    "Native-lane transaction signing (hybrid)",
    "Transactions on QoreChain's native lane carry a secp256k1 signature and an ML-DSA-87 signature over the same sign bytes; the chain requires both.",
    ["ecdsa-secp256k1", "ml-dsa-87", "keccak-256"],
    [
      use(
        "packages/chain/src/native.ts",
        /\bsignHybrid\(/,
        "signing of registration, payment and contract-call transactions: every contract write is a cross-VM call in a hybrid-signed native transaction, sent by the relay or by the owner (ARCHITECTURE 8s)",
      ),
    ],
  ),
];

// ---- runtime-provided cryptography and libraries --------------------------------------------------------------------

/** Cryptography the platform provides; there is no package for it, only a call. */
export const runtimes = [
  {
    id: "webcrypto",
    name: "Web Crypto API (SubtleCrypto)",
    version: "provided by the browser, and by Node for tests",
    role: "AES-GCM, PBKDF2, HKDF and HMAC for the device vault, local caches, file chunks and product content",
    provides: ["aes-256-gcm", "pbkdf2-hmac-sha256", "hkdf-sha256", "hmac-sha256"],
    specifiers: [],
    uses: [use(ALL, /\.subtle\./, "a Web Crypto call")],
  },
  {
    id: "webauthn",
    name: "WebAuthn (passkeys, PRF extension)",
    version: "provided by the browser and the authenticator",
    role: "a passkey's PRF output is the secret that unlocks the device vault",
    provides: ["hmac-sha256"],
    specifiers: [],
    uses: [
      use(
        "apps/web/src/lib/passkey.ts",
        /navigator\.credentials|PublicKeyCredential|getClientExtensionResults/,
        "a WebAuthn call",
      ),
    ],
  },
  {
    id: "node-crypto",
    name: "node:crypto",
    version: "Node.js >=24 (package.json engines)",
    role: "the API's SHA-256 digests, HMACs, random bytes and constant-time comparison; test and drill scripts' random bytes",
    provides: ["sha-256", "hmac-sha256", "csprng"],
    specifiers: ["node:crypto"],
    uses: [
      {
        ...use(
          ALL,
          /(?<![.\w])(createHash|createHmac|createCipheriv|createDecipheriv|createSign|createVerify|timingSafeEqual|randomBytes|randomUUID)\(/,
          "a node:crypto call",
        ),
        whenImports: "node:crypto",
      },
    ],
  },
];

/**
 * Packages that do or may carry cryptography, by name. Versions come from pnpm-lock.yaml. `provides` lists the
 * algorithm ids (above) the package implements or calls; `specifiers` the import paths our own code uses (a new one is
 * a decision to make); a package without specifiers is a transitive dependency.
 */
export const libraries = {
  "@qorechain/qoreseal": {
    role: "QoreSeal: ML-KEM-1024 + X25519 sealing of every item. 0.1.0 awaits external review (QoreSeal SECURITY.md).",
    specifiers: ["@qorechain/qoreseal", "@qorechain/qoreseal/network"],
    provides: ["ml-kem-1024", "x25519", "sha3-256", "hkdf-sha256", "aes-256-gcm"],
  },
  "@qorechain/qoresign": {
    role: "QoreSign: hybrid secp256k1 + ML-DSA-87 signing, key derivation from the phrase, Sign In With QoreChain.",
    specifiers: ["@qorechain/qoresign", "@qorechain/qoresign/network"],
    provides: [
      "ml-dsa-87",
      "ecdsa-secp256k1",
      "keccak-256",
      "sha-256",
      "shake-256",
      "hmac-sha512",
      "pbkdf2-hmac-sha512",
    ],
  },
  "@qorechain/sdk": {
    role: "QoreChain SDK: used only by the testnet scripts (the Q-Day Drill and `pnpm verify`) to build chain messages.",
    specifiers: ["@qorechain/sdk"],
    provides: ["ml-dsa-87", "ecdsa-secp256k1"],
  },
  "@qorechain/pqc": {
    role: "Post-quantum bindings under QoreSeal and QoreSign (ML-KEM-1024, ML-DSA-87).",
    provides: ["ml-kem-1024", "ml-dsa-87", "shake-256"],
  },
  "@qorechain/evm": { role: "EVM helpers of the QoreChain SDK.", provides: [] },
  "@noble/post-quantum": {
    role: "The ML-KEM-1024 and ML-DSA-87 implementation beneath @qorechain/pqc.",
    provides: ["ml-kem-1024", "ml-dsa-87", "shake-256", "sha3-256"],
  },
  "@noble/hashes": {
    role: "SHA-256 for item ids, file integrity, proof of work and the app's hashes; SHA-3, HKDF, HMAC and PBKDF2 beneath QoreSeal and QoreSign.",
    specifiers: ["@noble/hashes/sha2.js", "@noble/hashes/utils.js", "@noble/hashes/hkdf.js", "@noble/hashes/sha3.js"],
    provides: ["sha-256", "sha3-256", "keccak-256", "hkdf-sha256", "hmac-sha256", "hmac-sha512", "pbkdf2-hmac-sha512"],
  },
  "@noble/curves": {
    role: "secp256k1 and X25519 beneath QoreSign and QoreSeal; Ed25519 for the Q-Day Drill.",
    specifiers: ["@noble/curves/ed25519.js"],
    provides: ["ecdsa-secp256k1", "x25519", "ed25519"],
  },
  "@noble/ciphers": { role: "AES-256-GCM beneath QoreSeal.", provides: ["aes-256-gcm"] },
  "@scure/bip39": {
    role: "BIP-39 recovery phrases and word lists.",
    specifiers: ["@scure/bip39", "@scure/bip39/wordlists/english.js"],
    provides: ["bip39", "pbkdf2-hmac-sha512", "sha-256"],
  },
  "@scure/bip32": { role: "BIP-32 key derivation beneath QoreSign.", provides: ["hmac-sha512", "ecdsa-secp256k1"] },
  "@scure/base": { role: "Encodings (base64, bech32) beneath the QoreChain libraries; no cryptography.", provides: [] },
  "@cosmjs/crypto": {
    role: "Cosmos key and hash helpers beneath the QoreChain SDK.",
    provides: ["ecdsa-secp256k1", "sha-256"],
  },
  "@cosmjs/amino": {
    role: "Cosmos amino signing documents beneath the QoreChain SDK; the drill builds Amino JSON sign bytes with it to show the chain refuses that mode. It serialises, it does not sign.",
    specifiers: ["@cosmjs/amino"],
    provides: [],
  },
  "@qorechain/wallet-adapter": {
    role: "QoreChain's official wallet adapter: Keplr and Leap make the classical signature when paying with QOR from an external wallet; the page adds the ML-DSA-87 half.",
    specifiers: ["@qorechain/wallet-adapter"],
    provides: ["ecdsa-secp256k1", "ml-dsa-87"],
  },
  elliptic: {
    role: "secp256k1 inside @cosmjs/crypto 0.32, a dependency of the wallet adapter; our code never calls it.",
    provides: [],
  },
  "hmac-drbg": { role: "Deterministic signing nonces inside elliptic, beneath the wallet adapter.", provides: [] },
  "minimalistic-crypto-utils": { role: "Helpers inside elliptic, beneath the wallet adapter.", provides: [] },
  "libsodium-sumo": {
    role: "libsodium inside @cosmjs/crypto 0.32, a dependency of the wallet adapter; our code never calls it.",
    provides: [],
  },
  "libsodium-wrappers-sumo": {
    role: "The JavaScript wrapper of libsodium-sumo, beneath the wallet adapter.",
    provides: [],
  },
  "micro-key-producer": { role: "Key generation helpers beneath the QoreChain SDK.", provides: [] },
  "shamir-secret-sharing": {
    role: "Shamir secret sharing over GF(256) for recovery pieces.",
    specifiers: ["shamir-secret-sharing"],
    provides: ["shamir-gf256"],
  },
  viem: {
    role: "EVM lane: Keccak-256, ABI encoding, and secp256k1 transaction signing for the relay and the scripts.",
    specifiers: ["viem", "viem/accounts"],
    provides: ["keccak-256", "ecdsa-secp256k1"],
  },
  ox: {
    role: "viem's primitives: Keccak-256, secp256k1, P-256.",
    provides: ["keccak-256", "ecdsa-secp256k1", "ecdsa-p256"],
  },
  "web-push": {
    role: "Web Push: VAPID ES256 tokens and RFC 8291 message encryption.",
    specifiers: ["web-push"],
    provides: ["ecdsa-p256", "ecdh-p256", "aes-128-gcm", "hkdf-sha256", "hmac-sha256"],
  },
  http_ece: {
    role: "Encrypted content-encoding (RFC 8188) beneath web-push.",
    provides: ["aes-128-gcm", "hkdf-sha256", "hmac-sha256"],
  },
  jws: { role: "JSON Web Signature beneath web-push (the VAPID token).", provides: ["ecdsa-p256"] },
  jwa: { role: "JSON Web Algorithms beneath jws.", provides: ["ecdsa-p256"] },
  "ecdsa-sig-formatter": {
    role: "Converts ECDSA signatures between DER and JOSE form beneath jwa; no cryptography of its own.",
    provides: [],
  },
  "fast-sha256": {
    role: "SHA-256 and HMAC for webhook signatures, beneath standardwebhooks in the Anthropic SDK's dependencies; the product code never calls it.",
    provides: ["sha-256", "hmac-sha256"],
  },
  "asn1.js": { role: "ASN.1 encoding of VAPID keys beneath web-push; no cryptography.", provides: [] },
  "bn.js": { role: "Big numbers beneath asn1.js; no cryptography.", provides: [] },
  jose: {
    role: "Present in the lockfile through a development tool; the product code never imports it.",
    provides: [],
  },
};

/**
 * Every bare package the product code imports that is not in `libraries`. A new package that is not listed here
 * or there fails the check, so each new dependency gets a decision: does it carry cryptography?
 */
export const nonCryptoPackages = {
  "node:util": "argument parsing for the mizuhiki command line (parseArgs)",
  "@anthropic-ai/sdk": "HTTPS client for the optional bio-writing route; sends only the owner's public profile text",
  "@fastify/cors": "HTTP headers",
  "@fastify/rate-limit": "request counting",
  "@fastify/websocket": "WebSocket transport (TLS is ended by the tunnel)",
  "@pdf-lib/fontkit": "PDF fonts",
  "@qorechain/qorex-types": "types for the QoreX wallet's provider; the wallet signs, not this code",
  "cosmjs-types": "protobuf types for chain messages",
  "drizzle-orm": "database queries",
  fastify: "HTTP server",
  fflate: "compression",
  next: "web framework",
  "pdf-lib": "PDF files (no PDF encryption is used)",
  postgres: "database client (loopback connection)",
  prettier: "formats the generated font stylesheets (a build tool, not shipped)",
  qrcode: "QR codes",
  react: "UI",
  "react-dom": "UI (resource hints)",
  "server-only": "build guard",
  zod: "input validation",
  "node:child_process": "scripts",
  "node:fs": "files",
  "node:fs/promises": "files",
  "node:module": "module loading",
  "node:net": "port checks in scripts",
  "node:os": "paths",
  "node:path": "paths",
  "node:url": "URLs",
  "node:http": "local HTTP in scripts",
  "node:zlib": "compression",
};

/** Lockfile packages whose names look cryptographic but are not. */
export const lockIgnore = {
  "@types/web-push": "types only",
  "@qorechain/mcp": "development tool for chain reads; never signs",
  "@qorechain/qorex-types": "types only",
  "@qorechain/qorex-wallet-mock": "end-to-end test double for the QoreX wallet",
  "@cosmjs/encoding": "encodings",
  "@cosmjs/math": "numbers",
};

/** The deployed contracts, from packages/chain/src/deployment.testnet.json, and the algorithms each relies on. */
export const contracts = [
  {
    key: "registry",
    name: "MizuhikiRegistry",
    source: "contracts/src/MizuhikiRegistry.sol",
    algorithms: ["keccak-256", "ml-dsa-87"],
  },
  {
    key: "vault",
    name: "CapsuleVault",
    source: "contracts/src/CapsuleVault.sol",
    algorithms: ["keccak-256", "ml-dsa-87"],
  },
  {
    key: "anchorBook",
    name: "AnchorBook",
    source: "contracts/src/AnchorBook.sol",
    algorithms: ["keccak-256", "ml-dsa-87"],
  },
  {
    key: "shopEscrow",
    name: "ShopEscrow",
    source: "contracts/src/ShopEscrow.sol",
    algorithms: ["keccak-256", "ml-dsa-87"],
  },
  {
    key: "recoveryVault",
    name: "RecoveryVault",
    source: "contracts/src/RecoveryVault.sol",
    algorithms: ["keccak-256", "ml-dsa-87"],
  },
  {
    key: "escrowAddresses",
    name: "EscrowDepositAddresses",
    source: "contracts/src/EscrowDepositAddresses.sol",
    algorithms: ["keccak-256"],
  },
];

/** What `pnpm cbom:scan` points QoreScan at. The API's host is read from the live site's deployment.json. */
export const scan = {
  network: "testnet",
  name: "mizuhiki",
  solidity: ["contracts/src"],
  tls: [
    "api-testnet.qore.host:443",
    "rpc-testnet.qore.host:443",
    "rpc-testnet-2.qore.host:443",
    "evm-testnet.qore.host:443",
    "mizuhiki-app.vercel.app:443",
  ],
  deploymentUrl: "https://mizuhiki-app.vercel.app/deployment.json",
  // The demo account @aria, the account of the published stolen key, and the account that deployed the contracts.
  addresses: [
    "qor1nvcuhyqlyghsll7d0hdqx8qxmk3qqxlqka0r6v",
    "qor14rdlmfr7r9wuk38r4nnutj0cj8e7wt07sqtar4",
    "qor1szl40n4ty089rg9wcg0tgrhmeeyjeywjgr4y6c",
  ],
};
