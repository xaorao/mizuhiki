import { describe, expect, it } from "vitest";
import { releaseTimeProblem } from "../../src/capsules/engine";

const NOW = Date.parse("2026-12-02T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

describe("a capsule's opening time, as it is picked in the When step", () => {
  it("says a time in the past has passed", () => {
    expect(releaseTimeProblem("2020-01-01T09:00:00.000Z", NOW)).toBe(
      "That time has passed. Choose a time at least five minutes from now.",
    );
    expect(releaseTimeProblem(at(0), NOW)).toMatch(/^That time has passed/);
  });
  it("asks for at least five minutes ahead", () => {
    expect(releaseTimeProblem(at(4), NOW)).toBe("Choose a time at least five minutes from now.");
    expect(releaseTimeProblem(null, NOW)).toBe("Choose a time at least five minutes from now.");
  });
  it("takes a time five minutes or more ahead", () => {
    expect(releaseTimeProblem(at(5), NOW)).toBeNull();
    expect(releaseTimeProblem(at(60 * 24 * 365), NOW)).toBeNull();
  });
});
