import { useState } from 'react';
import type { EstimateAnswers } from '../lib/estimate';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ArrowRight, CheckCircle2, ClipboardList, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, apiError, formatDate } from '../lib/api';
import type { Requirement } from '../lib/apply-api';
import { FUNDING_TERMS } from '../lib/funding';
import { OS_PHONE, OS_PHONE_TEL } from '../pages/apply/shared';

/** This company's latest funding application (V024), as GET /factoring/application returns it. */
export interface LedgerApplication {
  id: string;
  status: 'draft' | 'submitted' | 'in_review' | 'docs_requested' | 'approved' | 'declined' | 'withdrawn';
  created_at: string; submitted_at: string | null; reviewed_at: string | null; request_message: string | null;
}

export const fundingApplicationKey = ['funding-application'] as const;

/**
 * Setting up funding from inside the app: the same application as
 * apply.os-funding.com, started here, prefilled from the account, and saved as
 * they go. ("Set up funding", not "apply": it's a one-time setup, not a loan.) Shows where it stands — not started, started, sent back for more,
 * or with One Source — with the one thing to do next.
 */
export function FundingApplicationCard({ onNavigate, estimate }: {
  onNavigate?: () => void;
  /** The quick estimate's answers, carried into the application when it's started. */
  estimate?: EstimateAnswers | null;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [starting, setStarting] = useState(false);
  const { data: app, isLoading } = useQuery<LedgerApplication | null>({
    queryKey: fundingApplicationKey,
    queryFn: () => api.get('/factoring/application').then((r) => r.data.data),
  });
  // What they'll be asked for, so nothing on the list is a surprise.
  const { data: reqs } = useQuery<Requirement[]>({
    queryKey: ['apply-requirements'],
    queryFn: () => api.get('/apply/requirements').then((r) => r.data.data),
    staleTime: 10 * 60_000,
    enabled: !app || !['submitted', 'in_review'].includes(app.status),
  });

  const open = () => { onNavigate?.(); navigate('/funding/apply'); };
  const start = async () => {
    setStarting(true);
    try {
      await api.post('/factoring/application', estimate ? {
        monthly_volume: estimate.monthly_volume, agencies: estimate.agencies || null, typical_days_to_pay: estimate.days_to_pay,
      } : {});
      await qc.invalidateQueries({ queryKey: fundingApplicationKey });
      open();
    } catch (e) {
      toast.error(apiError(e, 'Couldn’t start your application'));
    } finally {
      setStarting(false);
    }
  };

  if (isLoading) return <div className="py-6 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>;

  const phone = <a className="font-medium text-link hover:underline" href={`tel:${OS_PHONE_TEL}`}>{OS_PHONE}</a>;

  if (app && (app.status === 'submitted' || app.status === 'in_review')) {
    return (
      <div className="flex gap-3" role="status">
        <CheckCircle2 className="w-6 h-6 text-emerald-600 flex-shrink-0" aria-hidden />
        <div>
          <p className="font-semibold text-slate-900">Your application is with One Source</p>
          <p className="text-sm text-slate-600 mt-0.5">
            Sent {app.submitted_at ? formatDate(app.submitted_at) : ''}. We’re reviewing it and will be in touch within
            one business day — usually sooner. Questions? Call {phone}.
          </p>
        </div>
      </div>
    );
  }

  if (app?.status === 'docs_requested') {
    return (
      <div className="space-y-3">
        <div className="flex gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4" role="status">
          <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" aria-hidden />
          <div className="text-sm text-amber-900">
            <p className="font-semibold">One Source needs a little more for your application</p>
            {app.request_message && <p className="mt-1 whitespace-pre-line">{app.request_message}</p>}
          </div>
        </div>
        <button className="btn-primary" onClick={open}>Add it to your application <ArrowRight className="w-4 h-4" /></button>
      </div>
    );
  }

  if (app?.status === 'draft') {
    return (
      <div className="space-y-3">
        <div className="flex gap-3">
          <ClipboardList className="w-6 h-6 text-brand-600 flex-shrink-0" aria-hidden />
          <div>
            <p className="font-semibold text-slate-900">Your application is started</p>
            <p className="text-sm text-slate-600 mt-0.5">
              Started {formatDate(app.created_at)}. Everything you’ve entered is saved — pick up where you left off.
            </p>
          </div>
        </div>
        <button className="btn-primary" onClick={open}>Continue your application <ArrowRight className="w-4 h-4" /></button>
      </div>
    );
  }

  // Not started (or a past one was closed): set up.
  const needed = (reqs ?? []).filter((r) => r.required).map((r) => r.label);
  return (
    <div className="space-y-3">
      <div>
        <p className="font-semibold text-slate-900">Set up once, then get paid early on any approved invoice</p>
        <p className="text-sm text-slate-600 mt-0.5">
          One application, filled in here and saved as you go: your business, the agencies you bill
          {needed.length ? ', and a few documents' : ''}. We’ve filled in what we already know from your account.
        </p>
        {needed.length > 0 && (
          <p className="text-sm text-slate-500 mt-2">You’ll need: {needed.join(', ')}.</p>
        )}
        {app?.status === 'declined' && (
          <p className="text-sm text-slate-600 mt-2">
            Your last application wasn’t approved. You’re welcome to apply again, or call {phone} to talk it through.
          </p>
        )}
      </div>
      <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4">
        <button className="btn-primary self-start" onClick={() => void start()} disabled={starting}>
          {starting && <Loader2 className="w-4 h-4 animate-spin" />} Set up funding <ArrowRight className="w-4 h-4" />
        </button>
        <p className="text-xs text-slate-500">{FUNDING_TERMS}</p>
      </div>
    </div>
  );
}
