import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CBOM_PATH, SNAPSHOT_PATH, buildCbom, globToRe, loadInputs, lockPackages, render } from "../cbom/build.mjs";
import { checkAll, compareScan, describeDrift } from "../cbom/check.mjs";
import { codeLines, importsOnLine, inScope, packageOf, scanFile, withoutComments } from "../cbom/scan-source.mjs";
import { refProblems, schemaProblems } from "../cbom/schema.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

const hitsOf = (file, text) => scanFile(file, text).hits.map((h) => `${h.id}:${h.line}`);

describe("scan-source: finding cryptography in code", () => {
  it("drops comments and keeps code", () => {
    const text = [
      "// createHash(",
      "/**",
      " * sha256(",
      " */",
      "const a = 1; // trailing",
      "  /* one line */",
      "const b = 2;",
    ].join("\n");
    expect(codeLines(text).map((l) => l.line)).toEqual([5, 7]);
  });

  it("cuts trailing comments but not text inside strings", () => {
    expect(withoutComments("const a = 1; // createHash(")).toBe("const a = 1;");
    expect(withoutComments("const a = /* sha256( */ 1;")).toBe("const a =  1;");
    expect(withoutComments('const u = "http://x"; // note')).toBe('const u = "http://x";');
    expect(withoutComments("mapping(bytes32 => address) public o; // keccak256(name) => owner")).toBe(
      "mapping(bytes32 => address) public o;",
    );
    expect(hitsOf("A.sol", "mapping(bytes32 => address) public o; // keccak256(name) => owner\n")).toEqual([]);
    expect(hitsOf("a.ts", 'const u = "http://x"; createHash("sha256");\n')).toEqual(["node-crypto-call:1"]);
  });

  it("reads bare imports, whole statements and every form of them", () => {
    expect(importsOnLine(`import { sha256 } from "@noble/hashes/sha2.js";`)).toEqual([
      { spec: "@noble/hashes/sha2.js", pkg: "@noble/hashes" },
    ]);
    expect(importsOnLine(`} from "viem/accounts";`)).toEqual([{ spec: "viem/accounts", pkg: "viem" }]);
    expect(importsOnLine(`import "server-only";`).map((i) => i.pkg)).toEqual(["server-only"]);
    expect(importsOnLine(`const m = await import("web-push");`).map((i) => i.pkg)).toEqual(["web-push"]);
    expect(importsOnLine(`const c = require("node:crypto");`).map((i) => i.pkg)).toEqual(["node:crypto"]);
    expect(importsOnLine(`import x from "./local"; import y from "@/alias"; import z from "/abs";`)).toEqual([]);
    expect(packageOf("@scure/bip39/wordlists/english.js")).toBe("@scure/bip39");
    expect(packageOf("node:fs/promises")).toBe("node:fs/promises");
  });

  it("flags raw cryptography and leaves look-alikes alone", () => {
    const ts = [
      `const h = createHash("sha256").update(s).digest();`, // 1
      `const k = await crypto.subtle.deriveKey(`, // 2
      `  { name: "AES-GCM", length: 256 },`, // 3
      `const d = sha256(bytes);`, // 4
      `const e = sha256Hex(bytes);`, // 5: a project wrapper, not the call
      `setProving({ hash: f.sha256.slice(0, 16) });`, // 6: a property
      `const s = pqSign(key, bytes);`, // 7
      `const n = crypto.randomUUID();`, // 8
      `const x = 1;`, // 9
    ].join("\n");
    expect(hitsOf("a.ts", ts)).toEqual([
      "node-crypto-call:1",
      "webcrypto:2",
      "algorithm-name:3",
      "hash-call:4",
      "signature-call:7",
      "csprng:8",
    ]);
  });

  it("flags Solidity hashing and the precompile calls, not comments", () => {
    const sol = [
      "// keccak256(x) in a comment",
      "bytes32 d = keccak256(abi.encode(a));",
      "(bool ok, ) = PQC_VERIFY.staticcall(data);",
      "uint256 y = 1;",
    ].join("\n");
    expect(hitsOf("A.sol", sol)).toEqual(["sol-hash:2", "sol-pqc:3", "sol-precompile:3"]);
  });

  it("knows which files are production code", () => {
    expect(inScope("services/api/src/lib/auth.ts")).toBe(true);
    expect(inScope("contracts/src/PqAuth.sol")).toBe(true);
    expect(inScope("apps/web/src/lib/passkey.ts")).toBe(true);
    expect(inScope("services/api/test/unit/errors.test.ts")).toBe(false);
    expect(inScope("packages/chain/src/abi.ts")).toBe(false);
    expect(inScope("tests/e2e/specs/pay.spec.ts")).toBe(false);
    expect(inScope("tools/cbom/build.mjs")).toBe(false);
    expect(inScope("tools/repo-audit.mjs")).toBe(true);
  });
});

