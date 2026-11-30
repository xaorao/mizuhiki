import { beforeEach, describe, expect, it, vi } from "vitest";

// nameAvailability (lib/names.ts) against a registry stand-in: who holds which name, as both QoreChain nodes would
// answer. The rules and the suggestions are the real ones from @mizuhiki/core.
const held = vi.hoisted(() => new Map<string, string>());
const asked = vi.hoisted(() => [] as string[]);
vi.mock("@mizuhiki/chain", async (orig) => ({
  ...(await orig<typeof import("@mizuhiki/chain")>()),
  resolveOnChain: vi.fn((name: string) => {
    asked.push(name);
    const owner = held.get(name);
    return Promise.resolve({ owner, cardHash: "0x" });
  }),
}));
const { nameAvailability, timeLeft } = await import("../../src/lib/names");

const EVM = "0x80BF57CEAB23CE51A0AeC21EB40efBCE492c91D2";

beforeEach(() => {
  held.clear();
  asked.length = 0;
});

describe("nameAvailability: answered from QoreChain, never by our server", () => {
  it("a name nobody holds is available", async () => {
    expect(await nameAvailability("aria")).toEqual({ name: "aria", available: true, message: "It's available" });
    expect(asked).toEqual(["aria"]);
  });

  it("a held name is taken, with its holder and three free suggestions", async () => {
    held.set("aria", EVM);
    const r = await nameAvailability("aria");
    expect(r.available).toBe(false);
    expect(r.message).toBe("That's taken.");
    expect(r.owner).toMatch(/^qor1/);
    expect(r.suggestions).toHaveLength(3);
    for (const s of r.suggestions ?? []) expect(held.has(s)).toBe(false);
  });

  it("a suggestion someone holds is skipped for the next one in line", async () => {
    held.set("aria", EVM);
    held.set("aria.studio", EVM);
    const r = await nameAvailability("aria");
    expect(r.suggestions).not.toContain("aria.studio");
    expect(r.suggestions).toHaveLength(3);
  });

  it("names the rules refuse are answered here, without asking the chain", async () => {
    expect(await nameAvailability("ab")).toMatchObject({
      available: false,
      message: "Usernames must be 3 characters or longer",
      suggestions: [],
    });
    expect(asked).toEqual([]);
  });

  it("a reserved name is refused, with suggestions checked on chain", async () => {
    const r = await nameAvailability("settings");
    expect(r).toMatchObject({ available: false, message: "That name is reserved" });
    expect(r.suggestions?.length).toBeGreaterThan(0);
    expect(asked.length).toBeGreaterThan(0);
  });

  it("input is normalised the way sign-up shows it", async () => {
    expect((await nameAvailability("@Aria")).name).toBe("aria");
  });

  it("a countdown reads as minutes and seconds", () => {
    expect(timeLeft(105)).toBe("1:45");
    expect(timeLeft(9)).toBe("0:09");
    expect(timeLeft(120)).toBe("2:00");
  });
});
