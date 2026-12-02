/**
 * Which safety words the "Check it is really @guardian" sheet may show.
 *
 * One sheet serves every guardian of a capsule, and working a guardian's six words out takes a moment (it reads their
 * key and card from QoreChain). The words are therefore kept together with the guardian they belong to, and a guardian
 * is only ever shown their own: null while theirs are being worked out, "" when they could not be.
 */
export interface FoundWords {
  guardian: string;
  words: string;
}

export function wordsFor(found: FoundWords | null, checking: string | null): string | null {
  return checking !== null && found !== null && found.guardian === checking ? found.words : null;
}
