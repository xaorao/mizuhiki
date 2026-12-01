// Puts each cover into our card's slot on the real fest gallery (https://build.qorechain.io/projects, Encrypted Apps)
// and renders it alone at the gallery's thumbnail width, so the covers can be judged at true size. Public page, no login.
// Writes to docs/cover/compare/:
//   row-<v>.png        our card with its neighbours in the live gallery, 1x
//   badge-<v>.png      our card with the "#7" rank badge the gallery draws on ranked cards, 1x
//   alone-250.png      current cover and A, B, C at 250 px wide, 1x;  alone-250-x3.jpg the same enlarged 3x for reading
//   thumb-<v>.png      each cover alone at 250 px wide, 1x, for tools/ocr-check.mjs
//   row-<v>@2x.jpg     the live row at 2x (a retina screen)
// The larger pictures are JPEG (quality 90) to keep the repository small; the true-size crops stay PNG.
//   hero-<v>.jpg       our project page (/p/mizuhiki) top at 1440 wide, where the cover is a 1440x460 centre-cropped banner
//   hero-mobile-<v>.jpg  the same at 390 wide, uncropped 16:9
//   tile-<v>.png       the 48x48 centre-cropped square the project page's timeline uses, shown at 4x
//   gallery-compare.jpg  the four rows stacked, for a side-by-side read;  hero-compare.jpg  the four banners stacked
// Usage: node docs/cover/tools/compare.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "./playwright.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = (f) => join(root, "compare", f);
const sources = {
  current: join(root, "assets", "previous-cover.jpg"),
  a: join(root, "cover-a.jpg"),
  b: join(root, "cover-b.jpg"),
  c: join(root, "cover-c.jpg"),
};
const dataUrl = (file) => `data:image/jpeg;base64,${readFileSync(file).toString("base64")}`;
const GALLERY = "https://build.qorechain.io/projects";

const browser = await chromium.launch();

/** Opens the gallery filtered to Encrypted Apps with `cover` in our card; returns the page and our card. */
async function openGallery(scale, cover, withBadge) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: scale });
  const page = await context.newPage();
  await page.goto(GALLERY, { waitUntil: "networkidle", timeout: 60_000 });
  await page.locator("select", { hasText: "All categories" }).first().selectOption({ label: "Encrypted Apps" });
  const card = page.locator("a[href='/p/mizuhiki']").first();
  await card.waitFor();
  await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(800);
  await card.evaluate(
    async (el, { src, badge }) => {
      const img = el.querySelector("img");
      img.removeAttribute("loading");
      img.removeAttribute("srcset");
      img.src = src;
      await img.decode();
      // Hover zoom would shift the pixels, so the card is measured at rest.
      img.style.transition = "none";
      if (badge) {
        const span = document.createElement("span");
        span.className = "absolute start-3 top-3 rounded-full bg-bg/80 px-2.5 py-1 font-mono text-xs text-teal";
        span.textContent = "#7";
        img.parentElement.appendChild(span);
      }
    },
    { src: cover, badge: withBadge },
  );
  // Every neighbouring thumbnail must be loaded before the picture is taken.
  await page.waitForFunction(() =>
    [...document.images].every((i) => i.getBoundingClientRect().top > innerHeight || i.complete),
  );
  await page.waitForTimeout(600);
  return { context, page, card };
}

for (const [v, file] of Object.entries(sources)) {
  for (const scale of [1, 2]) {
    const { context, page, card } = await openGallery(scale, dataUrl(file), false);
    const box = await card.boundingBox();
    const grid = await card.evaluate((el) => {
      const r = el.parentElement.parentElement.getBoundingClientRect();
      return { x: r.x, width: r.width };
    });
    await page.screenshot({
      path: out(scale === 1 ? `row-${v}.png` : `row-${v}@2x.jpg`),
      ...(scale === 1 ? {} : { type: "jpeg", quality: 90 }),
      clip: { x: grid.x - 12, y: box.y - 12, width: grid.width + 24, height: box.height + 24 },
    });
    if (scale === 1 && v !== "current") {
      // The badge is drawn by the gallery on ranked cards, so the cover must leave that corner empty.
      await context.close();
      const withBadge = await openGallery(1, dataUrl(file), true);
      const b = await withBadge.card.boundingBox();
      await withBadge.page.screenshot({
        path: out(`badge-${v}.png`),
        clip: { x: b.x - 6, y: b.y - 6, width: b.width + 12, height: b.height + 12 },
      });
      await withBadge.context.close();
    } else {
      await context.close();
    }
  }
}

