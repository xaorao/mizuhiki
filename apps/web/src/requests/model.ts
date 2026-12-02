/**
 * File requests on this device (spec 5.7, ARCHITECTURE 8g): words for the
 * deadline in both time zones, and the owner's list row shape.
 */
import type { FileRequest, RequestState } from "@mizuhiki/core";

const cityOf = (tz: string): string => (tz.split("/").pop() ?? tz).replace(/_/g, " ");

/** The zone's own name in words, or null when this browser only has an abbreviation or an offset for it. */
function zoneWords(tz: string, style: "shortGeneric" | "longGeneric", at: Date): string | null {
  try {
    const name = new Intl.DateTimeFormat("en-GB", { timeZone: tz, timeZoneName: style })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    // "CET" or "GMT+5:30" are not words a reader knows a place by.
    if (!name || !/[a-z]/.test(name) || /^(GMT|UTC)/.test(name)) return null;
    return name.replace(/ Time$/, "");
  } catch {
    return null;
  }
}

/**
 * "India time", "Pacific time", "Central European time": the name Intl gives the
 * zone, never the IANA city, which can be a retired one ("Asia/Calcutta"). A zone
 * with no name in words falls back to its city.
 */
export function zonePlace(tz: string, at: Date = new Date()): string {
  if (tz === "UTC") return "UTC";
  const words = zoneWords(tz, "shortGeneric", at) ?? zoneWords(tz, "longGeneric", at) ?? cityOf(tz);
  return `${words} time`;
}

function fmt(d: Date, timeZone: string, withDate: boolean): string {
  return d.toLocaleString("en-GB", {
    timeZone,
    ...(withDate ? { day: "numeric", month: "long", year: "numeric" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * "Due 20 November 2026, 17:00 Japan time (09:00 your time)". Dropbox states the
 * deadline in the requester's time zone; the uploader's own time is added when it differs.
 */
/** A zone this browser knows, or UTC: the record's zone is the owner's word, so never trust it to be valid. */
function knownZone(tz: string | undefined): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

export function deadlineText(r: Pick<FileRequest, "deadline" | "timeZone">, viewerZone?: string): string | null {
  if (!r.deadline) return null;
  const d = new Date(r.deadline);
  if (Number.isNaN(d.getTime())) return null;
  const owner = knownZone(r.timeZone);
  const mine = knownZone(viewerZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  // The place stays on one line ("Los Angeles time", not "Los / Angeles time").
  const place = zonePlace(owner, d).replace(/ /g, "\u00a0");
  const main = `Due ${fmt(d, owner, true)} ${place}`;
  if (mine === owner) return main;
  const dayIn = (tz: string) =>
    d.toLocaleDateString("en-GB", { timeZone: tz, day: "numeric", month: "long", year: "numeric" });
  const sameDay = dayIn(owner) === dayIn(mine);
  return `${main} (${fmt(d, mine, !sameDay)} your time)`;
}

export const STATE_LABEL: Record<RequestState, string> = {
  open: "Open",
  late: "Taking late uploads",
  ended: "Deadline passed",
  closed: "Closed",
};

export interface RequestRow {
  record: { kind: "filerequest"; signer: string; body: FileRequest; signature: unknown };
  createdAt: string;
  uploads: number;
  bytes: number;
  late: number;
  unread: number;
  lastUploadAt: string | null;
}

export interface UploadRow {
  hash: string;
  at: string;
  size: number;
  late: boolean;
  read: boolean;
  expiresAt: string | null;
  senderSig: unknown;
}

/** "27 Nov 2026": the deadline's day in the owner's zone, for the list. */
export function deadlineDay(r: Pick<FileRequest, "deadline" | "timeZone">): string | null {
  if (!r.deadline) return null;
  const d = new Date(r.deadline);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-GB", {
    timeZone: knownZone(r.timeZone),
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}
