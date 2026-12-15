const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/;

/**
 * Parses a duration string like "500ms", "30s", "5m" or "1h" into milliseconds.
 * Returns null for anything else so the config loader can report a precise error
 * instead of silently guessing a unit for bare numbers.
 */
export function parseDuration(value: string): number | null {
  const match = DURATION_PATTERN.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = UNIT_MS[match[2] ?? ""];
  if (unit === undefined || !Number.isFinite(amount)) return null;
  return Math.round(amount * unit);
}
