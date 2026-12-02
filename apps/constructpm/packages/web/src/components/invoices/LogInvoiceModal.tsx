import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Plus, X, ChevronDown, ChevronRight, Banknote } from 'lucide-react';
import { toast } from 'sonner';
import { SUBMISSION_METHODS, SUBMISSION_METHOD_LABELS } from '@constructpm/shared';
import { ContactPicker } from '../ContactPicker';
import { api, apiError, formatCurrency, todayISO } from '../../lib/api';
import { uploadInvoiceDocument, canSeeFunding } from '../../lib/invoices';
import { useFundingAccount, advanceRange, ADVANCE_RATE_TEXT } from '../../lib/funding';
import { useAuthStore } from '../../stores/auth.store';
import { RequestFundingModal } from '../RequestFundingModal';
import { canCreateJobs } from '../../lib/jobs';

type Stage = 'draft' | 'sent' | 'approved';

interface JobOption { id: string; name: string; job_number: string; customer_id: string | null }

/**
 * Record an invoice the contractor has billed (or is about to bill) the agency.
 *
 * Not an invoice builder: the contractor's own invoice — made in their
 * accounting software, the agency's portal, wherever — is the real one. This
 * logs its number, amount and where it stands, so the app can track it to
 * payment. Line items are optional, for anyone who wants job costing.
 *
 * It is also the one way to fund an invoice: log it as approved by the agency
 * and tick "fund it", and the funding request opens straight after — the
 * same request as from any approved invoice. `fund` opens the form that way.
 */