/** Opens our project page with `cover` in every place the page shows our project image. */
async function openProject(width, height, scale, cover) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale });
  const page = await context.newPage();
  await page.goto("https://build.qorechain.io/p/mizuhiki", { waitUntil: "networkidle", timeout: 60_000 });
  await page.evaluate(async (src) => {
    for (const img of document.querySelectorAll("img[src*='/project/']")) {
      img.removeAttribute("srcset");
      img.src = src;
      await img.decode();
    }
  }, cover);
  await page.waitForTimeout(500);
  return { context, page };
}

for (const [v, file] of Object.entries(sources)) {
  const desktop = await openProject(1440, 1000, 1, dataUrl(file));
  await desktop.page.screenshot({
    path: out(`hero-${v}.jpg`),
    type: "jpeg",
    quality: 90,
    clip: { x: 0, y: 0, width: 1440, height: 700 },
  });
  await desktop.context.close();
  const mobile = await openProject(390, 844, 2, dataUrl(file));
  await mobile.page.screenshot({
    path: out(`hero-mobile-${v}.jpg`),
    type: "jpeg",
    quality: 90,
    clip: { x: 0, y: 0, width: 390, height: 420 },
  });
  await mobile.context.close();
  const tile = await openProject(1440, 1000, 4, dataUrl(file));
  const first = tile.page.locator("img.size-12").first();
  await first.scrollIntoViewIfNeeded();
  const t = await first.boundingBox();
  await tile.page.screenshot({
    path: out(`tile-${v}.png`),
    clip: { x: t.x - 6, y: t.y - 6, width: t.width + 12, height: t.height + 12 },
  });
  await tile.context.close();
}

// Each cover alone at 250 px wide, on the gallery's own ground.
const ground = await (async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(GALLERY, { waitUntil: "domcontentloaded", timeout: 60_000 });
  const colour = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await context.close();
  return colour;
})();
const tiles = Object.entries(sources)
  .map(([v, f]) => `<figure><img src="${dataUrl(f)}" alt=""><figcaption>${v}</figcaption></figure>`)
  .join("");
const sheet = `<!doctype html><meta charset="utf-8"><style>
  body{margin:0;padding:16px;background:${ground};display:flex;gap:16px;font:12px system-ui;color:#9aa}
  figure{margin:0}img{display:block;width:250px;height:auto;border-radius:6px}figcaption{margin-top:6px}
</style>${tiles}`;
const context = await browser.newContext({ viewport: { width: 4 * 250 + 5 * 16, height: 190 }, deviceScaleFactor: 1 });
const page = await context.newPage();
await page.setContent(sheet);
await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
await page.screenshot({ path: out("alone-250.png") });
for (const [i, v] of Object.keys(sources).entries()) {
  await page.screenshot({
    path: out(`thumb-${v}.png`),
    clip: { x: 16 + i * (250 + 16), y: 16, width: 250, height: Math.round((250 * 9) / 16) },
  });
}
const png = readFileSync(out("alone-250.png")).toString("base64");
const big = await context.newPage();
await big.setViewportSize({ width: 3 * (4 * 250 + 80), height: 3 * 190 });
await big.setContent(
  `<body style="margin:0;background:${ground}"><img style="width:100%;image-rendering:pixelated" src="data:image/png;base64,${png}">`,
);
await big.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
writeFileSync(out("alone-250-x3.jpg"), await big.screenshot({ type: "jpeg", quality: 90 }));
await context.close();

/** Stacks the named images with their version letter, for one side-by-side picture. */
async function stack(files, target, width) {
  const body = files
    .map(
      ([v, f]) =>
        `<figure><img src="data:image/${f.endsWith(".jpg") ? "jpeg" : "png"};base64,${readFileSync(out(f)).toString("base64")}" alt=""><figcaption>${v}</figcaption></figure>`,
    )
    .join("");
  const ctx = await browser.newContext({ viewport: { width, height: 400 }, deviceScaleFactor: 1 });
  const pg = await ctx.newPage();
  await pg.setContent(`<!doctype html><meta charset="utf-8"><style>
    body{margin:0;padding:16px;background:${ground};font:600 14px system-ui;color:#9aa;display:flex;flex-direction:column;gap:14px}
    figure{margin:0;display:flex;flex-direction:column}img{display:block;width:100%;height:auto}figcaption{margin:0 0 4px;order:-1}
  </style>${body}`);
  await pg.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  writeFileSync(out(target), await pg.screenshot({ fullPage: true, type: "jpeg", quality: 90 }));
  await ctx.close();
}
const labels = { current: "current cover", a: "A", b: "B", c: "C" };
await stack(
  Object.keys(sources).map((v) => [labels[v], `row-${v}.png`]),
  "gallery-compare.jpg",
  1168,
);
await stack(
  Object.keys(sources).map((v) => [labels[v], `hero-${v}.jpg`]),
  "hero-compare.jpg",
  1472,
);
await browser.close();
console.log("wrote", out(""));
