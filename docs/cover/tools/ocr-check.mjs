// Reads each cover at the gallery's thumbnail width (compare/thumb-<v>.png, 250 px) with tesseract and prints what it
// finds, as a check that the wordmark and headline survive downsizing. Needs tesseract (brew install tesseract) and a
// prior run of compare.mjs. Usage: node docs/cover/tools/ocr-check.mjs
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "compare");
for (const v of ["current", "a", "b", "c"]) {
  const text = execFileSync("tesseract", [join(dir, `thumb-${v}.png`), "-", "--psm", "11"], { encoding: "utf8" });
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /[A-Za-z]{3}/.test(l));
  console.log(`${v.padEnd(8)} ${JSON.stringify(lines)}`);
}
