import { useQuery } from '@tanstack/react-query';
import { api } from './api';

/** A funding client's own terms (GET /factoring/terms). */
export interface ClientTerms {
  advance_rate_pct: number;
  recourse_days: number;
  tier_mode: 'step' | 'cumulative' | string;
  credit_limit: number | null;
  tiers: { from_day: number; to_day: number | null; fee_pct: number }[];
  approval_to_paid: { overall: number | null; by_agency: Record<string, number> };
}

export function useClientTerms(enabled = true) {
  return useQuery<ClientTerms | null>({
    queryKey: ['client-terms'],
    queryFn: () => api.get('/factoring/terms').then((r) => r.data.data),
    enabled,
    staleTime: 5 * 60_000,
  });
}

/** The fee, as a % of the invoice, if the agency pays `days` after funding — as the database works it out. */
export function feePctAt(t: Pick<ClientTerms, 'tier_mode' | 'tiers'>, days: number): number {
  const d = Math.max(0, Math.round(days));
  if (t.tier_mode === 'cumulative') return t.tiers.filter((x) => d >= x.from_day).reduce((s, x) => s + x.fee_pct, 0);
  const tier = [...t.tiers].sort((a, b) => b.from_day - a.from_day).find((x) => d >= x.from_day && (x.to_day === null || d <= x.to_day));
  return tier?.fee_pct ?? 0;
}

/**
 * The fee table people actually need: what it costs if the agency pays
 * within 10, 20, 30… days, up to the recourse date. Each row is the most
 * it can be for that window.
 */
export function feeRows(t: ClientTerms): { within: number; pct: number }[] {
  const upto = Math.max(30, Math.min(t.recourse_days, 120));
  const rows: { within: number; pct: number }[] = [];
  for (let d = 10; d <= upto; d += 10) rows.push({ within: d, pct: feePctAt(t, d) });
  return rows;
}

export const pctText = (n: number) => `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
