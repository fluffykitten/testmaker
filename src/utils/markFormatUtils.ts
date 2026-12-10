/**
 * Rounds numeric mark/score values cleanly to at most `maxDecimals` decimal places
 * (default: 2), eliminating IEEE 754 binary floating-point artifacts such as
 * `55.68000000000001`.
 */
export function roundMark(
  value: number | string | null | undefined,
  maxDecimals = 2
): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** Math.max(0, Math.min(6, Math.trunc(maxDecimals)));
  const rounded = Math.round((num + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Formats a mark or score for display, stripping trailing zeros
 * (e.g. `55.68000000000001` -> `"55.68"`, `20.50` -> `"20.5"`, `56.00` -> `"56"`).
 */
export function formatMark(
  value: number | string | null | undefined,
  maxDecimals = 2
): string {
  return String(roundMark(value, maxDecimals));
}
