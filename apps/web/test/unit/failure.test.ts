import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseError, HttpRequestError, TimeoutError } from "viem";
import { ChainError, READ_TIMEOUT_MS, isUnreachable, timedFetch } from "@mizuhiki/chain";
import { MizuhikiError } from "@mizuhiki/core";
import { ApiFailure, api } from "../../src/lib/api";
import { OFFLINE_TEXT, UNREACHABLE_TEXT, failureText } from "../../src/lib/failure";
import { SERVER_UNREACHABLE_TEXT } from "../../src/lib/networkWords";

describe("isUnreachable: network trouble, not a wrong answer", () => {
  it("names connection failures from every browser and from viem", () => {
    expect(isUnreachable(new TypeError("Failed to fetch"))).toBe(true);
    expect(isUnreachable(new TypeError("NetworkError when attempting to fetch resource."))).toBe(true);
    expect(isUnreachable(new TypeError("Load failed"))).toBe(true);
    expect(isUnreachable(new HttpRequestError({ url: "https://evm-testnet.qore.host" }))).toBe(true);
    expect(isUnreachable(new TimeoutError({ body: {}, url: "https://evm-testnet.qore.host" }))).toBe(true);
    // Wrapped, as viem does inside a contract call.
    expect(isUnreachable(new BaseError("call failed", { cause: new HttpRequestError({ url: "x" }) }))).toBe(true);
    expect(isUnreachable(new ChainError("NETWORK", "QoreChain did not answer."))).toBe(true);
  });
  it("leaves real refusals and mismatches alone", () => {
    expect(isUnreachable(new ChainError("REFUSED", "QoreChain says @a belongs to a different account."))).toBe(false);
    expect(isUnreachable(new Error("This page is not signed by the account that owns the name."))).toBe(false);
    expect(isUnreachable(new TypeError("Cannot read properties of undefined"))).toBe(false);
  });
});

describe("failureText: words a person can act on", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("passes our own messages through", () => {
    expect(failureText(new ApiFailure(409, "TAKEN", "That name is taken.", "no"), "x")).toBe("That name is taken.");
    expect(failureText(new ChainError("REFUSED", "Nothing was sent."), "x")).toBe("Nothing was sent.");
    expect(failureText(new MizuhikiError("NOT_A_READER", "This item is not sealed to you."), "x")).toBe(
      "This item is not sealed to you.",
    );
    expect(failureText(new Error("Name the capsule first."), "x")).toBe("Name the capsule first.");
  });
  it("names the network instead of blaming sealing or the input", () => {
    // Online, yet nothing answered: said as theirs-or-ours, never as the person's connection.
    expect(failureText(new TypeError("Failed to fetch"), "Something went wrong while sealing it.")).toBe(
      UNREACHABLE_TEXT,
    );
    expect(UNREACHABLE_TEXT).not.toMatch(/check your connection/i);
    vi.stubGlobal("navigator", { onLine: false });
    expect(failureText(new Error("anything"), "fallback")).toBe(OFFLINE_TEXT);
    // Offline is the cause, even of an error that has its own words (both QoreChain nodes unreachable, say).
    const nodesDown = new ChainError("NETWORK", "Neither QoreChain node answered, so nothing was sealed.");
    expect(failureText(nodesDown, "fallback")).toBe(OFFLINE_TEXT);
    vi.stubGlobal("navigator", { onLine: true });
    expect(failureText(nodesDown, "fallback")).toBe("Neither QoreChain node answered, so nothing was sealed.");
  });
  it("passes a room's own refusal through, though its name ends in Error", async () => {
    const { RoomError } = await import("../../src/rooms/engine");
    expect(failureText(new RoomError("Only admins can change who is in the room."), "Try again.")).toBe(
      "Only admins can change who is in the room.",
    );
  });
  it("never shows a library's raw message", () => {
    expect(
      failureText(new TypeError("Cannot read properties of undefined (reading 'x')"), "The room was not made."),
    ).toBe("The room was not made.");
    expect(failureText(new RangeError("Invalid array length"), "Not saved.")).toBe("Not saved.");
    expect(failureText("a string", "Not saved.")).toBe("Not saved.");
  });
});

describe("Mizuhiki's server not answering", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("is said as the server's fault while the device is online, and as offline only when it is", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    vi.stubGlobal("navigator", { onLine: true });
    await expect(api.get("/owner/page")).rejects.toMatchObject({ code: "OFFLINE", message: SERVER_UNREACHABLE_TEXT });
    expect(SERVER_UNREACHABLE_TEXT).not.toMatch(/check your connection/i);
    vi.stubGlobal("navigator", { onLine: false });
    await expect(api.get("/owner/page")).rejects.toMatchObject({ code: "OFFLINE", message: OFFLINE_TEXT });
  });
});

describe("chain reads have a time limit", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("a read that runs out of time counts as unreachable, not as a wrong answer", () => {
    expect(isUnreachable(new DOMException("The operation timed out.", "TimeoutError"))).toBe(true);
    expect(failureText(new DOMException("The operation timed out.", "TimeoutError"), "x")).toBe(UNREACHABLE_TEXT);
  });
  it("timedFetch always sends a limit, and still honours the caller's own cancel", async () => {
    let seen: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_u: unknown, i?: RequestInit) => {
      seen = i?.signal ?? undefined;
      return Promise.resolve(new Response("{}"));
    });
    await timedFetch("https://example.invalid/");
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen?.aborted).toBe(false);
    const mine = new AbortController();
    await timedFetch("https://example.invalid/", { signal: mine.signal });
    mine.abort();
    expect(seen?.aborted).toBe(true);
    expect(READ_TIMEOUT_MS).toBeLessThanOrEqual(20_000);
  });
});
