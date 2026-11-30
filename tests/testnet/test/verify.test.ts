/**
 * `pnpm verify` must fail when what it is shown is not true. Each case puts a lying server between it and the real
 * site or API, runs the real command, and expects exit 1 with the right check failing and the honest ones passing.
 */
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SITE = "https://mizuhiki-app.vercel.app";
let api = "";
let server: Server;
let base = "";
/** What the lying server does to each answer it relays. */
let lie: (path: string, body: string) => string = (_p, b) => b;

function verify(env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(
      "npx",
      ["tsx", "src/verify.ts"],
      { cwd: new URL("..", import.meta.url), env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
    );
  });
}
const line = (out: string, what: RegExp) => out.split("\n").find((l) => what.test(l)) ?? "";

beforeAll(async () => {
  api = ((await (await fetch(`${SITE}/deployment.json`)).json()) as { api: string }).api;
  server = createServer((req, res) => {
    const path = req.url ?? "/";
    const upstream = path === "/deployment.json" ? `${SITE}${path}` : `${api}${path}`;
    void fetch(upstream).then(async (r) => {
      const body = lie(path, await r.text());
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
      res.end(body);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

describe("pnpm verify against a lying server", () => {
  it("a site that names other contracts fails the site check", async () => {
    lie = (path, body) =>
      path === "/deployment.json"
        ? body.replace(/"registry":"0x[0-9a-f]{40}"/i, '"registry":"0x000000000000000000000000000000000000dead"')
        : body;
    const r = await verify({ MZK_SITE: base, MZK_API_URL: api });
    expect(r.code).toBe(1);
    expect(line(r.out, /names this repository's network/)).toMatch(/FAIL .*0x000000000000000000000000000000000000dead/);
    expect(line(r.out, /MizuhikiRegistry 0x.*recorded build/)).toMatch(/PASS/);
  }, 600_000);

  it("a page changed after it was signed fails that page's signature check, and only that page's", async () => {
    lie = (path, body) =>
      path === "/pages/aria" ? body.replace(/"bio":"[^"]*"/, '"bio":"Pay me at a new address"') : body;
    const r = await verify({ MZK_API_URL: base });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/@aria\n(.*\n)*?\s+FAIL\s+the page is signed by that key/);
    expect(r.out).toMatch(/@rohan\.law\n(.*\n)*?\s+PASS\s+the page is signed by that key/);
  }, 600_000);

  it("another account's sealing card served for a page fails the card check", async () => {
    const rohan = (await (await fetch(`${api}/pages/rohan.law`)).json()) as { card: unknown };
    lie = (path, body) => {
      if (path !== "/pages/aria") return body;
      const page = JSON.parse(body) as { card: unknown };
      page.card = rohan.card;
      return JSON.stringify(page);
    };
    const r = await verify({ MZK_API_URL: base });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/@aria\n(.*\n)*?\s+FAIL\s+its sealing card is bound/);
  }, 600_000);
});
