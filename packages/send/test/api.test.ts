import { describe, expect, it } from "vitest";
import { ApiError, DEFAULT_SITE, SendError, discoverApi, httpApi, normalizeBaseUrl } from "../src";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("normalizeBaseUrl", () => {
  it("keeps an https address and drops a trailing slash, query and fragment", () => {
    expect(normalizeBaseUrl("https://api.example.org/")).toBe("https://api.example.org");
    expect(normalizeBaseUrl("https://api.example.org/v1//?x=1#y")).toBe("https://api.example.org/v1");
  });
  it("allows plain http only for this machine", () => {
    expect(normalizeBaseUrl("http://127.0.0.1:4000")).toBe("http://127.0.0.1:4000");
    expect(normalizeBaseUrl("http://localhost:4051/")).toBe("http://localhost:4051");
    expect(() => normalizeBaseUrl("http://api.example.org")).toThrow(SendError);
    expect(() => normalizeBaseUrl("http://127.0.0.1.example.org")).toThrow(SendError);
  });
  it("refuses what is not an address, other schemes and credentials, as a usage problem that sent nothing", () => {
    for (const bad of ["", "api", "ftp://x.example", "file:///etc/passwd", "https://user:pw@api.example.org"]) {
      try {
        normalizeBaseUrl(bad);
        throw new Error(`accepted ${bad}`);
      } catch (e) {
        expect(e).toBeInstanceOf(SendError);
        expect((e as SendError).kind).toBe("usage");
        expect((e as SendError).message).toContain("Nothing was sent");
      }
    }
  });
});

describe("discoverApi", () => {
  it("reads the API from the site's deployment.json", async () => {
    let asked = "";
    const f = ((url: string) => {
      asked = url;
      return Promise.resolve(json(200, { api: "https://api.example.org/", network: "qorechain-diana" }));
    }) as unknown as typeof fetch;
    expect(await discoverApi("https://site.example/", f)).toBe("https://api.example.org");
    expect(asked).toBe("https://site.example/deployment.json");
  });
  it("defaults to the live site", async () => {
    let asked = "";
    const f = ((url: string) => {
      asked = url;
      return Promise.resolve(json(200, { api: "https://api.example.org" }));
    }) as unknown as typeof fetch;
    await discoverApi(undefined, f);
    expect(asked).toBe(`${DEFAULT_SITE}/deployment.json`);
  });
  it("says so when the site names no API, answers with an error, or cannot be reached", async () => {
    const none = (() => Promise.resolve(json(200, { api: null }))) as unknown as typeof fetch;
    await expect(discoverApi("https://site.example", none)).rejects.toThrow('has no "api"');
    const bad = (() => Promise.resolve(json(502, {}))) as unknown as typeof fetch;
    await expect(discoverApi("https://site.example", bad)).rejects.toThrow("answered 502");
    const down = (() => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
    await expect(discoverApi("https://site.example", down)).rejects.toThrow("could not be reached");
  });
  it("refuses an API address that is not https", async () => {
    const f = (() => Promise.resolve(json(200, { api: "http://evil.example" }))) as unknown as typeof fetch;
    await expect(discoverApi("https://site.example", f)).rejects.toThrow("https://");
  });
});

describe("httpApi", () => {
  it("sends JSON and bytes with the right content types, and reads JSON back", async () => {
    const seen: { url: string; method: string; type: string | null; body: unknown }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const body = init.body instanceof Blob ? new Uint8Array(await init.body.arrayBuffer()) : init.body;
      seen.push({ url, method: init.method ?? "", type: new Headers(init.headers).get("content-type"), body });
      return json(200, { ok: true });
    }) as unknown as typeof fetch;
    const api = httpApi("https://api.example.org/", { fetch: f });
    await api.get("/drop/config");
    await api.post("/drop/qor1x", { a: 1 });
    await api.put("/blobs", new Uint8Array([1, 2, 3]));
    expect(seen.map((s) => [s.method, s.url, s.type])).toEqual([
      ["GET", "https://api.example.org/drop/config", null],
      ["POST", "https://api.example.org/drop/qor1x", "application/json"],
      ["PUT", "https://api.example.org/blobs", "application/octet-stream"],
    ]);
    expect(seen[1]?.body).toBe('{"a":1}');
    expect(seen[2]?.body).toEqual(new Uint8Array([1, 2, 3]));
  });
  it("turns the API's error into an ApiError with its words, code and data state", async () => {
    const f = (() =>
      Promise.resolve(
        json(429, {
          error: { code: "POW", message: "Try sending again. Nothing was stored.", dataState: "nothing-stored" },
        }),
      )) as unknown as typeof fetch;
    const api = httpApi("https://api.example.org", { fetch: f });
    await expect(api.post("/drop/x", {})).rejects.toMatchObject({
      status: 429,
      code: "POW",
      message: "Try sending again. Nothing was stored.",
      dataState: "nothing-stored",
    });
  });
  it("gives an answer without our error body a plain message, and a dead network status 0", async () => {
    const html = (() =>
      Promise.resolve(new Response("<html>bad gateway</html>", { status: 502 }))) as unknown as typeof fetch;
    await expect(httpApi("https://a.example", { fetch: html }).get("/x")).rejects.toMatchObject({
      status: 502,
      code: "HTTP_502",
    });
    const down = (() => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
    const e = await httpApi("https://a.example", { fetch: down })
      .get("/x")
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 0, code: "OFFLINE" });
  });
  it("lets a cancel through as a cancel, not as the network being down", async () => {
    const ctl = new AbortController();
    const f = ((_u: string, init: RequestInit) =>
      new Promise((_r, rej) => {
        init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const p = httpApi("https://a.example", { fetch: f }).get("/x", { signal: ctl.signal });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});
