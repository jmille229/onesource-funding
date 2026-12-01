import { useCallback, useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, Loader2, RotateCcw } from 'lucide-react';
import { applyApi, applyError, setLedgerSession, type ApplicationState } from '../../lib/apply-api';
import { ApplicationWizard } from '../apply/ApplicationWizard';
import { SubmittedScreen } from '../apply/ApplyPage';
import { fundingApplicationKey } from '../../components/FundingApplicationCard';

/**
 * Funding → apply: the company's funding application, inside the app. The
 * same form as apply.os-funding.com; the signed-in session stands in for the
 * private link (V024). Started from the Funding page, which is where they come
 * back to it.
 */
type Phase =
  | { kind: 'loading' }
  | { kind: 'none' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; state: ApplicationState };

export function FundingApplicationPage() {
  const qc = useQueryClient();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });

  const load = useCallback(async () => {
    setPhase({ kind: 'loading' });
    try {
      const r = await applyApi.get('/me');
      setPhase({ kind: 'ready', state: r.data.data });
    } catch (e) {
      const status = (e as { response?: { status?: number } }).response?.status;
      if (status === 404) setPhase({ kind: 'none' });
      else setPhase({ kind: 'error', message: applyError(e, 'We couldn’t load your application.') });
    }
  }, []);

  useEffect(() => {
    setLedgerSession(true);
    void load();
    return () => setLedgerSession(false);
  }, [load]);

  if (phase.kind === 'none') return <Navigate to="/funding" replace />;

  return (
    <div className="os-brand page">
      <Link to="/funding" className="inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800 mb-4">
        <ArrowLeft className="w-4 h-4" /> Funding
      </Link>
      {phase.kind === 'loading' && (
        <div className="py-24 flex justify-center"><Loader2 className="w-7 h-7 animate-spin text-os-navy" /></div>
      )}
      {phase.kind === 'error' && (
        <div className="max-w-xl mx-auto card p-6 sm:p-8">
          <AlertTriangle className="w-6 h-6 text-orange-500 mb-3" />
          <p className="font-semibold text-slate-900">{phase.message}</p>
          <p className="text-sm text-slate-600 mt-1">Nothing you saved has been lost.</p>
          <button className="btn-os mt-4" onClick={() => void load()}><RotateCcw className="w-4 h-4" /> Try again</button>
        </div>
      )}
      {phase.kind === 'ready' && (phase.state.editable
        ? <ApplicationWizard
            inApp
            state={phase.state}
            justStarted={false}
            onChange={(state) => {
              setPhase({ kind: 'ready', state });
              // Submitted: the Funding page now shows it's with One Source.
              if (!state.editable) void qc.invalidateQueries({ queryKey: fundingApplicationKey });
            }}
          />
        : <SubmittedScreen state={phase.state} inApp />)}
    </div>
  );
}
