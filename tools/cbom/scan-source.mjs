// Finds every place the repository's own code touches cryptography: bare package imports, raw crypto APIs, and
// Solidity hashing and precompile calls. Pure functions over file text, so the unit test can feed them fixtures.

/** Production code and operational scripts. Test code, generated files and this tool are out of scope. */
export const IN_SCOPE = [
  /^apps\/web\/(src|app)\/.+\.(ts|tsx)$/,
  /^apps\/web\/proxy\.ts$/,
  /^apps\/web\/next\.config\.ts$/,
  /^apps\/web\/public\/sw\.js$/,
  /^packages\/[^/]+\/src\/.+\.(ts|tsx)$/,
  /^services\/[^/]+\/src\/.+\.ts$/,
  /^tests\/testnet\/src\/.+\.ts$/,
  /^tools\/(?!cbom\/|test\/).+\.mjs$/,
  /^contracts\/src\/.+\.sol$/,
];
export const OUT_OF_SCOPE = [
  /\/test\//,
  /\.(test|spec)\.(ts|tsx|mjs)$/,
  // Generated from the contracts' build output; no logic.
  /^packages\/chain\/src\/(abi|bytecode|bytecode-bundle)\.ts$/,
];

export const inScope = (file) => IN_SCOPE.some((r) => r.test(file)) && !OUT_OF_SCOPE.some((r) => r.test(file));

const isCommentLine = (t) => t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("{/*");

/** A line without its trailing `// ...` comment and any inline `/* ... *\/` one, leaving string contents alone. */
export function withoutComments(line) {
  let out = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      out += c;
      if (c === "\\") out += line[++i] ?? "";
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
    } else if (c === "/" && line[i + 1] === "/") break;
    else if (c === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 1;
    } else out += c;
  }
  return out.trimEnd();
}

/** The lines of a file that are code: 1-based numbers and text, comment-only lines dropped, trailing comments cut. */
export function codeLines(text) {
  const out = [];
  let inBlock = false;
  text.split("\n").forEach((raw, i) => {
    const t = raw.trim();
    if (inBlock) {
      if (t.includes("*/")) inBlock = false;
      return;
    }
    if (t.startsWith("/*") || t.startsWith("{/*")) {
      if (!t.includes("*/")) inBlock = true;
      return;
    }
    if (t === "" || isCommentLine(t)) return;
    out.push({ line: i + 1, text: withoutComments(raw) });
  });
  return out;
}

/** The package an import specifier names: "@a/b/c" is "@a/b", "viem/accounts" is "viem", "node:fs" stays. */
export function packageOf(spec) {
  if (spec.startsWith("node:")) return spec;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? spec);
}

const IMPORT_RES = [
  /\bfrom\s+["']([^"']+)["']/g,
  /(?:^|[^.\w])import\s+["']([^"']+)["']/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
];

/** Bare (non-relative, non-alias) imports on a line: the specifier as written, and the package it names. */
export function importsOnLine(text) {
  const found = [];
  for (const re of IMPORT_RES) {
    for (const m of text.matchAll(re)) {
      const spec = m[1];
      if (spec === undefined || spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("/")) continue;
      found.push({ spec, pkg: packageOf(spec) });
    }
  }
  return found;
}

/**
 * Raw cryptographic APIs. Each line that matches must be accounted for by the inventory, so a new use of a primitive
 * cannot appear without a decision about what it is and why it is there. A tripwire with `needs: "any"` is satisfied by
 * any inventory entry, including a platform one (Web Crypto, WebAuthn); every other needs an algorithm or protocol entry
 * that names what the line does.
 */
