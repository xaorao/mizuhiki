// Validates a CBOM against the official CycloneDX 1.6 JSON schema, with the schema files that ship in the pinned
// @cyclonedx/cyclonedx-library, and checks that every bom-ref used is defined exactly once.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";

const require = createRequire(import.meta.url);

function schemaDir() {
  let dir = dirname(require.resolve("@cyclonedx/cyclonedx-library"));
  for (;;) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === "@cyclonedx/cyclonedx-library")
      break;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("@cyclonedx/cyclonedx-library is not installed");
    dir = parent;
  }
  return join(dir, "res", "schema");
}

let validator;
function compiled() {
  if (validator) return validator;
  const dir = schemaDir();
  const read = (f) => JSON.parse(readFileSync(join(dir, f), "utf8"));
  const ajv = new Ajv({
    strict: false,
    schemas: {
      "http://cyclonedx.org/schema/spdx.SNAPSHOT.schema.json": read("spdx.SNAPSHOT.schema.json"),
      "http://cyclonedx.org/schema/cryptography-defs.SNAPSHOT.schema.json": read(
        "cryptography-defs.SNAPSHOT.schema.json",
      ),
      "http://cyclonedx.org/schema/jsf-0.82.SNAPSHOT.schema.json": read("jsf-0.82.SNAPSHOT.schema.json"),
    },
  });
  addFormats(ajv);
  // Formats ajv-formats does not implement; the schema uses them for URIs and addresses that are not checked here.
  for (const f of ["iri-reference", "iri", "idn-email", "idn-hostname"]) ajv.addFormat(f, true);
  validator = ajv.compile(read("bom-1.6.SNAPSHOT.schema.json"));
  return validator;
}

/** Problems with the document's shape, as readable lines; empty when it is a valid CycloneDX 1.6 BOM. */
export function schemaProblems(doc) {
  const v = compiled();
  if (v(doc)) return [];
  return (v.errors ?? [])
    .slice(0, 10)
    .map((e) => `CycloneDX 1.6 schema: ${e.instancePath || "/"} ${e.message ?? "is invalid"}`);
}

/** Every bom-ref is defined once, and every reference to one resolves. */
export function refProblems(doc) {
  const out = [];
  const defined = new Map();
  const define = (ref, where) => {
    if (ref === undefined) return;
    if (defined.has(ref)) out.push(`bom-ref ${ref} is defined twice (${defined.get(ref)} and ${where})`);
    else defined.set(ref, where);
  };
  define(doc.metadata?.component?.["bom-ref"], "metadata.component");
  for (const c of doc.components ?? []) define(c["bom-ref"], `component ${c.name}`);
  const used = [];
  for (const c of doc.components ?? []) {
    const cp = c.cryptoProperties;
    used.push(...(cp?.protocolProperties?.cryptoRefArray ?? []).map((r) => [r, `${c["bom-ref"]} cryptoRefArray`]));
    for (const k of ["algorithmRef", "signatureAlgorithmRef", "subjectPublicKeyRef", "relatedCryptographicAssets"]) {
      const v = cp?.relatedCryptoMaterialProperties?.[k] ?? cp?.certificateProperties?.[k];
      if (typeof v === "string") used.push([v, `${c["bom-ref"]} ${k}`]);
    }
    for (const suite of cp?.protocolProperties?.cipherSuites ?? [])
      for (const a of suite.algorithms ?? []) used.push([a, `${c["bom-ref"]} cipher suite`]);
  }
  for (const d of doc.dependencies ?? []) {
    used.push([d.ref, "dependencies.ref"]);
    for (const r of [...(d.dependsOn ?? []), ...(d.provides ?? [])]) used.push([r, `dependencies of ${d.ref}`]);
  }
  for (const [ref, where] of used)
    if (!defined.has(ref)) out.push(`bom-ref ${ref} is used by ${where} but defined nowhere`);
  return out;
}
