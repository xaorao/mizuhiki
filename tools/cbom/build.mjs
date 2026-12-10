// Builds docs/cbom/cbom.json: QoreScan's scan (docs/cbom/qorescan.snapshot.json), plus what the repository's own source
// says it uses (inventory.mjs matched against the code), plus the libraries from pnpm-lock.yaml. Everything here is a
// pure function of its inputs, so the same tree always gives the same bytes and `pnpm cbom:check` can compare them.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SOL_TRIPWIRES, codeLines, inScope, scanFile } from "./scan-source.mjs";
import * as defaultInventory from "./inventory.mjs";

export const CBOM_PATH = "docs/cbom/cbom.json";
export const SNAPSHOT_PATH = "docs/cbom/qorescan.snapshot.json";
export const DEPLOYMENT_PATH = "packages/chain/src/deployment.testnet.json";

const escapeRe = (s) => s.replace(/[.+^${}()|[\]\\?]/g, "\\$&");
/** `*` is any run of characters except "/", `**` is any run at all. */
export const globToRe = (g) =>
  new RegExp(
    `^${g
      .split("**")
      .map((p) => p.split("*").map(escapeRe).join("[^/]*"))
      .join(".*")}$`,
  );

export function listRepoFiles(root) {
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return out.split("\n").filter((f) => f && existsSync(join(root, f)));
}

/** The text of every in-scope file. */
export function readSources(root, files = listRepoFiles(root)) {
  const sources = new Map();
  for (const f of files) if (inScope(f)) sources.set(f, readFileSync(join(root, f), "utf8"));
  return sources;
}

/** `name` and `version` of every package in pnpm-lock.yaml. */
export function lockPackages(lockText) {
  const start = lockText.search(/^packages:\s*$/m);
  const end = lockText.search(/^snapshots:\s*$/m);
  const section = start === -1 ? "" : lockText.slice(start, end === -1 ? undefined : end);
  const found = new Set();
  for (const m of section.matchAll(/^ {2}'?((?:@[^/@'\s]+\/)?[^@'\s]+)@([^':\s]+)'?:/gm)) found.add(`${m[1]}@${m[2]}`);
  return [...found].sort().map((s) => {
    const i = s.lastIndexOf("@");
    return { name: s.slice(0, i), version: s.slice(i + 1) };
  });
}

/**
 * Packages whose names say they do cryptography. A match must be classified in the inventory or ignored with a reason.
 * Long distinctive words match anywhere in a name; short ones only as a whole word.
 */
export const CRYPTO_NAME_RE =
  /(nacl|sodium|forge|bcrypt|argon|scrypt|pbkdf2|jsonwebtoken|ecdsa|ecdh|ed25519|secp256k1|keccak|ripemd|blake|crypto|cipher|hmac|sha256|sha512|sha3|noble|scure|elliptic|shamir|qoreseal|qoresign|webpush|web-push)|(^|[-_.\/@])(aes|rsa|jwt|jwe|jwk|jws|jwa|jose|sha\d*|md5|des|ox|viem|pqc|http_ece|bn\.js|asn1\.js|micro-key-producer|evm)([-_.]|$)/;

/** Exact workspace dependency pins: package name to every version a package.json asks for. */
export function directVersions(root, files) {
  const out = new Map();
  for (const f of files.filter((x) => /(^|\/)package\.json$/.test(x) && !x.includes("node_modules"))) {
    const p = JSON.parse(readFileSync(join(root, f), "utf8"));
    for (const dep of [p.dependencies, p.devDependencies, p.pnpm?.overrides]) {
      for (const [name, v] of Object.entries(dep ?? {})) {
        if (!/^\d/.test(v)) continue;
        if (!out.has(name)) out.set(name, new Set());
        out.get(name).add(v);
      }
    }
  }
  return out;
}

const TRANSITION = {
  "post-quantum": "Not scheduled for deprecation by NIST IR 8547",
  "quantum-vulnerable": "Deprecated after 2030, disallowed after 2035 (NIST IR 8547)",
  symmetric: "Not scheduled for deprecation by NIST IR 8547",
  "not-nist": "Not a NIST-standardised algorithm; not scheduled by NIST IR 8547",
};

