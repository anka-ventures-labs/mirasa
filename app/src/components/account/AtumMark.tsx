"use client";

/** Atum's squircle mark, inverted for light vs dark buttons. Decorative: a label is always beside it. */
export function AtumMark({ size = 20, tone = "dark" }: { size?: number; tone?: "dark" | "light" }) {
  const bg = tone === "light" ? "#FFFFFF" : "#141311";
  const fg = tone === "light" ? "#141311" : "#EFEEEA";
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false" className="shrink-0">
      <rect width="64" height="64" rx="15" fill={bg} />
      <g transform="translate(8,8) scale(0.75)">
        <circle cx="32" cy="32" r="27" fill={fg} />
        <circle cx="29" cy="35" r="22.8" fill={bg} />
        <circle cx="50.5" cy="13.5" r="6.8" fill={fg} />
      </g>
    </svg>
  );
}
