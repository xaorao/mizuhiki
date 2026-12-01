import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex, utf8 } from "@mizuhiki/core";
import { api } from "../../src/lib/api";

// Every sealed blob is fetched by its content address (lib/api.ts, api.blob): a server that answers with other bytes
// under a hash is refused before anything is opened or a knot is drawn from that hash.
const served = (bytes: Uint8Array) =>
  vi.fn(() =>
    Promise.resolve(
      new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": "application/octet-stream" } }),
    ),
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api.blob: a sealed blob must be the bytes its hash names", () => {
  it("returns the bytes when their SHA-256 is the hash asked for", async () => {
    const bytes = utf8("sealed bytes");
    vi.stubGlobal("fetch", served(bytes));
    expect(await api.blob(sha256Hex(bytes))).toEqual(bytes);
  });

  it("refuses other bytes served under that hash", async () => {
    vi.stubGlobal("fetch", served(utf8("a different envelope")));
    await expect(api.blob(sha256Hex(utf8("sealed bytes")))).rejects.toThrow(/other than the sealed item/);
  });
});
