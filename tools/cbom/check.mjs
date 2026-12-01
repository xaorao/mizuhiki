// `pnpm cbom:check`: rebuilds the CBOM from the tree and fails when the committed one differs, when a use of raw
// cryptography has no inventory entry, when the inventory has gone stale, or when the CBOM is not a valid CycloneDX 1.6 BOM.
// It reads files only; it never touches the network.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CBOM_PATH, SNAPSHOT_PATH, buildFromDisk, render } from "./build.mjs";
import * as defaultInventory from "./inventory.mjs";
import { refProblems, schemaProblems } from "./schema.mjs";

export const AGILITY_PATH = "docs/cbom/crypto-agility.md";

const keyOf = (c, o) => `${c["bom-ref"]}  ${o.location}:${o.line ?? ""}`;
const placesOf = (cbom) =>
  new Map(cbom.components.flatMap((c) => (c.evidence?.occurrences ?? []).map((o) => [keyOf(c, o), o])));

/** A short, readable account of how the committed CBOM differs from a fresh build. */
export function describeDrift(committed, fresh) {
  const out = [];
  const a = new Map(committed.components.map((c) => [c["bom-ref"], c]));
  const b = new Map(fresh.components.map((c) => [c["bom-ref"], c]));
  for (const ref of b.keys()) if (!a.has(ref)) out.push(`  new component ${ref}`);
  for (const ref of a.keys()) if (!b.has(ref)) out.push(`  component gone ${ref}`);
  const pa = placesOf(committed);
  const pb = placesOf(fresh);
  for (const k of pb.keys()) if (!pa.has(k)) out.push(`  new evidence ${k}`);
  for (const k of pa.keys()) if (!pb.has(k)) out.push(`  evidence gone ${k}`);
  if (out.length === 0) out.push("  only values differ (versions, descriptions, properties or order)");
  return out.length > 24 ? [...out.slice(0, 24), `  ... and ${out.length - 24} more`] : out;
}

/** Everything wrong, as lines; empty means the CBOM is current and valid. */
export function checkAll(root, inventory = defaultInventory) {
  const failures = [];
  const built = buildFromDisk(root, inventory);
  failures.push(...built.problems);
  for (const h of built.uncovered)
    failures.push(
      `${h.file}:${h.line}: raw cryptography (${h.id}) that no inventory entry accounts for: ${h.text.slice(0, 100)}\n    classify it in tools/cbom/inventory.mjs, then run pnpm cbom:build`,
    );

  const path = join(root, CBOM_PATH);
  if (!existsSync(path)) failures.push(`${CBOM_PATH} does not exist; run pnpm cbom:build`);
  else {
    const text = readFileSync(path, "utf8");
    if (text !== render(built.cbom)) {
      let drift = ["  (the committed file is not valid JSON)"];
      try {
        drift = describeDrift(JSON.parse(text), built.cbom);
      } catch {
        // reported above
      }
      failures.push(
        `${CBOM_PATH} is out of date with the code; run pnpm cbom:build and review the diff:\n${drift.join("\n")}`,
      );
    }
    try {
      const doc = JSON.parse(text);
      failures.push(...schemaProblems(doc), ...refProblems(doc));
    } catch (e) {
      failures.push(`${CBOM_PATH} is not valid JSON: ${e.message}`);
    }
  }
  failures.push(...schemaProblems(built.cbom), ...refProblems(built.cbom));

  // The agility statement names every algorithm the CBOM lists, so a new algorithm cannot be added without saying
  // how it would be replaced.
  const agility = existsSync(join(root, AGILITY_PATH)) ? readFileSync(join(root, AGILITY_PATH), "utf8") : "";
  if (!agility) failures.push(`${AGILITY_PATH} does not exist`);
  for (const a of inventory.algorithms) {
    if (!agility.includes(`\`${a.id}\``))
      failures.push(`${AGILITY_PATH} does not say how ${a.name} would be replaced (expected a row for \`${a.id}\`)`);
  }
  return failures;
}

const solidityEvidence = (cbom) => {
  const out = new Set();
  for (const c of cbom.components ?? [])
    for (const o of c.evidence?.occurrences ?? [])
      if (o.line !== undefined && o.location.endsWith(".sol"))
        out.add(`${c["bom-ref"]}  ${o.location.split("/").pop()}:${o.line}  ${o.symbol}`);
  return out;
};

/**
 * Compares a fresh QoreScan scan of the contracts (the QoreScan GitHub Action's output in CI) with the Solidity evidence
 * in the committed snapshot. Paths are compared by file name, because the two scans are rooted at different directories.
 */
export function compareScan(root, freshPath) {
  const fresh = solidityEvidence(JSON.parse(readFileSync(freshPath, "utf8")));
  const snap = solidityEvidence(JSON.parse(readFileSync(join(root, SNAPSHOT_PATH), "utf8")));
  const out = [];
  for (const k of fresh) if (!snap.has(k)) out.push(`QoreScan finds, the snapshot lacks: ${k}`);
  for (const k of snap) if (!fresh.has(k)) out.push(`the snapshot has, QoreScan no longer finds: ${k}`);
  if (out.length) out.push(`${SNAPSHOT_PATH} is stale: run pnpm cbom:scan, then pnpm cbom:build`);
  return out;
}