export const TS_TRIPWIRES = [
  { id: "webcrypto", re: /\.subtle\./, needs: "any" },
  { id: "csprng", re: /\bgetRandomValues\s*\(|\brandomUUID\s*\(/ },
  {
    id: "node-crypto-call",
    re: /\b(createHash|createHmac|createCipheriv|createDecipheriv|createSign|createVerify|createECDH|createDiffieHellman|generateKeyPair(?:Sync)?|pbkdf2(?:Sync)?|scrypt(?:Sync)?|hkdf(?:Sync)?|timingSafeEqual|publicEncrypt|privateDecrypt|randomFillSync|randomInt)\s*\(/,
  },
  { id: "webauthn", re: /navigator\.credentials|\bPublicKeyCredential\b/, needs: "any" },
  { id: "web-push", re: /pushManager\.subscribe|applicationServerKey|vapidDetails|setVapidDetails|generateVAPIDKeys/ },
  {
    id: "algorithm-name",
    re: /\b(?:name|alg|algorithm):\s*["'](?:AES-[A-Z]+|PBKDF2|HKDF|HMAC|ECDSA|ECDH|RSA[-A-Za-z0-9_]*|Ed25519|X25519)["']|\bhash:\s*["']SHA-\d+["']/,
  },
  // Library calls that hash, derive or sign. The project's own wrappers (sha256Hex, sealItem, signRecord...) are not
  // listed: they call these, and these are where an algorithm is chosen.
  {
    id: "hash-call",
    re: /(?<![.\w$])(sha256|sha384|sha512|sha3_256|sha3_512|keccak_256|keccak256|ripemd160|blake2[bs]|blake3)\s*[(.]/,
  },
  { id: "mac-kdf-call", re: /\b(hmac|hkdf|pbkdf2|scrypt|argon2id?|bcrypt)\s*\(/i },
  {
    id: "signature-call",
    re: /\b(signMessage|verifyMessage|signHybrid|verifyHybridTx|signSiwq|verifySiwq|pqSign|pqVerify|signRecipientCard|verifyRecipientCard|signTypedData|signTransaction|signAuthorization|recoverAddress|recoverMessageAddress|recoverPublicKey|verifyTypedData|privateKeyToAccount|mnemonicToAccount|generatePrivateKey)\s*\(|\b(ed25519|secp256k1|x25519|p256)\.(sign|verify|getPublicKey|getSharedSecret|utils)\b/,
  },
  {
    id: "key-derivation-call",
    re: /\b(qsSeal|qsOpen|sealBatch|openBatch|openEpochKey|sealKeysFromSeed|deriveSealKeys|generateSealKeys|deriveCanonicalPqKey|deriveClassicalKey|pqKeyFromSeed|addressFromPublicKey)\s*\(|\bnew EpochKeyManager\b/,
  },
  {
    id: "mnemonic-call",
    re: /\b(generateMnemonic|validateMnemonic|entropyToMnemonic|mnemonicToEntropy|mnemonicToSeed(?:Sync)?)\s*\(/,
  },
];

/** Solidity: hashing, signature recovery, precompile addresses and raw calls, on raw text without comment lines. */
export const SOL_TRIPWIRES = [
  { id: "sol-hash", re: /\b(keccak256|sha256|ripemd160|ecrecover)\s*\(/ },
  { id: "sol-pqc", re: /\bpqcVerify\b|\bpqcKeyStatus\b|\bPQC_VERIFY\b|\bPQC_KEY_STATUS\b/ },
  { id: "sol-precompile", re: /address\(\s*0x0*[0-9a-fA-F]{1,4}\s*\)|\.staticcall\s*\(/ },
  { id: "sol-library", re: /\bECDSA\.|\bSignatureChecker\b|\bP256\.|\bRSA\.|MessageHashUtils|\bEIP712\b/ },
];

/** All tripwire hits and bare imports in one file's text. */
export function scanFile(file, text) {
  const lines = codeLines(text);
  const sol = file.endsWith(".sol");
  const hits = [];
  const imports = [];
  for (const { line, text: t } of lines) {
    for (const w of sol ? SOL_TRIPWIRES : TS_TRIPWIRES)
      if (w.re.test(t)) hits.push({ file, line, id: w.id, needs: w.needs ?? "algorithm", text: t.trim() });
    if (!sol) for (const i of importsOnLine(t)) imports.push({ file, line, ...i, text: t.trim() });
  }
  return { hits, imports };
}
