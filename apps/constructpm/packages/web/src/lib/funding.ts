import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { useAuthStore } from '../stores/auth.store';
import { canSeeFunding } from './invoices';

/**
 * Where this company stands with One Source, for deciding what the app shows.
 *
 *   client  — has a factoring account (funded history, even if paused): the
 *             funding layer is part of their invoices — badges, filters, the
 *             Funding area.
 *   active  — can request funding right now.
 *   neither — invoice management only, plus the way in: "Get paid now".
 *
 * Funding is only ever shown to the finance roles (owner, admin, accountant);
 * the API enforces the same set.
 */
export interface FundingSummary {
  enabled: boolean;
  status?: string;
  funding_available?: number | null;
  [k: string]: unknown;
}

export function useFundingAccount() {
  const role = useAuthStore((s) => s.user?.role);
  const canSee = canSeeFunding(role);
  const { data, isLoading } = useQuery<FundingSummary | null>({
    queryKey: ['factoring-summary'],
    queryFn: () => api.get('/factoring/summary').then((r) => r.data.data).catch(() => null),
    enabled: canSee,
    staleTime: 60_000,
  });
  const isClient = canSee && data?.enabled === true;
  return {
    /** May see funding at all (role). */
    canSee,
    loading: canSee && isLoading,
    summary: data ?? null,
    isClient,
    isActive: isClient && data?.status === 'active',
    /** A finance user at a company that doesn't factor (yet): show the way in. */
    isProspect: canSee && !isLoading && data?.enabled !== true,
  };
}

/**
 * Typical and maximum advance, as One Source quotes them — and as
 * os-funding.com does: typically 80%, up to 90% in some cases. 90% isn't
 * common, so a specific amount is always shown as the range, never "up to"
 * the maximum alone.
 */
export const ADVANCE_TYPICAL = 0.8;
export const ADVANCE_MAX = 0.9;
export const ADVANCE_RATE_TEXT = 'typically 80%, up to 90%';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

/** What One Source would advance on an amount: "$16,000–$18,000". */
export function advanceRange(amount: number): string {
  return `${dollars.format(amount * ADVANCE_TYPICAL)}–${dollars.format(amount * ADVANCE_MAX)}`;
}

/** The plain terms, wherever someone is deciding whether to set up funding. */
export const FUNDING_TERMS = 'No cost to apply · no minimum volume · fund only the invoices you choose';

/** Full recourse, said plainly before anyone applies. */
export const RECOURSE_NOTE =
  'If an agency never pays, you repay the advance — that’s why One Source only funds invoices the agency has approved.';

/** Their own agencies' average days to pay, once there are enough paid invoices to say it. */
export const MIN_PAID_FOR_AVERAGE = 3;

/** Remember a dismissed prompt for a while, per browser. Never required to work. */
export function dismissedRecently(key: string, days: number): boolean {
  try {
    const at = Number(window.localStorage.getItem(`dismissed:${key}`) ?? 0);
    return at > 0 && Date.now() - at < days * 86400_000;
  } catch {
    return false;
  }
}
export function dismiss(key: string) {
  try { window.localStorage.setItem(`dismissed:${key}`, String(Date.now())); } catch { /* fine */ }
}
