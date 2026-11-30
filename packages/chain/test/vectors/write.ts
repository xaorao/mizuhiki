/** Writes contracts/test/vectors/actions.json: pnpm --filter @mizuhiki/chain vectors */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { VECTORS_PATH, buildVectors } from "./build";

const v = buildVectors();
mkdirSync(dirname(fileURLToPath(VECTORS_PATH)), { recursive: true });
writeFileSync(VECTORS_PATH, `${JSON.stringify(v, null, 2)}\n`);
console.log(`wrote ${v.steps.length} steps and ${v.names.length} names to ${fileURLToPath(VECTORS_PATH)}`);