export function LogInvoiceModal({ onClose, defaultJobId, fund = false }: {
  onClose: () => void; defaultJobId?: string; fund?: boolean;
}) {
  const qc = useQueryClient();
  const role = useAuthStore((s) => s.user?.role);
  const funding = useFundingAccount();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    job_id: defaultJobId ?? '', customer_id: '', contract_reference: '', invoice_number: '', amount: '',
    stage: (fund ? 'approved' : 'sent') as Stage,
    submitted_on: todayISO(), approved_on: todayISO(), submission_method: '', agency_reference: '',
    due_date: '', notes: '', fund_now: fund,
  });
  // The invoice just logged, when it goes straight on to funding.
  const [toFund, setToFund] = useState<{ id: string; invoice_number: string; total: string | number; customer_name?: string; customer_id?: string | null } | null>(null);
  const canFund = canSeeFunding(role) && (funding.isActive || funding.isProspect);
  const [itemize, setItemize] = useState(false);
  const [items, setItems] = useState([{ description: '', quantity: '1', unit_price: '' }]);
  const [file, setFile] = useState<File | null>(null);
  // "+ New job" from the job picker: a name (and, optionally, the contract value).
  const [newJob, setNewJob] = useState<{ name: string; contract: string } | null>(null);
  // "More details" starts closed; it opens by itself when something in it needs attention.
  const [more, setMore] = useState(false);
  const [creatingJob, setCreatingJob] = useState(false);

  const { data: jobs = [] } = useQuery<JobOption[]>({
    queryKey: ['jobs', 'for-invoice'],
    queryFn: () => api.get('/jobs?per_page=100').then((r) => r.data.data),
  });

  const set = (k: keyof typeof form, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }));

  // Opened from a job's page: bill the job's agency unless one's already chosen.
  useEffect(() => {
    if (!defaultJobId) return;
    const job = jobs.find((j) => j.id === defaultJobId);
    if (job?.customer_id) setForm((f) => (f.customer_id ? f : { ...f, customer_id: job.customer_id ?? '' }));
  }, [jobs, defaultJobId]);

  // Picking the job fills in its agency — the usual case — but never overwrites
  // an agency the user already chose.
  const pickJob = (jobId: string) => {
    if (jobId === '__new') { setNewJob({ name: '', contract: '' }); return; }
    setNewJob(null);
    const job = jobs.find((j) => j.id === jobId);
    setForm((f) => ({ ...f, job_id: jobId, customer_id: f.customer_id || job?.customer_id || '' }));
  };

  // Create the job without leaving the form, for the agency already chosen.
  const createJob = async () => {
    if (!newJob?.name.trim()) { toast.error('Give the job a name'); return; }
    setCreatingJob(true);
    try {
      const contract = parseFloat(newJob.contract);
      const r = await api.post('/jobs', {
        name: newJob.name.trim(), status: 'active', customer_id: form.customer_id || null,
        ...(contract > 0 ? { contract_amount: contract } : {}),
      });
      const job = r.data.data as JobOption;
      qc.setQueryData<JobOption[]>(['jobs', 'for-invoice'], (old) => [...(old ?? []), job]);
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      setForm((f) => ({ ...f, job_id: job.id }));
      setNewJob(null);
      toast.success(`Job ${job.job_number} created`);
    } catch (err) {
      toast.error(apiError(err, 'Could not create the job'));
    } finally {
      setCreatingJob(false);
    }
  };

  const itemsTotal = items.reduce((s, i) => s + (parseFloat(i.quantity) || 0) * (parseFloat(i.unit_price) || 0), 0);
  const updateItem = (i: number, k: string, v: string) =>
    setItems((list) => list.map((it, idx) => (idx === i ? { ...it, [k]: v } : it)));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.customer_id) { toast.error('Choose the agency you billed'); return; }
    if (newJob) { toast.error('Create the new job, or cancel it, first'); return; }
    const amount = parseFloat(form.amount);
    if (!itemize && !(amount > 0)) { toast.error('Enter the invoice amount'); return; }
    if (itemize && items.some((i) => !i.description.trim() || !i.unit_price)) {
      toast.error('Each line needs a description and a price'); return;
    }
    setBusy(true);
    try {
      const submitted = form.stage !== 'draft';
      const r = await api.post('/invoices', {
        job_id: form.job_id || null,
        contract_reference: form.contract_reference.trim() || null,
        customer_id: form.customer_id,
        invoice_number: form.invoice_number.trim() || null,
        status: form.stage,
        submitted_on: form.stage === 'sent' ? form.submitted_on : null,
        approved_on: form.stage === 'approved' ? form.approved_on : null,
        submission_method: submitted ? (form.submission_method || null) : null,
        agency_reference: form.agency_reference.trim() || null,
        due_date: form.due_date || null,
        notes: form.notes.trim() || null,
        ...(itemize
          ? { items: items.map((i) => ({
              description: i.description.trim(),
              quantity: parseFloat(i.quantity) || 1,
              unit_price: parseFloat(i.unit_price) || 0,
            })) }
          : { amount }),
      });
      const created = r.data.data as { id: string; invoice_number: string; total: string; customer_id?: string | null };
      if (file) {
        try {
          await uploadInvoiceDocument(created.id, 'invoice_as_submitted', file);
        } catch (err) {
          toast.error(apiError(err, 'Invoice saved, but the copy did not upload — attach it from the invoice'));
        }
      }
      qc.invalidateQueries({ queryKey: ['invoices'] });
      if (form.job_id) qc.invalidateQueries({ queryKey: ['jobs'] });
      if (form.stage === 'approved' && form.fund_now && canFund) {
        toast.success('Invoice logged — now the funding request');
        setToFund({ id: created.id, invoice_number: created.invoice_number, total: created.total, customer_id: created.customer_id ?? null });
        return;
      }
      toast.success('Invoice logged');
      onClose();
    } catch (err) {
      toast.error(apiError(err, 'Could not save the invoice'));
    } finally {
      setBusy(false);
    }
  };

  if (toFund) return <RequestFundingModal invoice={toFund} onClose={onClose} />;

  const fundAmount = itemize ? itemsTotal : parseFloat(form.amount) || 0;

  // Required, and shown up front, only when logging it to fund it: then it has
  // to be the real number. Otherwise it's optional, under More details.
  const invoiceNumber = (
    <div>
      <label className="label" htmlFor="li-num">Your invoice number{funding_now(form, canFund) ? ' *' : ''}</label>
      <input id="li-num" className="input" value={form.invoice_number} maxLength={50}
             onChange={(e) => set('invoice_number', e.target.value)} required={funding_now(form, canFund)}
             placeholder={funding_now(form, canFund) ? 'As it appears on the invoice' : 'Leave blank to assign one'} />
    </div>
  );

  return (
    <div className="fixed inset-0 bg-slate-900/60 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4"
         onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby="log-inv-title"
           className="card w-full sm:max-w-2xl max-h-[92dvh] overflow-y-auto rounded-b-none sm:rounded-lg">
        <div className="flex items-start justify-between gap-3 p-5 border-b border-slate-200">
          <div>
            <h3 id="log-inv-title">{fund ? 'Fund an invoice' : 'Log an invoice'}</h3>
            <p className="text-sm text-slate-500 mt-0.5">
              {fund
                ? 'Add the invoice the agency approved. Next you’ll attach their approval and send the request.'
                : 'Keep billing the agency the way you do today. Log the invoice here to track it to payment.'}
            </p>
          </div>
          <button onClick={onClose} className="p-2 -m-1 rounded-md text-slate-400 hover:bg-slate-100" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={save} className="p-5 space-y-5">
          {/* The essentials first: who, how much, which job, and where it is with the agency. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <ContactPicker id="li-agency" label="Agency (bill to) *" required
                           value={form.customer_id} onChange={(id) => set('customer_id', id)} />
            {!itemize ? (
              <div>
                <label className="label" htmlFor="li-amt">Invoice amount *</label>
                <input id="li-amt" className="input" type="number" min="0.01" step="0.01" value={form.amount}
                       onChange={(e) => set('amount', e.target.value)} placeholder="0.00" />
              </div>
            ) : <div />}
            <div className={newJob ? 'sm:col-span-2' : undefined}>
              <label className="label" htmlFor="li-job">Job <span className="font-normal text-slate-400">(optional)</span></label>
              <select id="li-job" className="input" value={newJob ? '__new' : form.job_id} onChange={(e) => pickJob(e.target.value)}>
                <option value="">None</option>
                {jobs.map((j) => <option key={j.id} value={j.id}>{j.job_number} — {j.name}</option>)}
                {canCreateJobs(role) && <option value="__new">+ New job…</option>}
              </select>
              {newJob && (
                <div className="mt-2 rounded-md border border-slate-200 bg-slate-50 p-3 space-y-2">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input className="input sm:col-span-2" value={newJob.name} maxLength={200} autoFocus
                           placeholder="Job name, e.g. Fort Bragg barracks renovation" aria-label="New job name"
                           onChange={(e) => setNewJob({ ...newJob, name: e.target.value })}
                           onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void createJob(); } }} />
                    <input className="input" type="number" min="0" step="0.01" value={newJob.contract}
                           placeholder="Contract value (optional)" aria-label="Contract value"
                           onChange={(e) => setNewJob({ ...newJob, contract: e.target.value })}
                           onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void createJob(); } }} />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className="btn-primary btn-sm" disabled={creatingJob} onClick={() => void createJob()}>
                      {creatingJob && <Loader2 className="w-4 h-4 animate-spin" />} Create job
                    </button>
                    <button type="button" className="btn-ghost btn-sm" onClick={() => setNewJob(null)}>Cancel</button>
                    <span className="text-xs text-slate-500">Add dates and other details later on the job’s page.</span>
                  </div>
                </div>
              )}
            </div>
            {funding_now(form, canFund) && invoiceNumber}
          </div>

          <fieldset className="space-y-3">
            <legend className="label">Where is it with the agency?</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
              {([
                ['draft', 'Not submitted yet'],
                ['sent', 'Submitted, waiting on approval'],
                ['approved', 'Approved by the agency'],
              ] as [Stage, string][]).map(([v, label]) => (
                <label key={v} className="flex items-center gap-2">
                  <input type="radio" name="li-stage" checked={form.stage === v} onChange={() => set('stage', v)} />
                  {label}
                </label>
              ))}
            </div>
            {form.stage !== 'draft' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {form.stage === 'sent' ? (
                  <div>
                    <label className="label" htmlFor="li-subdate">Date submitted</label>
                    <input id="li-subdate" type="date" className="input" value={form.submitted_on} max={todayISO()}
                           onChange={(e) => set('submitted_on', e.target.value)} required />
                  </div>
                ) : (
                  <div>
                    <label className="label" htmlFor="li-appdate">Date approved</label>
                    <input id="li-appdate" type="date" className="input" value={form.approved_on} max={todayISO()}
                           onChange={(e) => set('approved_on', e.target.value)} required />
                  </div>
                )}
              </div>
            )}
            {form.stage === 'approved' && canFund && (
              <label className={`flex items-start gap-3 rounded-lg border p-3 text-sm cursor-pointer ${
                form.fund_now ? 'border-emerald-300 bg-emerald-50' : 'border-slate-200'}`}>
                <input type="checkbox" className="mt-0.5" checked={form.fund_now}
                       onChange={(e) => set('fund_now', e.target.checked)} />
                <span>
                  <span className="font-medium text-slate-900 flex items-center gap-1.5">
                    <Banknote className="w-4 h-4 text-emerald-700" />
                    {funding.isActive ? 'Fund this invoice with One Source' : 'Get paid on this invoice now'}
                  </span>
                  <span className="text-slate-600">
                    {fundAmount > 0 ? `${advanceRange(fundAmount)} of it, often the same day. ` : `${ADVANCE_RATE_TEXT[0]!.toUpperCase()}${ADVANCE_RATE_TEXT.slice(1)} of it, often the same day. `}
                    {funding.isActive ? 'Next you’ll attach the agency’s approval.' : 'Next, set up funding — no cost to apply.'}
                  </span>
                </span>
              </label>
            )}
          </fieldset>

          {/* Everything else is optional, one click away. */}
          <div className="border-t border-slate-100 pt-4">
            <button type="button" className="text-sm font-medium text-slate-700 hover:text-slate-900 inline-flex items-center gap-1"
                    onClick={() => setMore((v) => !v)} aria-expanded={more || itemize} aria-controls="li-more">
              {more || itemize ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              More details <span className="font-normal text-slate-500">— invoice #, contract or PO, due date, a copy, notes</span>
            </button>
            {/* Stays open while line items stand in for the amount above. */}
            {(more || itemize) && (
              <div id="li-more" className="mt-4 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {!funding_now(form, canFund) && invoiceNumber}
                  <div>
                    <label className="label" htmlFor="li-contract">Contract or PO #</label>
                    <input id="li-contract" className="input" value={form.contract_reference} maxLength={100}
                           onChange={(e) => set('contract_reference', e.target.value)} placeholder="Optional" />
                  </div>
                  {form.stage !== 'draft' && <>
                    <div>
                      <label className="label" htmlFor="li-method">How you submitted it</label>
                      <select id="li-method" className="input" value={form.submission_method}
                              onChange={(e) => set('submission_method', e.target.value)}>
                        <option value="">—</option>
                        {SUBMISSION_METHODS.map((m) => <option key={m} value={m}>{SUBMISSION_METHOD_LABELS[m]}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="label" htmlFor="li-ref">Agency confirmation #</label>
                      <input id="li-ref" className="input" value={form.agency_reference} maxLength={100}
                             onChange={(e) => set('agency_reference', e.target.value)}
                             placeholder="From the agency’s portal, if it gave one" />
                    </div>
                  </>}
                  <div>
                    <label className="label" htmlFor="li-due">Payment due</label>
                    <input id="li-due" type="date" className="input" value={form.due_date}
                           onChange={(e) => set('due_date', e.target.value)} />
                    <p className="text-xs text-slate-500 mt-1">Defaults to 30 days after submission.</p>
                  </div>
                  <div>
                    <span className="label">Copy of the invoice</span>
                    <input ref={fileRef} type="file" className="hidden"
                           accept=".pdf,.png,.jpg,.jpeg,.doc,.docx,.xls,.xlsx"
                           onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
                    <button type="button" className="btn-secondary w-full" onClick={() => fileRef.current?.click()}>
                      {file ? `Change file (${file.name})` : 'Attach the invoice as submitted'}
                    </button>
                  </div>
                </div>
              {(form.job_id || itemize) && <div>
                <button type="button" className="text-sm font-medium text-link hover:underline inline-flex items-center gap-1"
                        onClick={() => setItemize((v) => !v)} aria-expanded={itemize}>
                  {itemize ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  Add line items for job costing (optional)
                </button>
                {itemize && (
                  <div className="mt-3 space-y-2">
                    {items.map((item, i) => (
                      <div key={i} className="grid grid-cols-12 gap-2 items-center">
                        <input className="input col-span-12 sm:col-span-6 text-sm" value={item.description} placeholder="Description"
                               onChange={(e) => updateItem(i, 'description', e.target.value)} aria-label="Description" />
                        <input className="input col-span-4 sm:col-span-2 text-sm text-right" type="number" min="0" step="0.01"
                               value={item.quantity} onChange={(e) => updateItem(i, 'quantity', e.target.value)} aria-label="Quantity" />
                        <input className="input col-span-6 sm:col-span-3 text-sm text-right" type="number" min="0" step="0.01"
                               value={item.unit_price} placeholder="Unit $" onChange={(e) => updateItem(i, 'unit_price', e.target.value)}
                               aria-label="Unit price" />
                        <button type="button" className="col-span-2 sm:col-span-1 text-slate-400 hover:text-red-600 text-lg"
                                onClick={() => setItems((l) => l.filter((_, idx) => idx !== i))}
                                disabled={items.length === 1} aria-label="Remove line">×</button>
                      </div>
                    ))}
                    <div className="flex items-center justify-between">
                      <button type="button" className="btn-ghost btn-sm"
                              onClick={() => setItems((l) => [...l, { description: '', quantity: '1', unit_price: '' }])}>
                        <Plus className="w-3 h-3" /> Add line
                      </button>
                      <span className="text-sm font-semibold">Total {formatCurrency(itemsTotal)}</span>
                    </div>
                  </div>
                )}
              </div>}
                <div>
                  <label className="label" htmlFor="li-notes">Notes</label>
                  <textarea id="li-notes" className="input" rows={2} value={form.notes} maxLength={2000}
                            onChange={(e) => set('notes', e.target.value)} />
                </div>
              </div>
            )}
          </div>

          <div className="flex justify-end gap-3 pt-2 border-t border-slate-100">
            <button type="button" onClick={onClose} className="btn-secondary">Cancel</button>
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy && <Loader2 className="w-4 h-4 animate-spin" />}
              {form.stage === 'approved' && form.fund_now && canFund ? 'Continue to funding' : 'Log invoice'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Logging it to fund it: the invoice number then has to be the real one. */
function funding_now(form: { stage: string; fund_now: boolean }, canFund: boolean) {
  return form.stage === 'approved' && form.fund_now && canFund;
}
