/**
 * Is a name free? Answered in the browser, from MizuhikiRegistry on both QoreChain nodes, never by asking Mizuhiki's
 * server: a server that saw the names people are about to claim could reserve them first (security review,
 * 2026-11-30). The rules and suggestions are the same ones the server used (@mizuhiki/core).
 */
import { nameProblem, nameSuggestions, normalizeNameInput } from "@mizuhiki/core";
import { resolveOnChain } from "@mizuhiki/chain";
import { parseAddress } from "@qorechain/qoresign";

export interface Availability {
  name: string;
  available: boolean;
  message: string;
  suggestions?: string[];
  /** Who holds it, when someone does (bech32). */
  owner?: string;
}

/**
 * With `onSuggestions`, a taken name is answered as soon as QoreChain says so, and the free suggestions (which take a
 * few more reads) arrive through the callback; without it, they come with the answer.
 */
export async function nameAvailability(
  raw: string,
  onSuggestions?: (suggestions: string[]) => void,
): Promise<Availability> {
  const name = normalizeNameInput(raw);
  const problem = nameProblem(name);
  if (problem)
    return {
      name,
      available: false,
      message: problem.message,
      suggestions: problem.problem === "reserved" ? await freeSuggestions(name) : [],
    };
  const { owner } = await resolveOnChain(name);
  if (!owner) return { name, available: true, message: "It's available" };
  const taken = { name, available: false, message: "That's taken.", owner: parseAddress(owner).bech32 };
  if (onSuggestions) {
    void freeSuggestions(name)
      .then(onSuggestions)
      .catch(() => undefined);
    return taken;
  }
  return { ...taken, suggestions: await freeSuggestions(name) };
}

/** Up to three suggestions that QoreChain shows nobody holds: taken ones are skipped for the next in line. */
async function freeSuggestions(name: string): Promise<string[]> {
  const taken = new Set<string>();
  for (let round = 0; round < 3; round++) {
    const candidates = nameSuggestions(name, (n) => taken.has(n));
    const held = await Promise.all(candidates.map(async (n) => Boolean((await resolveOnChain(n)).owner)));
    if (!held.some(Boolean)) return candidates;
    candidates.forEach((n, i) => {
      if (held[i]) taken.add(n);
    });
  }
  return [];
}

/** "1:45" for a countdown in seconds. */
export const timeLeft = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(Math.max(0, Math.round(seconds % 60))).padStart(2, "0")}`;

/**
 * What a typed name becomes: the exact name that would be claimed, and whether that differs from what was typed
 * (beyond a leading "@"), so the person is told rather than finding out after two transactions.
 */
export function typedName(raw: string): { name: string; changed: boolean } {
  const name = normalizeNameInput(raw);
  return { name, changed: raw.replace(/^@+/, "") !== name };
}

export type ClaimStage = "check" | "commit" | "wait" | "claim" | "confirm";

/**
 * The words for each step of claiming a name: a short button label that fits any dialog, and a status line that
 * names the exact name and the step it is on.
 */
export function claimStageText(
  stage: ClaimStage,
  name: string,
  secondsLeft?: number,
): { button: string; status: string } {
  switch (stage) {
    case "check":
      return { button: "Checking", status: `Checking @${name} on QoreChain…` };
    case "commit":
      return { button: "Reserving", status: `Reserving @${name} on QoreChain (step 1 of 2)…` };
    case "wait":
      return {
        button: secondsLeft ? `Holding · ${timeLeft(secondsLeft)}` : "Holding",
        status: `Holding @${name} for you, so nobody can take it first${secondsLeft ? ` (${timeLeft(secondsLeft)} left)` : ""}.`,
      };
    case "claim":
      return { button: "Claiming", status: `Claiming @${name} on QoreChain (step 2 of 2)…` };
    case "confirm":
      return { button: "Confirming", status: `@${name} is claimed. Waiting for this page to show it…` };
  }
}
