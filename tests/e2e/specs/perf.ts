/**
 * Performance measuring on a mid-range phone profile (W2.5): the Lighthouse mobile simulation constants (150 ms round
 * trip, 1.6 Mbps down, 750 Kbps up, 4x CPU slowdown) applied through the DevTools protocol, and the reference
 * web-vitals library (Next.js ships its compiled copy) injected into every page before any script runs.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import type { BrowserContext, Page } from "@playwright/test";

export const PHONE_PROFILE = {
  cpuSlowdown: 4,
  rttMs: 150,
  downKbps: 1638.4,
  upKbps: 750,
} as const;

const webVitalsSource = (() => {
  const req = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
  return readFileSync(req.resolve("next/dist/compiled/web-vitals"), "utf8");
})();

/** Collects the five numbers on window.__vitals as they settle. Values are the latest report of each metric. */
const COLLECTOR = `(() => {
  window.__name = window.__name || function (f) { return f; };
  var module = { exports: {} }; var exports = module.exports; var __dirname = "";
  ${webVitalsSource}
  var wv = module.exports;
  var v = (window.__vitals = {});
  var on = function (name, fn) { fn(function (m) { v[name] = m.value; if (m.entries && m.entries.length && name === "LCP") { var e = m.entries[m.entries.length - 1]; v.lcpElement = (e.element && (e.element.tagName + (e.element.className && typeof e.element.className === "string" ? "." + e.element.className.split(" ")[0] : ""))) || ""; } }, { reportAllChanges: true }); };
  on("LCP", wv.onLCP); on("CLS", wv.onCLS); on("INP", wv.onINP); on("FCP", wv.onFCP); on("TTFB", wv.onTTFB);
})();`;

export interface Vitals {
  LCP?: number;
  CLS?: number;
  INP?: number;
  FCP?: number;
  TTFB?: number;
  lcpElement?: string;
}

/** Applies the phone profile to every page of the context, and starts the web-vitals collector in each. */
export async function useMobileProfile(context: BrowserContext, profile = PHONE_PROFILE): Promise<void> {
  await context.addInitScript(LONG_TASKS + COLLECTOR);
  const apply = async (page: Page) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuSlowdown });
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: profile.rttMs,
      downloadThroughput: (profile.downKbps * 1024) / 8,
      uploadThroughput: (profile.upKbps * 1024) / 8,
    });
  };
  for (const p of context.pages()) await apply(p);
  context.on("page", (p) => void apply(p));
}

export async function readVitals(page: Page): Promise<Vitals> {
  return page.evaluate(() => (window as unknown as { __vitals?: Vitals }).__vitals ?? {});
}

/** Transfer and script cost of the page so far: bytes over the wire by kind, and the main-thread long-task total. */
export async function pageCost(page: Page): Promise<{
  requests: number;
  transferKB: number;
  jsKB: number;
  cssKB: number;
  fontKB: number;
  imageKB: number;
  tbtMs: number;
  longTasks: number;
  domNodes: number;
}> {
  return page.evaluate(() => {
    const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const by = (f: (r: PerformanceResourceTiming) => boolean) =>
      Math.round(res.filter(f).reduce((a, r) => a + (r.transferSize || 0), 0) / 102.4) / 10;
    const lt = (window as unknown as { __longTasks?: { start: number; duration: number }[] }).__longTasks ?? [];
    return {
      requests: res.length + 1,
      transferKB:
        Math.round((nav?.transferSize ?? 0) / 102.4 + res.reduce((a, r) => a + (r.transferSize || 0), 0) / 102.4) / 10,
      jsKB: by((r) => r.initiatorType === "script" || /\.js(\?|$)/.test(r.name)),
      cssKB: by((r) => /\.css(\?|$)/.test(r.name)),
      fontKB: by((r) => /\.(woff2?|ttf|otf)(\?|$)/.test(r.name)),
      imageKB: by((r) => r.initiatorType === "img" || /\.(png|jpe?g|webp|avif|svg|gif)(\?|$)/.test(r.name)),
      tbtMs: Math.round(lt.reduce((a, t) => a + Math.max(0, t.duration - 50), 0)),
      longTasks: lt.length,
      domNodes: document.getElementsByTagName("*").length,
    };
  });
}

/** Records long tasks (Total Blocking Time is the sum of each one's time past 50 ms). */
export const LONG_TASKS = `(() => {
  window.__longTasks = [];
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__longTasks.push({ start: e.startTime, duration: e.duration }); }).observe({ type: "longtask", buffered: true });
  } catch (e) {}
})();`;

/** Wait for a page to settle: load fired, then a quiet period with no new network activity. */
export async function settle(page: Page, quietMs = 1500): Promise<void> {
  await page.waitForLoadState("load");
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => undefined);
  await page.waitForTimeout(quietMs);
}

/** Every public page the vitals are enforced on, with the first thing a person does there (so INP has a real input). */
export const PUBLIC_PAGES: Record<string, (p: Page) => Promise<void>> = {
  "/": async (p) => {
    await p.locator("summary").first().click();
    await p.getByLabel("Your page name").first().click();
    await p.keyboard.type("hello", { delay: 40 });
  },
  "/@aria": async (p) => {
    await p.getByRole("button", { name: "Share or show QR code" }).click();
  },
  "/onchain": async (p) => {
    await p.keyboard.press("Tab");
    await p.getByRole("button").first().click();
  },
  "/judge": async (p) => {
    await p.keyboard.press("Tab");
    await p.getByRole("button").first().click();
  },
  "/tour": async (p) => {
    await p.keyboard.press("Tab");
    await p.getByRole("button").first().click();
  },
  "/signup": async (p) => {
    await p.getByRole("textbox").first().click();
    await p.keyboard.type("hello", { delay: 40 });
  },
  "/proof": async (p) => {
    await p.keyboard.press("Tab");
    await p.getByRole("button").first().click();
  },
  "/legal/privacy": async (p) => {
    await p.keyboard.press("Tab");
    await p.getByRole("heading", { level: 1 }).first().click();
  },
  "/legal/terms": async (p) => {
    await p.keyboard.press("Tab");
    await p.getByRole("heading", { level: 1 }).first().click();
  },
  "/legal/report": async (p) => {
    await p.keyboard.press("Tab");
    await p.getByRole("heading", { level: 1 }).first().click();
  },
  "/login": async (p) => {
    await p.getByLabel("Recovery phrase").click();
    await p.keyboard.type("lantern", { delay: 40 });
  },
};
