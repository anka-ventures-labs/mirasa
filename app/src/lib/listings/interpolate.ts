/**
 * `{placeholder}` interpolation for locked copy. Dependency-free so client components
 * can use it without pulling the copy table into the browser bundle.
 */
export type InterpolationValues = Record<string, string | number | null | undefined>;

/**
 * Replace `{placeholder}` tokens with values. Single pass: substituted values are
 * never re-scanned, so owner-provided text containing `{x}` cannot expand recursively.
 * Unknown placeholders are left intact so missing data is visible in review.
 */
export function interpolate(template: string, values: InterpolationValues = {}): string {
  return template.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return match;
    const value = values[key];
    return value === null || value === undefined ? "" : String(value);
  });
}
