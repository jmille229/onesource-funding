/** Shared bits for the app's small hand-drawn charts (Funding insights, Reports). */

/** One Source navy for the series in focus, a light navy for the rest; green is money coming in. */
export const CHART = { navy: '#193557', navyDim: '#8eabcf', green: '#2d9f6a', greenDim: '#a7dcc2', grid: '#e2e8f0', axis: '#64748b' } as const;

/** "2026-11" → "Nov", or "November 2026" when long. */
export const monthLabel = (m: string, long = false) =>
  new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-US', { month: long ? 'long' : 'short', year: long ? 'numeric' : undefined, timeZone: 'UTC' });

/** A round axis top just above the largest value: 1, 2 or 5 × a power of ten. */
export function niceCeil(v: number): number {
  if (v <= 0) return 1000;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}