describe("build: globs and the lockfile", () => {
  it("matches globs the way the inventory writes them", () => {
    expect(globToRe("packages/*/src/*.ts").test("packages/core/src/a.ts")).toBe(true);
    expect(globToRe("packages/*/src/*.ts").test("packages/core/src/x/a.ts")).toBe(false);
    expect(globToRe("**").test("a/b/c.ts")).toBe(true);
    expect(globToRe("contracts/src/*.sol").test("contracts/src/PqAuth.sol")).toBe(true);
    expect(globToRe("a.b").test("axb")).toBe(false);
  });

  it("reads package names and versions from pnpm-lock.yaml", () => {
    const lock = [
      "lockfileVersion: '9.0'",
      "",
      "packages:",
      "",
      "  '@noble/hashes@2.4.0':",
      "    resolution: {}",
      "",
      "  web-push@3.6.7:",
      "    resolution: {}",
      "",
      "snapshots:",
      "",
      "  ignored@1.0.0: {}",
    ].join("\n");
    expect(lockPackages(lock)).toEqual([
      { name: "@noble/hashes", version: "2.4.0" },
      { name: "web-push", version: "3.6.7" },
    ]);
  });
});

/** A tiny world: one algorithm, one source file, an empty lockfile. */
function world(over = {}) {
  const inventory = {
    algorithms: [
      {
        kind: "algorithm",
        id: "sha-256",
        name: "SHA-256",
        primitive: "hash",
        parameterSet: "256",
        functions: ["digest"],
        classical: 128,
        nist: 2,
        standard: "FIPS 180-4",
        family: "SHA-2",
        class: "symmetric",
        uses: [{ files: ["src/a.ts"], pattern: /createHash\(\s*"sha256"\s*\)/, role: "hashes things" }],
      },
    ],
    protocols: [],
    runtimes: [
      {
        id: "node-crypto",
        name: "node:crypto",
        version: "24",
        role: "r",
        provides: [],
        specifiers: ["node:crypto"],
        uses: [],
      },
    ],
    libraries: {},
    nonCryptoPackages: {},
    lockIgnore: {},
    contracts: [],
    ...over.inventory,
  };
  return {
    snapshot: {
      bomFormat: "CycloneDX",
      specVersion: "1.6",
      version: 1,
      metadata: { component: { type: "platform", "bom-ref": "target", name: "t" }, properties: [] },
      components: [],
      dependencies: [{ ref: "target" }],
    },
    sources: new Map([
      ["src/a.ts", `import { createHash } from "node:crypto";\nexport const h = createHash("sha256");\n`],
    ]),
    lockText: "packages:\n\n  react@19.0.0:\n    resolution: {}\n\nsnapshots:\n",
    deployment: {},
    directPins: new Map(),
    ...over,
    inventory,
  };
}

