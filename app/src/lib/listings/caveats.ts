const WORD_RE = /[\p{L}\p{N}]+/gu;
const TRAILING_PUNCT_RE = /[.!?]$/;
const SENTENCE_SPLIT_RE = /[.!?](?:\s|$)/;

/**
 * True when a short unpunctuated badge ("Taxes and fees not included") is already
 * restated in most of the same words by the opening sentence of `next`.
 */
export function isRedundantCaveatBadge(badge: string, next: string): boolean {
  if (TRAILING_PUNCT_RE.test(badge)) return false;
  const own = badge.toLocaleLowerCase("vi").match(WORD_RE);
  if (!own?.length) return false;
  const firstSentence = next.split(SENTENCE_SPLIT_RE)[0] ?? "";
  const said = new Set(firstSentence.toLocaleLowerCase("vi").match(WORD_RE) ?? []);
  let hits = 0;
  for (const w of own) {
    if (said.has(w)) hits += 1;
  }
  return hits / own.length >= 0.6;
}

/**
 * Join caveats as sentences. A short badge ("Taxes and fees not included") is omitted
 * only when the sentence after it says the same in most of the same words; otherwise it stays.
 */
export function joinCaveats(caveats: readonly string[]): string {
  const kept = caveats.filter((caveat, i) => {
    const next = caveats[i + 1];
    return !next || !isRedundantCaveatBadge(caveat, next);
  });
  return kept
    .map((caveat, i) =>
      i < kept.length - 1 && !TRAILING_PUNCT_RE.test(caveat) ? `${caveat}.` : caveat,
    )
    .join(" ");
}
