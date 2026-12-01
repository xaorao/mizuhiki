/**
 * The files crawlers, phones and security researchers ask every site for: robots.txt, the sitemap, the web manifest
 * and security.txt. Each must answer, and say what the site means it to.
 */
import { test, expect } from "./fixtures";

test("robots.txt, the sitemap, the web manifest and security.txt answer with what they should", async ({ request }) => {
  test.skip(test.info().project.name !== "desktop", "plain HTTP checks: once is enough");
  const robots = await request.get("/robots.txt");
  expect(robots.status()).toBe(200);
  const r = await robots.text();
  for (const kept of ["/app", "/status/", "/i/", "/library"]) expect(r).toContain(`Disallow: ${kept}`);
  expect(r).toMatch(/Sitemap: https?:\/\/\S+\/sitemap\.xml/);

  const sitemap = await request.get("/sitemap.xml");
  expect(sitemap.status()).toBe(200);
  const s = await sitemap.text();
  for (const page of ["/judge", "/onchain", "/tour", "/@aria"]) expect(s).toContain(page);
  expect(s).not.toContain("/app");

  const manifest = await request.get("/manifest.webmanifest");
  expect(manifest.status()).toBe(200);
  const m = (await manifest.json()) as { name: string; icons: { src: string }[] };
  expect(m.name).toBe("Mizuhiki");
  for (const icon of m.icons) expect((await request.get(icon.src)).status(), icon.src).toBe(200);

  const sec = await request.get("/.well-known/security.txt");
  expect(sec.status()).toBe(200);
  const t = await sec.text();
  expect(t).toMatch(/^Contact: https:\/\/\S+$/m);
  const expires = /^Expires: (\S+)$/m.exec(t)?.[1] ?? "";
  expect(Date.parse(expires)).toBeGreaterThan(Date.now());
});
