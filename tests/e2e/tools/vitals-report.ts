/**
 * Web Vitals of every public page on the phone profile (W2.5): cold cache, 4x CPU slowdown, 150 ms round trip,
 * 1.6 Mbps. Prints the median of N runs per page and writes the numbers as JSON.
 * Usage: WEB_URL=http://localhost:3091 tsx tools/vitals-report.ts [runs=3] [out.json]
 */
import { chromium, devices } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { PUBLIC_PAGES, pageCost, readVitals, settle, useMobileProfile, type Vitals } from "../specs/perf";

const BASE = process.env.WEB_URL ?? "http://localhost:3000";
const RUNS = Number(process.argv[2] ?? 3);
const OUT = process.argv[3];

const PAGES = (process.env.PAGES ?? Object.keys(PUBLIC_PAGES).join(",")).split(",");

const median = (xs: number[]) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? (s[Math.floor(s.length / 2)] as number) : NaN;
};

const browser = await chromium.launch();
const rows: Record<string, unknown>[] = [];
for (const path of PAGES) {
  const samples: (Vitals & Awaited<ReturnType<typeof pageCost>>)[] = [];
  for (let i = 0; i < RUNS; i++) {
    const ctx = await browser.newContext({ ...devices["Pixel 7"], viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    await useMobileProfile(ctx);
    await page.goto(`${BASE}${path}`, { waitUntil: "load" });
    await settle(page, 2500);
    try {
      await PUBLIC_PAGES[path]?.(page);
    } catch {
      // The interaction is only there to feed INP.
    }
    await page.waitForTimeout(800);
    const v = await readVitals(page);
    const c = await pageCost(page);
    // LCP and CLS are final at the first input or when the page is hidden; reading them now is the settled value.
    samples.push({ ...v, ...c });
    await ctx.close();
  }
  const m = (k: keyof (typeof samples)[number]) => median(samples.map((s) => Number(s[k])));
  const row = {
    page: path,
    LCP: Math.round(m("LCP")),
    CLS: Math.round(m("CLS") * 1000) / 1000,
    INP: Math.round(m("INP")),
    FCP: Math.round(m("FCP")),
    TTFB: Math.round(m("TTFB")),
    TBT: Math.round(m("tbtMs")),
    requests: Math.round(m("requests")),
    transferKB: Math.round(m("transferKB")),
    jsKB: Math.round(m("jsKB")),
    fontKB: Math.round(m("fontKB")),
    imageKB: Math.round(m("imageKB")),
    lcpEl: samples[0]?.lcpElement ?? "",
  };
  rows.push(row);
  console.log(JSON.stringify(row));
}
await browser.close();
console.table(rows);
if (OUT) writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), runs: RUNS, base: BASE, rows }, null, 2));
