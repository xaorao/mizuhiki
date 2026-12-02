import { describe, expect, it } from "vitest";
import { deadlineDay, deadlineText, zonePlace } from "../../src/requests/model";

const r = { deadline: "2026-11-20T08:00:00.000Z", timeZone: "Asia/Tokyo" };

describe("file request deadlines", () => {
  it("says the owner's time first and adds the viewer's when it differs", () => {
    expect(deadlineText(r, "Asia/Tokyo")).toBe("Due 20 November 2026 at 17:00 Japan\u00a0time");
    expect(deadlineText(r, "America/Los_Angeles")).toBe(
      "Due 20 November 2026 at 17:00 Japan\u00a0time (00:00 your time)",
    );
    // Another day for the viewer: the date is said too.
    expect(deadlineText(r, "Pacific/Honolulu")).toBe(
      "Due 20 November 2026 at 17:00 Japan\u00a0time (19 November 2026 at 22:00 your time)",
    );
    expect(deadlineText(r, "Europe/London")).toBe("Due 20 November 2026 at 17:00 Japan\u00a0time (08:00 your time)");
    expect(deadlineText({ ...r, timeZone: "UTC" }, "UTC")).toBe("Due 20 November 2026 at 08:00 UTC");
  });
  it("names the zone in words, never by a retired IANA city", () => {
    const at = new Date(r.deadline);
    // Asia/Calcutta is the retired name of Asia/Kolkata; neither city should be shown.
    expect(deadlineText({ ...r, timeZone: "Asia/Calcutta" }, "Asia/Calcutta")).toBe(
      "Due 20 November 2026 at 13:30 India\u00a0time",
    );
    expect(zonePlace("Asia/Kolkata", at)).toBe("India time");
    expect(zonePlace("America/Los_Angeles", at)).toBe("Los Angeles time");
    // Only an abbreviation in the short form: the long words are used instead.
    expect(zonePlace("Europe/Berlin", at)).toBe("Central European time");
    expect(zonePlace("UTC", at)).toBe("UTC");
  });
  it("no deadline, a broken date or an unknown zone never throws", () => {
    expect(deadlineText({ deadline: null, timeZone: "UTC" })).toBeNull();
    expect(deadlineText({ deadline: "soon", timeZone: "UTC" })).toBeNull();
    expect(deadlineText({ ...r, timeZone: "Mars/Olympus" }, "UTC")).toBe("Due 20 November 2026 at 08:00 UTC");
    expect(deadlineDay({ ...r, timeZone: "Mars/Olympus" })).toBe("20 Nov 2026");
    expect(deadlineDay(r)).toBe("20 Nov 2026");
  });
});
