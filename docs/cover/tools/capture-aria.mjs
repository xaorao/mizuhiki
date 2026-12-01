// Captures the live demo page (/@aria) as a phone screenshot for the covers. Public page, no login.
// Usage: node docs/cover/tools/capture-aria.mjs [url]   (default https://mizuhiki-app.vercel.app/@aria)
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "./playwright.mjs";

const url = process.argv[2] ?? "https://mizuhiki-app.vercel.app/@aria";
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "aria-phone.png");

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  reducedMotion: "reduce",
});
const page = await context.newPage();
const problems = [];
page.on("console", (m) => {
  if (m.type() === "error") problems.push(m.text());
});
page.on("pageerror", (e) => problems.push(e.message));
page.on("requestfailed", (r) => problems.push(`request failed: ${r.url()}`));
const res = await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
if (!res?.ok()) throw new Error(`${url} answered ${res?.status()}`);
await page.getByText("Pay Aria").first().waitFor();
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(2500);
await page.screenshot({ path: out });
await browser.close();
if (problems.length) throw new Error(`console problems on ${url}:\n${problems.join("\n")}`);
console.log(`wrote ${out} from ${url}`);
