// Renders the cover sources (docs/cover/cover-*.html) to JPG files next to them (1600x900; the Notion banner 2000x800).
// Usage: node docs/cover/tools/render.mjs [a|b|c|notion ...]   (default: a, b and c)
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "./playwright.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const versions = process.argv.length > 2 ? process.argv.slice(2) : ["a", "b", "c"];
const MAX_BYTES = 5 * 1024 * 1024;

const browser = await chromium.launch();
/** The Notion banner is wider: Notion crops a cover to a strip (about 4:1 on a desktop, 2:1 on a phone). */
const SIZES = { notion: { width: 2000, height: 800 } };
for (const v of versions) {
  const context = await browser.newContext({
    viewport: SIZES[v] ?? { width: 1600, height: 900 },
    deviceScaleFactor: 1,
  });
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
  await context.close();
  const bytes = statSync(out).size;
  if (problems.length) throw new Error(`cover-${v}: ${problems.join("; ")}`);
  if (bytes >= MAX_BYTES) throw new Error(`cover-${v}.jpg is ${bytes} bytes, over 5 MB`);
  const { width, height } = SIZES[v] ?? { width: 1600, height: 900 };
  console.log(`cover-${v}.jpg  ${width}x${height}  ${(bytes / 1024).toFixed(0)} KB`);
}
await browser.close();
