import { useQuery } from '@tanstack/react-query';
import type { AxiosInstance } from 'axios';
import { ADVANCE_TYPICAL, ADVANCE_MAX } from './funding';

/**
 * The quick estimate: three answers (what they bill a month, who they bill,
 * how long it takes to get paid) turned into what funding would mean for
 * them. Deliberately simple arithmetic on their own numbers — the point is
 * that it's theirs, not that it's precise; their actual terms come with
 * approval.
 */
export interface EstimateAnswers { monthly_volume: number | null; agencies: string; days_to_pay: number | null }

export const DAY_OPTIONS = [
  { value: 25, label: 'Under 30 days' },
  { value: 38, label: '30–45 days' },
  { value: 53, label: '45–60 days' },
  { value: 75, label: '60–90 days' },
  { value: 100, label: 'Over 90 days' },
] as const;

/** The option closest to an average worked out from their invoices. */
export const nearestDays = (days: number) =>
  DAY_OPTIONS.reduce((best, o) => (Math.abs(o.value - days) < Math.abs(best.value - days) ? o : best)).value;

export const dayLabel = (v: number | null) => DAY_OPTIONS.find((o) => o.value === v)?.label.toLowerCase() ?? '';

export function estimate(a: EstimateAnswers) {
  const v = a.monthly_volume ?? 0;
  const d = a.days_to_pay ?? 45;
  return {
    /** Of each month's billing, once approved: typically 80%, up to 90%. */
    perMonthLow: v * ADVANCE_TYPICAL,
    perMonthHigh: v * ADVANCE_MAX,
    /** Unpaid at any one time, at their billing and pace: billing × days ÷ 30. */
    tiedUp: (v * d) / 30,
  };
}

/** "Philadelphia Housing Authority and 2 others" */
export function agencyPhrase(agencies: string): string | null {
  const list = agencies.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  if (!list.length) return null;
  if (list.length === 1) return list[0]!;
  return `${list[0]} and ${list.length - 1} other${list.length === 2 ? '' : 's'}`;
}

export interface FundingTerms {
  contact: { name: string; title: string | null; phone: string | null; email: string | null; booking_url: string | null } | null;
  fee_from_pct: number | null;
}

/** One Source's contact card and "fees from" (public; set in the console). */
export function useFundingTerms(client: AxiosInstance, path: string) {
  return useQuery<FundingTerms>({
    queryKey: ['funding-terms'],
    queryFn: () => client.get(path).then((r) => r.data.data),
    staleTime: 10 * 60_000,
  });
}

export const feeFromText = (pct: number | null | undefined) =>
  pct ? `Fees from ${Number(pct).toLocaleString('en-US', { maximumFractionDigits: 2 })}%` : 'Fees';

// ─── The public site's anonymous funnel ────────────────────────────────────
const VISITOR_KEY = 'os-visitor';
function visitorId(): string {
  try {
    let v = window.localStorage.getItem(VISITOR_KEY);
    if (!v) {
      v = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
      window.localStorage.setItem(VISITOR_KEY, v);
    }
    return v;
  } catch {
    return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  }
}

/** Once a day per browser for "viewed"; every time for the rest. Never throws. */
export function onceToday(key: string): boolean {
  try {
    const today = new Date().toISOString().slice(0, 10);
    if (window.localStorage.getItem(`funnel:${key}`) === today) return false;
    window.localStorage.setItem(`funnel:${key}`, today);
  } catch { /* fine */ }
  return true;
}

export type FunnelStage = 'viewed' | 'estimated' | 'booked_call';
export function trackWebFunnel(stage: FunnelStage, a?: EstimateAnswers) {
  if (stage === 'viewed' && !onceToday('web-viewed')) return;
  const body = { stage, visitor: visitorId(), ...(a ? { monthly_volume: a.monthly_volume, agencies: a.agencies || null, days_to_pay: a.days_to_pay } : {}) };
  void fetch(`${import.meta.env.VITE_API_URL || '/api'}/telemetry/funnel`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true,
  }).catch(() => {});
}
