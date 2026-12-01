// Renders the cover sources (docs/cover/cover-*.html) to 1600x900 JPG files next to them.
// Usage: node docs/cover/tools/render.mjs [a|b|c ...]   (default: all)
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "./playwright.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const versions = process.argv.length > 2 ? process.argv.slice(2) : ["a", "b", "c"];
const MAX_BYTES = 5 * 1024 * 1024;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
for (const v of versions) {
  const page = await context.newPage();
  const problems = [];
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("requestfailed", (r) => problems.push(`request failed: ${r.url()}`));
  await page.goto(pathToFileURL(join(root, `cover-${v}.html`)).href, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  const out = join(root, `cover-${v}.jpg`);
  await page.screenshot({ path: out, type: "jpeg", quality: 93 });
  await page.close();
  const bytes = statSync(out).size;
  if (problems.length) throw new Error(`cover-${v}: ${problems.join("; ")}`);
  if (bytes >= MAX_BYTES) throw new Error(`cover-${v}.jpg is ${bytes} bytes, over 5 MB`);
  console.log(`cover-${v}.jpg  1600x900  ${(bytes / 1024).toFixed(0)} KB`);
}
await browser.close();
