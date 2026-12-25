const TRAILING_PUNCT_RE = /[.!?]$/;

// Only suppress a known exclusion when the note actually states that exclusion.
// Word overlap alone can erase a price or a warning such as "Taxes and fees not included".
export function isRedundantCaveatBadge(badge: string, next: string): boolean {
  const opening = next.split(/[.!?;](?:\s|$)/, 1)[0]!.trim().toLowerCase().replace(/\s+/g, " ");
  const label = badge.toLowerCase();
  if (label === "taxes and fees not included" || label === "taxes and management fees not included") {
    const subject = opening
      .replace(/^(?:(?:the )?(?:rent|price) (?:excludes|does not include)|not inclusive of) (?:any )?/, "")
      .replace(/ (?:are )?not included(?: in (?:the )?(?:rent|price))?$/, "");
    if (subject === opening) return false;
    return label.includes("management")
      ? /^(?:taxes and management fees?|management fees?, (?:utilities, )?and taxes)$/.test(subject)
      : /^taxes (?:and|or) fees$/.test(subject);
  }
  if (label === "chưa bao gồm thuế và phí" || label === "chưa bao gồm thuế và phí quản lý") {
    const subject = opening.replace(/^(?:giá (?:thuê|bán) )?(?:chưa|không) bao gồm /, "");
    if (subject === opening) return false;
    return label.endsWith("quản lý")
      ? /^(?:thuế và phí quản lý|phí quản lý, điện nước và thuế phát sinh)$/.test(subject)
      : /^thuế (?:và phí|hay bất kỳ loại phí nào)$/.test(subject);
  }
  return false;
}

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
