// pnpm cbom:check | cbom:build | cbom:scan, and `compare-scan <file>` for CI
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CBOM_PATH, buildFromDisk, render } from "./build.mjs";
import { checkAll, compareScan } from "./check.mjs";
import { runScan } from "./scan.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const cmd = process.argv[2] ?? "check";

if (cmd === "check") {
  const failures = checkAll(root);
  if (failures.length) {
    console.error(`cbom check failed (${failures.length}):\n${failures.map((f) => `- ${f}`).join("\n")}`);
    process.exit(1);
  }
  const { cbom } = buildFromDisk(root);
  console.log(`cbom check: ${CBOM_PATH} is current (${cbom.components.length} components, valid CycloneDX 1.6)`);
} else if (cmd === "build") {
  const { cbom, problems, uncovered } = buildFromDisk(root);
  const bad = [
    ...problems,
    ...uncovered.map(
      (h) =>
        `${h.file}:${h.line}: raw cryptography (${h.id}) that no inventory entry accounts for: ${h.text.slice(0, 100)}`,
    ),
  ];
  if (bad.length) {
    console.error(`cbom build refused (${bad.length}):\n${bad.map((f) => `- ${f}`).join("\n")}`);
    process.exit(1);
  }
  writeFileSync(join(root, CBOM_PATH), render(cbom));
  console.log(`wrote ${CBOM_PATH} (${cbom.components.length} components)`);
} else if (cmd === "compare-scan") {
  const file = process.argv[3];
  if (!file) {
    console.error("usage: node tools/cbom/cli.mjs compare-scan <cbom written by QoreScan for contracts/src>");
    process.exit(2);
  }
  const out = compareScan(root, file);
  if (out.length) {
    console.error(`QoreScan and the snapshot disagree:\n${out.map((f) => `- ${f}`).join("\n")}`);
    process.exit(1);
  }
  console.log("QoreScan's scan of the contracts matches the snapshot");
} else if (cmd === "scan") {
  const { tls } = await runScan(root);
  console.log(`scanned with QoreScan (tls: ${tls.join(", ")}); now run pnpm cbom:build`);
} else {
  console.error("usage: node tools/cbom/cli.mjs check | build | scan | compare-scan <file>");
  process.exit(2);
}
