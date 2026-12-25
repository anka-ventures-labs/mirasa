function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Checks whether a development/building label accidentally embeds the exact unit
 * identifier (which would leak into `pipeline/intake.py`'s `plan_query`, §5.5).
 * Dependency-free so client components can call it without pulling Zod or field seeds.
 */
export function containsExactUnitToken(
  label: string | null | undefined,
  unit: string | null | undefined,
): boolean {
  if (!label || !unit) return false;
  const trimmedUnit = unit.trim();
  if (trimmedUnit.length < 2) return false;
  const re = new RegExp(
    `(?<![A-Za-z0-9])${escapeRegExp(trimmedUnit)}(?![A-Za-z0-9])`,
    "i",
  );
  return re.test(label);
}