describe("build: what the inventory must account for", () => {
  it("turns a use into evidence with its file and line, and is repeatable", () => {
    const w = world();
    const a = buildCbom(w);
    expect(a.problems).toEqual([]);
    expect(a.uncovered).toEqual([]);
    const c = a.cbom.components.find((x) => x["bom-ref"] === "crypto/algorithm/sha-256");
    expect(c.evidence.occurrences).toEqual([
      { location: "src/a.ts", line: 2, symbol: 'createHash("sha256")', additionalContext: "hashes things" },
    ]);
    expect(c.cryptoProperties.algorithmProperties.nistQuantumSecurityLevel).toBe(2);
    expect(render(buildCbom(w).cbom)).toBe(render(a.cbom));
    expect(a.cbom.serialNumber).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("reports raw cryptography that no entry names, such as another hash", () => {
    const w = world();
    w.sources.set("src/b.ts", `import { createHash } from "node:crypto";\nexport const h = createHash("sha512");\n`);
    const { uncovered } = buildCbom(w);
    expect(uncovered.map((h) => `${h.file}:${h.line}:${h.id}`)).toEqual(["src/b.ts:2:node-crypto-call"]);
  });

  it("accepts a Web Crypto call from the platform entry but not an algorithm nobody listed", () => {
    const w = world({
      inventory: {
        runtimes: [
          {
            id: "webcrypto",
            name: "Web Crypto",
            version: "b",
            role: "r",
            provides: [],
            specifiers: [],
            uses: [{ files: ["**"], pattern: /\.subtle\./, role: "a call" }],
          },
        ],
      },
    });
    w.sources.set(
      "src/c.ts",
      `const k = await crypto.subtle.deriveKey(args);\nconst e = crypto.subtle.generateKey({ name: "ECDSA" }, false, []);\n`,
    );
    expect(buildCbom(w).uncovered.map((h) => `${h.file}:${h.line}:${h.id}`)).toEqual(["src/c.ts:2:algorithm-name"]);
  });

  it("reports a use that no longer matches any line", () => {
    const w = world();
    w.sources.set("src/a.ts", "export const h = 1;\n");
    expect(buildCbom(w).problems.some((p) => p.includes("matches no code line"))).toBe(true);
  });

  it("makes every new package get a decision", () => {
    const w = world({ inventory: { nonCryptoPackages: { react: "UI" } } });
    w.sources.set("src/d.ts", `import nacl from "tweetnacl";\nimport React from "react";\n`);
    const { problems } = buildCbom(w);
    expect(problems.filter((p) => p.includes("tweetnacl"))).toHaveLength(1);
    expect(problems.some((p) => p.includes("react"))).toBe(false);
  });

  it("makes every new import path of a listed library a decision too", () => {
    const w = world({
      inventory: {
        libraries: {
          "@noble/hashes": { role: "hashes", specifiers: ["@noble/hashes/sha2.js"], provides: ["sha-256"] },
        },
      },
      lockText:
        "packages:\n\n  '@noble/hashes@2.4.0':\n    resolution: {}\n\n  react@19.0.0:\n    resolution: {}\n\nsnapshots:\n",
      directPins: new Map([["@noble/hashes", new Set(["2.4.0"])]]),
    });
    w.sources.set(
      "src/e.ts",
      `import { sha256 } from "@noble/hashes/sha2.js";\nimport { sha3_256 } from "@noble/hashes/sha3.js";\n`,
    );
    const { problems, cbom } = buildCbom(w);
    expect(problems.some((p) => p.includes("@noble/hashes/sha3.js"))).toBe(true);
    const lib = cbom.components.find((c) => c["bom-ref"] === "lib/npm/@noble/hashes@2.4.0");
    expect(lib.purl).toBe("pkg:npm/%40noble/hashes@2.4.0");
    expect(lib.evidence.occurrences.map((o) => `${o.location}:${o.line}`)).toEqual(["src/e.ts:1"]);
    expect(cbom.dependencies.find((d) => d.ref === lib["bom-ref"]).provides).toEqual(["crypto/algorithm/sha-256"]);
  });

  it("flags a cryptographic-looking package in the lockfile, and a listed one that left it", () => {
    const lockText =
      "packages:\n\n  tweetnacl@1.0.3:\n    resolution: {}\n\n  react@19.0.0:\n    resolution: {}\n\nsnapshots:\n";
    expect(
      buildCbom(world({ lockText })).problems.some((p) => p.includes("tweetnacl@1.0.3 looks like cryptography")),
    ).toBe(true);
    expect(buildCbom(world({ lockText, inventory: { lockIgnore: { tweetnacl: "types only" } } })).problems).toEqual([]);
    const gone = world({ inventory: { libraries: { "web-push": { role: "x", provides: [] } } } });
    expect(buildCbom(gone).problems.some((p) => p.includes("web-push is not in pnpm-lock.yaml"))).toBe(true);
  });

  it("only counts node:crypto calls in files that import it", () => {
    const w = world({
      inventory: {
        runtimes: [
          {
            id: "node-crypto",
            name: "node:crypto",
            version: "24",
            role: "r",
            provides: [],
            specifiers: ["node:crypto"],
            uses: [{ files: ["**"], pattern: /\brandomBytes\(/, whenImports: "node:crypto", role: "random" }],
          },
        ],
      },
    });
    w.sources.set("src/own.ts", `import { randomBytes } from "./helpers";\nconst x = randomBytes(8);\n`);
    const c = buildCbom(w).cbom.components.find((x) => x["bom-ref"] === "lib/runtime/node-crypto");
    expect(c.evidence).toBeUndefined();
  });
});

describe("the CBOM in this repository", () => {
  it("is current, accounts for every use of cryptography, and is a valid CycloneDX 1.6 BOM", () => {
    expect(checkAll(root)).toEqual([]);
  });

  it("fails when new raw cryptography appears in the code", () => {
    const inputs = loadInputs(root);
    inputs.sources.set(
      "services/api/src/lib/zz-new.ts",
      `import { createHash } from "node:crypto";\nexport const h = createHash("sha512");\n`,
    );
    const { uncovered } = buildCbom(inputs);
    expect(uncovered.map((h) => `${h.file}:${h.line}`)).toEqual(["services/api/src/lib/zz-new.ts:2"]);
  });

  it("fails when a new Solidity hash appears in a contract", () => {
    const inputs = loadInputs(root);
    const f = "contracts/src/AnchorBook.sol";
    inputs.sources.set(f, `${inputs.sources.get(f)}\nbytes32 constant Z = sha256("x");\n`);
    const built = buildCbom(inputs);
    expect(built.uncovered.some((h) => h.file === f && h.id === "sol-hash")).toBe(true);
    expect(built.problems.some((p) => p.includes("QoreScan's snapshot does not list"))).toBe(true);
  });

  it("fails when the contracts move under QoreScan's snapshot", () => {
    const inputs = loadInputs(root);
    const f = "contracts/src/PqAuth.sol";
    inputs.sources.set(f, `// one line more\n${inputs.sources.get(f)}`);
    expect(buildCbom(inputs).problems.some((p) => p.includes("the snapshot is stale, run pnpm cbom:scan"))).toBe(true);
  });

  it("does not take a hash named in a trailing comment for a use", () => {
    const cbom = JSON.parse(readFileSync(join(root, CBOM_PATH), "utf8"));
    const lines = cbom.components.flatMap((c) =>
      (c.evidence?.occurrences ?? [])
        .filter((o) => o.location === "contracts/src/MizuhikiRegistry.sol")
        .map((o) => o.line),
    );
    expect(lines).not.toContain(16);
    expect(lines).not.toContain(17);
  });

  it("fails when the code a use pointed at has gone", () => {
    const inputs = loadInputs(root);
    inputs.sources.set("packages/core/src/vault.ts", "export {};\n");
    expect(buildCbom(inputs).problems.some((p) => p.includes("pbkdf2-hmac-sha256"))).toBe(true);
  });

  it("changes when the code changes, so a stale CBOM is caught", () => {
    const inputs = loadInputs(root);
    const before = render(buildCbom(inputs).cbom);
    const f = "packages/core/src/bytes.ts";
    inputs.sources.set(f, `\n${inputs.sources.get(f)}`);
    const after = buildCbom(inputs).cbom;
    expect(render(after)).not.toBe(before);
    const committed = JSON.parse(readFileSync(join(root, CBOM_PATH), "utf8"));
    expect(describeDrift(committed, after).join("\n")).toContain("packages/core/src/bytes.ts");
  });

  it("makes the agility statement keep up with the algorithms", () => {
    const inv = loadInputs(root).inventory;
    const extra = { ...inv, algorithms: [...inv.algorithms, { ...inv.algorithms[0], id: "zz-new", name: "ZZ-New" }] };
    expect(checkAll(root, extra).some((f) => f.includes("does not say how ZZ-New would be replaced"))).toBe(true);
  });

  it("lists the algorithms the task names, each with its file", () => {
    const cbom = JSON.parse(readFileSync(join(root, CBOM_PATH), "utf8"));
    const evidence = (id) =>
      cbom.components
        .find((c) => c["bom-ref"] === `crypto/algorithm/${id}`)
        .evidence.occurrences.map((o) => o.location);
    expect(evidence("ml-kem-1024")).toContain("packages/core/src/seal.ts");
    expect(evidence("ml-dsa-87")).toEqual(
      expect.arrayContaining(["packages/core/src/signed.ts", "contracts/src/PqAuth.sol", "packages/chain/src/evm.ts"]),
    );
    expect(evidence("ecdsa-secp256k1")).toContain("packages/core/src/account.ts");
    expect(evidence("keccak-256")).toEqual(
      expect.arrayContaining(["contracts/src/CapsuleVault.sol", "packages/chain/src/evm.ts"]),
    );
    expect(evidence("sha-256")).toContain("packages/core/src/bytes.ts");
    expect(evidence("pbkdf2-hmac-sha256")).toContain("packages/core/src/vault.ts");
    expect(evidence("aes-256-gcm")).toContain("packages/core/src/vault.ts");
    const pqc = cbom.components
      .find((c) => c["bom-ref"] === "crypto/algorithm/ml-dsa-87")
      .evidence.occurrences.filter((o) => o.location === "contracts/src/PqAuth.sol");
    expect(pqc.map((o) => o.line)).toEqual(expect.arrayContaining([18, 19, 51, 75]));
    expect(cbom.components.some((c) => c["bom-ref"] === "crypto/protocol/device-vault")).toBe(true);
    expect(cbom.components.filter((c) => c["bom-ref"].startsWith("crypto/protocol/tls/")).length).toBeGreaterThan(0);
  });
});

describe("the CycloneDX 1.6 schema and references", () => {
  const committed = () => JSON.parse(readFileSync(join(root, CBOM_PATH), "utf8"));

  it("accepts the committed CBOM and the raw QoreScan snapshot", () => {
    expect(schemaProblems(committed())).toEqual([]);
    expect(schemaProblems(JSON.parse(readFileSync(join(root, SNAPSHOT_PATH), "utf8")))).toEqual([]);
    expect(refProblems(committed())).toEqual([]);
  });

  it("rejects a component of a type the schema does not have", () => {
    const doc = committed();
    doc.components[0].type = "not-a-type";
    expect(schemaProblems(doc).length).toBeGreaterThan(0);
  });

  it("rejects an algorithm property the schema does not allow", () => {
    const doc = committed();
    const c = doc.components.find((x) => x["bom-ref"] === "crypto/algorithm/ml-dsa-87");
    c.cryptoProperties.algorithmProperties.primitive = "made-up";
    expect(schemaProblems(doc).length).toBeGreaterThan(0);
  });

  it("finds a reference to nothing and a ref defined twice", () => {
    const doc = committed();
    doc.dependencies.push({ ref: "crypto/algorithm/ml-dsa-87", dependsOn: ["crypto/algorithm/nope"] });
    const out = refProblems(doc).join("\n");
    expect(out).toContain(
      "crypto/algorithm/nope is used by dependencies of crypto/algorithm/ml-dsa-87 but defined nowhere",
    );
    doc.components.push(structuredClone(doc.components[0]));
    expect(refProblems(doc).join("\n")).toContain("is defined twice");
  });
});

describe("the QoreScan comparison CI runs", () => {
  const snapshot = () => JSON.parse(readFileSync(join(root, SNAPSHOT_PATH), "utf8"));
  const withTemp = (doc, fn) => {
    const dir = mkdtempSync(join(tmpdir(), "cbom-test-"));
    try {
      const file = join(dir, "fresh.json");
      writeFileSync(file, JSON.stringify(doc));
      return fn(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  // What the QoreScan action writes when pointed at contracts/src: file names without the directory.
  const fresh = () => {
    const doc = snapshot();
    for (const c of doc.components)
      for (const o of c.evidence?.occurrences ?? [])
        if (o.location.endsWith(".sol")) o.location = o.location.split("/").pop();
    return doc;
  };

  it("agrees with a fresh scan of the same contracts", () => {
    expect(withTemp(fresh(), (f) => compareScan(root, f))).toEqual([]);
  });

  it("disagrees when the contracts gained or lost a finding", () => {
    const doc = fresh();
    const keccak = doc.components.find((c) => c["bom-ref"] === "crypto/algorithm/keccak-256");
    const at = keccak.evidence.occurrences.findLastIndex((o) => o.location.endsWith(".sol"));
    const [gone] = keccak.evidence.occurrences.splice(at, 1);
    const out = withTemp(doc, (f) => compareScan(root, f));
    expect(out.join("\n")).toContain(`${gone.location}:${gone.line}`);
    expect(out.join("\n")).toContain("pnpm cbom:scan");
  });
});