/** What a line must contain for QoreScan's Solidity finding of that symbol to still stand. */
const SOLIDITY_SYMBOLS = {
  keccak256: /\bkeccak256\s*\(/,
  sha256: /\bsha256\s*\(/,
  ripemd160: /\bripemd160\s*\(/,
  ecrecover: /\becrecover\s*\(/,
  pqcVerify: /pqcVerify|PQC_VERIFY|0[xX]0*[aA]01\b/,
  pqcKeyStatus: /pqcKeyStatus|PQC_KEY_STATUS|0[xX]0*[aA]02\b/,
};

const prop = (name, value) => ({ name, value });
const refOf = (id) => `crypto/algorithm/${id}`;

function algorithmComponent(a) {
  const ap = { primitive: a.primitive };
  if (a.parameterSet) ap.parameterSetIdentifier = a.parameterSet;
  if (a.curve) ap.curve = a.curve;
  if (a.mode) ap.mode = a.mode;
  ap.cryptoFunctions = a.functions;
  if (a.classical) ap.classicalSecurityLevel = a.classical;
  if (a.nist !== undefined) ap.nistQuantumSecurityLevel = a.nist;
  const c = {
    type: "cryptographic-asset",
    "bom-ref": refOf(a.id),
    name: a.name,
    cryptoProperties: { assetType: "algorithm", algorithmProperties: ap, ...(a.oid ? { oid: a.oid } : {}) },
    properties: [
      prop("mizuhiki:classification", a.class),
      prop("mizuhiki:transition", TRANSITION[a.transition ?? a.class]),
      prop("mizuhiki:standard", a.standard),
      prop("mizuhiki:family", a.family),
    ],
  };
  if (a.note) c.properties.push(prop("mizuhiki:note", a.note));
  return c;
}

/** Every code line of every matching in-scope file that matches the use's pattern. */
export function matchUse(u, sources) {
  const globs = u.files.map(globToRe);
  const found = [];
  for (const [file, text] of sources) {
    if (!globs.some((g) => g.test(file))) continue;
    if (u.whenImports && !new RegExp(`from\\s+["']${escapeRe(u.whenImports)}["']`).test(text)) continue;
    for (const { line, text: t } of codeLines(text)) {
      const m = u.pattern.exec(t);
      if (m) found.push({ file, line, symbol: m[0].trim().slice(0, 80), role: u.role });
    }
  }
  return found;
}

const occurrence = (h) => ({ location: h.file, line: h.line, symbol: h.symbol, additionalContext: h.role });
const byPlace = (a, b) => (a.location === b.location ? a.line - b.line : a.location < b.location ? -1 : 1);

function addOccurrences(component, found) {
  if (found.length === 0) return;
  component.evidence ??= { occurrences: [] };
  // One piece of evidence per line and component: the first reading of a line (QoreScan's, then the earliest use) wins.
  const seen = new Set(component.evidence.occurrences.map((o) => `${o.location}:${o.line ?? ""}`));
  const mine = [];
  for (const o of found.map(occurrence).sort(byPlace)) {
    const k = `${o.location}:${o.line}`;
    if (seen.has(k)) continue;
    seen.add(k);
    mine.push(o);
  }
  component.evidence.occurrences.push(...mine);
}

const mark = (component) => {
  component.properties ??= [];
  if (!component.properties.some((p) => p.name === "mizuhiki:source" && p.value === "inventory"))
    component.properties.push(prop("mizuhiki:source", "inventory"));
};

/**
 * @returns {{ cbom: object, problems: string[], uncovered: object[] }} the merged CBOM, everything wrong with the
 * inventory (stale uses, unknown libraries, unlisted imports) and every raw-crypto line no use accounts for.
 */
export function buildCbom({ snapshot, sources, lockText, deployment, directPins, inventory = defaultInventory }) {
  const problems = [];
  const cbom = structuredClone(snapshot);
  const components = new Map(cbom.components.map((c) => [c["bom-ref"], c]));
  // Lines an algorithm or protocol entry accounts for, and lines any entry (a platform one included) accounts for.
  const covered = new Set();
  const coveredAny = new Set();
  const cover = (found) =>
    found.forEach((h) => (covered.add(`${h.file}:${h.line}`), coveredAny.add(`${h.file}:${h.line}`)));
  const coverAny = (found) => found.forEach((h) => coveredAny.add(`${h.file}:${h.line}`));

  // QoreScan's own source-level evidence (Solidity) counts as accounted for, once it is checked against the code in
  // both directions: every finding still sits on a line with its symbol, and every hashing line is a finding.
  const seen = new Set();
  for (const c of cbom.components) {
    for (const o of c.evidence?.occurrences ?? []) {
      if (o.line === undefined) continue;
      const text = sources.get(o.location);
      if (text === undefined) {
        problems.push(
          `${o.location}:${o.line}: QoreScan evidence points at a file that is not in scope; run pnpm cbom:scan`,
        );
        continue;
      }
      const code = codeLines(text).find((l) => l.line === o.line);
      const want = SOLIDITY_SYMBOLS[o.symbol];
      if (!code || (want ? !want.test(code.text) : !SOL_TRIPWIRES.some((w) => w.re.test(code.text))))
        problems.push(
          `${o.location}:${o.line}: QoreScan found ${o.symbol} here and the line no longer has it; the snapshot is stale, run pnpm cbom:scan`,
        );
      seen.add(`${o.location}:${o.line}`);
      covered.add(`${o.location}:${o.line}`);
      coveredAny.add(`${o.location}:${o.line}`);
    }
  }

  const algorithmIds = new Set(inventory.algorithms.map((a) => a.id));
  const ensure = (ref, make) => {
    let c = components.get(ref);
    if (!c) {
      c = make();
      components.set(ref, c);
      cbom.components.push(c);
    }
    return c;
  };

  // ---- algorithms
  const fromInventory = new Set();
  for (const a of inventory.algorithms) {
    const ref = refOf(a.id);
    const c = ensure(ref, () => algorithmComponent(a));
    fromInventory.add(ref);
    for (const u of a.uses) {
      const found = matchUse(u, sources);
      if (found.length === 0)
        problems.push(`inventory: ${a.id}: "${u.role}" matches no code line (${u.files.join(", ")} ${u.pattern})`);
      cover(found);
      addOccurrences(c, found);
      if (found.length) mark(c);
    }
  }

  // ---- protocols
  const protocolRefs = [];
  for (const p of inventory.protocols) {
    const ref = `crypto/protocol/${p.id}`;
    protocolRefs.push(ref);
    for (const r of p.refs)
      if (!algorithmIds.has(r)) problems.push(`inventory: protocol ${p.id} names unknown algorithm ${r}`);
    const c = ensure(ref, () => ({
      type: "cryptographic-asset",
      "bom-ref": ref,
      name: p.name,
      description: p.description,
      cryptoProperties: {
        assetType: "protocol",
        protocolProperties: { type: "other", cryptoRefArray: p.refs.map(refOf) },
      },
      properties: [],
    }));
    for (const u of p.uses) {
      const found = matchUse(u, sources);
      if (found.length === 0)
        problems.push(
          `inventory: protocol ${p.id}: "${u.role}" matches no code line (${u.files.join(", ")} ${u.pattern})`,
        );
      cover(found);
      addOccurrences(c, found);
    }
    mark(c);
  }

  // ---- platform cryptography (Web Crypto, WebAuthn, node:crypto)
  const runtimeRefs = [];
  const runtimeSpecifiers = new Map();
  for (const r of inventory.runtimes) {
    const ref = `lib/runtime/${r.id}`;
    runtimeRefs.push(ref);
    for (const s of r.specifiers) runtimeSpecifiers.set(s, ref);
    const c = ensure(ref, () => ({
      type: "platform",
      "bom-ref": ref,
      name: r.name,
      version: r.version,
      description: r.role,
      properties: [prop("mizuhiki:source", "inventory")],
    }));
    for (const u of r.uses) {
      const found = matchUse(u, sources);
      if (found.length === 0) problems.push(`inventory: runtime ${r.id}: "${u.role}" matches no code line`);
      coverAny(found);
      addOccurrences(c, found);
    }
  }

  // ---- imports: every bare package must be classified
  const imports = [];
  const tripwires = [];
  for (const [file, text] of sources) {
    const s = scanFile(file, text);
    imports.push(...s.imports);
    tripwires.push(...s.hits);
  }
  const libSpecifiers = new Map();
  for (const [name, l] of Object.entries(inventory.libraries))
    for (const s of l.specifiers ?? []) libSpecifiers.set(s, name);
  const importsOf = new Map();
  const unclassified = new Map();
  for (const i of imports) {
    if (i.pkg.startsWith("@mizuhiki/")) continue;
    if (runtimeSpecifiers.has(i.pkg)) {
      (
        importsOf.get(runtimeSpecifiers.get(i.pkg)) ??
        importsOf.set(runtimeSpecifiers.get(i.pkg), []).get(runtimeSpecifiers.get(i.pkg))
      ).push(i);
      continue;
    }
    const lib = inventory.libraries[i.pkg];
    if (lib) {
      if (!libSpecifiers.has(i.spec)) {
        problems.push(
          `${i.file}:${i.line}: imports ${i.spec}; ${i.pkg} is in the inventory but this import path is not listed (add it to its specifiers once you know what it provides)`,
        );
        continue;
      }
      (importsOf.get(i.pkg) ?? importsOf.set(i.pkg, []).get(i.pkg)).push(i);
      continue;
    }
    if (Object.hasOwn(inventory.nonCryptoPackages, i.pkg)) continue;
    if (!unclassified.has(i.pkg)) unclassified.set(i.pkg, `${i.file}:${i.line}`);
  }
  for (const [pkg, where] of unclassified)
    problems.push(
      `${where}: imports ${pkg}, which the inventory has not classified; add it to libraries (it does cryptography) or nonCryptoPackages (it does not)`,
    );

  // ---- libraries from the lockfile
  const lock = lockPackages(lockText);
  const lockNames = new Set(lock.map((p) => p.name));
  const libRefs = [];
  for (const p of lock) {
    const l = inventory.libraries[p.name];
    const looksLikeCrypto = CRYPTO_NAME_RE.test(p.name) && !p.name.startsWith("@types/");
    if ((!looksLikeCrypto && !l) || Object.hasOwn(inventory.lockIgnore, p.name)) continue;
    if (!l) {
      problems.push(
        `pnpm-lock.yaml: ${p.name}@${p.version} looks like cryptography and is not in the inventory; add it to libraries or lockIgnore`,
      );
      continue;
    }
    const ref = `lib/npm/${p.name}@${p.version}`;
    libRefs.push({ ref, name: p.name, provides: l.provides });
    for (const a of l.provides)
      if (!algorithmIds.has(a) && !components.has(refOf(a)))
        problems.push(`inventory: library ${p.name} provides unknown algorithm ${a}`);
    const direct = directPins.get(p.name)?.has(p.version) ?? false;
    const importing = direct ? (importsOf.get(p.name) ?? []) : [];
    const c = ensure(ref, () => ({
      type: "library",
      "bom-ref": ref,
      name: p.name,
      version: p.version,
      purl: `pkg:npm/${p.name.replace("@", "%40")}@${p.version}`,
      scope: importing.length > 0 && importing.every((i) => i.file.startsWith("tests/")) ? "optional" : "required",
      description: l.role,
      properties: [prop("mizuhiki:source", "inventory"), prop("mizuhiki:dependency", direct ? "direct" : "transitive")],
    }));
    addOccurrences(
      c,
      importing.map((i) => ({ file: i.file, line: i.line, symbol: i.spec, role: "imported here" })),
    );
  }
  for (const name of Object.keys(inventory.libraries)) {
    if (!lockNames.has(name)) problems.push(`inventory: library ${name} is not in pnpm-lock.yaml any more; remove it`);
  }
  for (const name of Object.keys(inventory.lockIgnore)) {
    if (!lockNames.has(name))
      problems.push(`inventory: lockIgnore ${name} is not in pnpm-lock.yaml any more; remove it`);
  }
  for (const name of Object.keys(inventory.nonCryptoPackages)) {
    if (!name.startsWith("node:") && !imports.some((i) => i.pkg === name))
      problems.push(`inventory: nonCryptoPackages ${name} is not imported by any in-scope file any more; remove it`);
  }

  // ---- contracts
  const contractRefs = [];
  for (const k of inventory.contracts) {
    const d = deployment[k.key];
    const text = sources.get(k.source);
    if (!d || text === undefined) {
      problems.push(`inventory: contract ${k.name}: no deployment record or no source at ${k.source}`);
      continue;
    }
    for (const a of k.algorithms) {
      const ok =
        a === "keccak-256"
          ? /\bkeccak256\(/.test(text)
          : a === "ml-dsa-87"
            ? /\b_authorise\(|\bPqAuth\b/.test(text)
            : false;
      if (!ok) problems.push(`inventory: contract ${k.name} is said to use ${a} but its source does not`);
    }
    const ref = `contract/${k.name}`;
    contractRefs.push({ ref, algorithms: k.algorithms });
    ensure(ref, () => ({
      type: "application",
      "bom-ref": ref,
      name: k.name,
      description: `Solidity contract on ${deployment.network} (EVM chain id ${deployment.evmChainId}), source ${k.source}`,
      properties: [
        prop("mizuhiki:address", d),
        prop("mizuhiki:deploy-tx", deployment.deployedAt[`${k.key}Tx`]),
        prop("mizuhiki:runtime-code-keccak256", deployment.runtimeCodeHash[k.key]),
        prop("mizuhiki:compiler", deployment.compiler),
        prop("mizuhiki:source", "inventory"),
      ],
    }));
  }

  // ---- raw cryptography that nothing accounts for
  for (const h of tripwires)
    if (h.id === "sol-hash" && !seen.has(`${h.file}:${h.line}`))
      problems.push(
        `${h.file}:${h.line}: hashing or signature recovery in a contract that QoreScan's snapshot does not list; run pnpm cbom:scan`,
      );
  const uncovered = tripwires.filter((h) => !(h.needs === "any" ? coveredAny : covered).has(`${h.file}:${h.line}`));

  // ---- dependencies
  const deps = new Map(cbom.dependencies.map((d) => [d.ref, d]));
  const dep = (ref) => {
    let d = deps.get(ref);
    if (!d) {
      d = { ref };
      deps.set(ref, d);
    }
    return d;
  };
  const algRefs = inventory.algorithms.map((a) => refOf(a.id));
  const known = (refs) => refs.map((r) => (r.startsWith("crypto/") ? r : refOf(r))).filter((r) => components.has(r));
  for (const l of libRefs) if (l.provides.length) dep(l.ref).provides = [...new Set(known(l.provides))].sort();
  for (const r of inventory.runtimes) dep(`lib/runtime/${r.id}`).provides = [...new Set(known(r.provides))].sort();
  for (const p of inventory.protocols) dep(`crypto/protocol/${p.id}`).dependsOn = [...new Set(known(p.refs))].sort();
  for (const k of contractRefs) dep(k.ref).dependsOn = [...new Set(known(k.algorithms))].sort();
  const target = dep(cbom.metadata.component["bom-ref"]);
  target.dependsOn = [
    ...new Set([
      ...(target.dependsOn ?? []),
      ...algRefs,
      ...protocolRefs,
      ...runtimeRefs,
      ...contractRefs.map((c) => c.ref),
      ...libRefs.filter((l) => directPins.has(l.name)).map((l) => l.ref),
    ]),
  ].sort();
  cbom.dependencies = [...deps.values()].sort((a, b) =>
    a.ref === "target" ? -1 : b.ref === "target" ? 1 : a.ref < b.ref ? -1 : 1,
  );

  cbom.components.sort((a, b) => (a["bom-ref"] < b["bom-ref"] ? -1 : 1));

  // ---- metadata
  cbom.metadata.properties = [
    ...(cbom.metadata.properties ?? []).filter((p) => !p.name.startsWith("mizuhiki:")),
    prop(
      "mizuhiki:cbom:scope",
      "production code and operational scripts: apps/web, packages/*, services/*, contracts/src, tests/testnet/src, tools; test code excluded",
    ),
    prop(
      "mizuhiki:cbom:sources",
      "QoreScan snapshot (docs/cbom/qorescan.snapshot.json), tools/cbom/inventory.mjs matched against the code, pnpm-lock.yaml",
    ),
    prop(
      "mizuhiki:cbom:not-covered",
      "the API's database at rest, the Cloudflare tunnel's origin leg, push services and api.anthropic.com (not scanned), relay and sponsor accounts (addresses are server configuration)",
    ),
  ];
  const withoutSerial = JSON.stringify({ ...cbom, serialNumber: undefined });
  const h = createHash("sha256").update(withoutSerial).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  cbom.serialNumber = `urn:uuid:${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;

  return { cbom, problems, uncovered };
}

export const render = (cbom) => `${JSON.stringify(cbom, null, 2)}\n`;

/** Everything `buildCbom` takes, read from disk. */
export function loadInputs(root, inventory = defaultInventory) {
  const files = listRepoFiles(root);
  const dep = JSON.parse(readFileSync(join(root, DEPLOYMENT_PATH), "utf8"));
  return {
    snapshot: JSON.parse(readFileSync(join(root, SNAPSHOT_PATH), "utf8")),
    sources: readSources(root, files),
    lockText: readFileSync(join(root, "pnpm-lock.yaml"), "utf8"),
    deployment: {
      network: dep.network,
      evmChainId: dep.evmChainId,
      registry: dep.registry,
      vault: dep.vault,
      anchorBook: dep.anchorBook,
      shopEscrow: dep.shopEscrow,
      recoveryVault: dep.recoveryVault,
      escrowAddresses: dep.escrowAddresses,
      deployedAt: dep.deployedAt,
      runtimeCodeHash: dep.runtimeCodeHash,
      compiler: dep.compiler,
    },
    directPins: directVersions(root, files),
    inventory,
  };
}

/** Reads every input from disk and builds. */
export function buildFromDisk(root, inventory = defaultInventory) {
  return buildCbom(loadInputs(root, inventory));
}
