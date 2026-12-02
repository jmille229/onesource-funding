import { useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { X, Upload, FileSpreadsheet, Loader2, CheckCircle2, AlertTriangle, Download, ArrowLeft } from 'lucide-react';
import { toast } from 'sonner';
import { api, apiError, formatCurrency } from '../../lib/api';
import { invoiceStatusLabel } from '../../lib/invoices';
import { downloadCsv } from '../../lib/download';
import {
  readSpreadsheet, guessMapping, IMPORT_FIELDS, TEMPLATE_HEADER, TEMPLATE_ROWS,
  type Sheet, type Mapping, type FieldKey, type Cell,
} from '../../lib/spreadsheet';

const MAX_ROWS = 2000;

interface PlanLine {
  row: number; action: 'create' | 'skip' | 'error';
  invoice_number: string | null; agency: string | null; amount: number | null; status: string | null;
  message: string | null; warnings: string[];
}
interface ImportResult {
  dry_run: boolean; created: number;
  counts: { create: number; skip: number; error: number };
  new_agencies: string[]; lines: PlanLine[];
}

type Step = 'upload' | 'map' | 'preview' | 'done';

/**
 * Bring existing invoices in from a spreadsheet: choose the file, confirm
 * which column is which, see exactly what will happen to each row, import.
 */
export function InvoiceImportModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<Step>('upload');
  const [fileName, setFileName] = useState('');
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [mapping, setMapping] = useState<Mapping>({});
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [plan, setPlan] = useState<ImportResult | null>(null);
  const [showAll, setShowAll] = useState(false);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setReadError(null); setReading(true);
    try {
      const s = await readSpreadsheet(file);
      if (s.rows.length === 0) throw new Error('That file has no rows under the header.');
      if (s.rows.length > MAX_ROWS) throw new Error(`That file has ${s.rows.length.toLocaleString()} rows — import up to ${MAX_ROWS.toLocaleString()} at a time.`);
      setSheet(s); setFileName(file.name); setMapping(guessMapping(s.headers)); setStep('map');
    } catch (e) {
      setReadError((e as Error).message || 'Could not read that file.');
    } finally {
      setReading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const missing = IMPORT_FIELDS.filter((f) => f.required && mapping[f.key] === undefined);

  const payloadRows = useMemo(() => (sheet?.rows ?? []).map((r) => {
    const o: Partial<Record<FieldKey, Cell>> = {};
    for (const f of IMPORT_FIELDS) {
      const i = mapping[f.key];
      if (i !== undefined) o[f.key] = r[i] ?? null;
    }
    return o;
  }), [sheet, mapping]);

  const run = async (dryRun: boolean) => {
    setBusy(true);
    try {
      const r = await api.post<{ data: ImportResult }>('/invoices/import', { rows: payloadRows, dry_run: dryRun });
      setPlan(r.data.data);
      if (dryRun) { setStep('preview'); setShowAll(false); }
      else {
        setStep('done');
        void qc.invalidateQueries({ queryKey: ['invoices'] });
        void qc.invalidateQueries({ queryKey: ['contacts'] });
        void qc.invalidateQueries({ queryKey: ['setup-status'] });
        void qc.invalidateQueries({ queryKey: ['reports'] });
      }
    } catch (e) {
      toast.error(apiError(e, dryRun ? 'Could not check the file' : 'Could not import the invoices'));
    } finally {
      setBusy(false);
    }
  };

  const issues = plan?.lines.filter((l) => l.action !== 'create' || l.warnings.length > 0) ?? [];
  const listed = showAll ? plan?.lines ?? [] : issues;
  const createTotal = plan?.lines.filter((l) => l.action === 'create').reduce((s, l) => s + (l.amount ?? 0), 0) ?? 0;

  return (
    <div className="fixed inset-0 bg-slate-900/60 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4"
         onClick={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby="import-title"
           className="card w-full sm:max-w-3xl max-h-[92dvh] overflow-y-auto rounded-b-none sm:rounded-lg">
        <div className="flex items-start justify-between gap-3 p-5 border-b border-slate-200">
          <div>
            <h3 id="import-title">Import invoices from a spreadsheet</h3>
            <p className="text-sm text-slate-500 mt-0.5">
              {step === 'upload' && 'Bring in the invoices you already track — a QuickBooks export or your own Excel sheet works.'}
              {step === 'map' && <>From <span className="font-medium text-slate-700">{fileName}</span> · {sheet?.rows.length.toLocaleString()} rows. Check which column is which.</>}
              {step === 'preview' && 'Here’s what will happen. Nothing is saved until you import.'}
              {step === 'done' && 'Done.'}
            </p>
          </div>
          <button onClick={onClose} disabled={busy} className="p-2 -m-1 rounded-md text-slate-400 hover:bg-slate-100" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        {step === 'upload' && (
          <div className="p-5 space-y-4">
            <button type="button" onClick={() => fileInput.current?.click()} disabled={reading}
                    className="w-full rounded-lg border-2 border-dashed border-slate-300 hover:border-link hover:bg-brand-50/50 transition-colors p-8 text-center">
              {reading
                ? <Loader2 className="w-8 h-8 mx-auto text-slate-400 animate-spin" />
                : <Upload className="w-8 h-8 mx-auto text-slate-400" />}
              <p className="mt-2 font-medium text-slate-800">{reading ? 'Reading…' : 'Choose a file'}</p>
              <p className="text-sm text-slate-500">.xlsx or .csv · one row per invoice · up to {MAX_ROWS.toLocaleString()} rows</p>
            </button>
            <input ref={fileInput} type="file" accept=".csv,.xlsx,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                   className="sr-only" aria-label="Spreadsheet file" onChange={(e) => void onFile(e.target.files?.[0])} />
            {readError && (
              <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">{readError}</p>
            )}
            <div className="rounded-lg bg-slate-50 border border-slate-200 p-4 text-sm text-slate-600 space-y-2">
              <p className="font-medium text-slate-800">What it needs</p>
              <ul className="list-disc pl-5 space-y-1">
                <li>The <strong>agency</strong> and <strong>amount</strong> for each invoice. Everything else is optional.</li>
                <li>Add <strong>date paid</strong> for paid invoices and you’ll see how long each agency really takes to pay.</li>
                <li>Invoices already logged here are skipped, so it’s safe to import the same file twice.</li>
              </ul>
              <button type="button" className="text-link hover:text-link-hover font-medium inline-flex items-center gap-1"
                      onClick={() => downloadCsv('invoice-import-template.csv', TEMPLATE_HEADER, TEMPLATE_ROWS)}>
                <Download className="w-4 h-4" /> Download a template
              </button>
            </div>
          </div>
        )}

        {step === 'map' && sheet && (
          <div className="p-5 space-y-4">
            <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
              {IMPORT_FIELDS.map((f) => {
                const i = mapping[f.key];
                const sample = i === undefined ? [] : sheet.rows.map((r) => r[i]).filter((c) => c !== null && String(c).trim() !== '').slice(0, 2);
                return (
                  <div key={f.key} className="grid sm:grid-cols-[11rem_1fr] gap-1 sm:gap-3 items-center px-3 py-2.5">
                    <label htmlFor={`map-${f.key}`} className="text-sm font-medium text-slate-800">
                      {f.label}{f.required && <span className="text-red-600"> *</span>}
                      {f.hint && <span className="block text-xs font-normal text-slate-500">{f.hint}</span>}
                    </label>
                    <div className="min-w-0">
                      <select id={`map-${f.key}`} className="input w-full"
                              value={i === undefined ? '' : String(i)}
                              onChange={(e) => setMapping((m) => {
                                const next = { ...m };
                                if (e.target.value === '') delete next[f.key];
                                else next[f.key] = Number(e.target.value);
                                return next;
                              })}>
                        <option value="">{f.required ? 'Choose a column…' : 'Not in this file'}</option>
                        {sheet.headers.map((h, idx) => (
                          <option key={idx} value={idx}>{h || `Column ${idx + 1}`}</option>
                        ))}
                      </select>
                      {sample.length > 0 && (
                        <p className="text-xs text-slate-500 mt-1 truncate">e.g. {sample.map(String).join(' · ')}</p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {missing.length > 0 && (
              <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                Choose the column for {missing.map((f) => f.label.toLowerCase()).join(' and ')}.
              </p>
            )}
            <div className="flex flex-col-reverse sm:flex-row sm:justify-between gap-2">
              <button className="btn-secondary" onClick={() => setStep('upload')}><ArrowLeft className="w-4 h-4" /> Choose another file</button>
              <button className="btn-primary" disabled={missing.length > 0 || busy} onClick={() => void run(true)}>
                {busy && <Loader2 className="w-4 h-4 animate-spin" />} Check {sheet.rows.length.toLocaleString()} rows
              </button>
            </div>
          </div>
        )}

        {step === 'preview' && plan && (
          <div className="p-5 space-y-4">
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg bg-emerald-50 border border-emerald-200 p-3">
                <p className="text-2xl font-bold text-emerald-800">{plan.counts.create.toLocaleString()}</p>
                <p className="text-xs text-emerald-900">to import{plan.counts.create > 0 && <> · {formatCurrency(createTotal, { whole: true })}</>}</p>
              </div>
              <div className="rounded-lg bg-slate-50 border border-slate-200 p-3">
                <p className="text-2xl font-bold text-slate-700">{plan.counts.skip.toLocaleString()}</p>
                <p className="text-xs text-slate-600">skipped</p>
              </div>
              <div className={`rounded-lg p-3 border ${plan.counts.error ? 'bg-red-50 border-red-200' : 'bg-slate-50 border-slate-200'}`}>
                <p className={`text-2xl font-bold ${plan.counts.error ? 'text-red-700' : 'text-slate-700'}`}>{plan.counts.error.toLocaleString()}</p>
                <p className={`text-xs ${plan.counts.error ? 'text-red-800' : 'text-slate-600'}`}>need fixing</p>
              </div>
            </div>

            {plan.new_agencies.length > 0 && (
              <div className="text-sm rounded-lg border border-slate-200 p-3">
                <p className="font-medium text-slate-800">
                  {plan.new_agencies.length === 1 ? '1 new agency' : `${plan.new_agencies.length} new agencies`} will be added
                </p>
                <p className="text-slate-600 mt-1">{plan.new_agencies.slice(0, 12).join(' · ')}{plan.new_agencies.length > 12 && ` · and ${plan.new_agencies.length - 12} more`}</p>
                <p className="text-xs text-slate-500 mt-1">If one is an agency you already have under another name, rename it in the sheet to match and check again.</p>
              </div>
            )}

            {plan.counts.error > 0 && (
              <p className="text-sm text-slate-600">
                Rows that need fixing won’t be imported. Fix them in the sheet and import it again — the rest will be skipped as already logged.
              </p>
            )}

            {plan.lines.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <p className="text-sm font-medium text-slate-800">{showAll ? 'Every row' : issues.length ? 'Rows to look at' : 'Every row looks good'}</p>
                  <button className="text-sm text-link hover:text-link-hover" onClick={() => setShowAll((v) => !v)}>
                    {showAll ? 'Only rows to look at' : `Show all ${plan.lines.length.toLocaleString()} rows`}
                  </button>
                </div>
                {listed.length > 0 && (
                  <div className="overflow-x-auto rounded-lg border border-slate-200 max-h-72 overflow-y-auto">
                    <table className="w-full text-sm min-w-[36rem]">
                      <thead className="bg-slate-50 sticky top-0">
                        <tr className="text-left text-xs text-slate-500">
                          <th className="px-3 py-2 font-medium">Row</th>
                          <th className="px-3 py-2 font-medium">Invoice</th>
                          <th className="px-3 py-2 font-medium text-right">Amount</th>
                          <th className="px-3 py-2 font-medium">Becomes</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {listed.slice(0, 500).map((l) => (
                          <tr key={l.row} className="align-top">
                            <td className="px-3 py-2 text-slate-500 tabular-nums">{l.row}</td>
                            <td className="px-3 py-2">
                              <span className="font-medium text-slate-800">{l.invoice_number ?? 'New #'}</span>
                              <span className="block text-xs text-slate-500 truncate max-w-[14rem]">{l.agency ?? '—'}</span>
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">{l.amount !== null ? formatCurrency(l.amount) : '—'}</td>
                            <td className="px-3 py-2">
                              {l.action === 'create' && <span className="text-emerald-700">{invoiceStatusLabel(l.status ?? 'sent')}</span>}
                              {l.action === 'skip' && <span className="text-slate-600">Skipped — {l.message}</span>}
                              {l.action === 'error' && <span className="text-red-700">{l.message}</span>}
                              {l.warnings.map((w) => (
                                <span key={w} className="flex gap-1 text-xs text-amber-800 mt-0.5"><AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-px" />{w}</span>
                              ))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row sm:justify-between gap-2">
              <button className="btn-secondary" onClick={() => setStep('map')} disabled={busy}><ArrowLeft className="w-4 h-4" /> Back to columns</button>
              <button className="btn-primary" disabled={plan.counts.create === 0 || busy} onClick={() => void run(false)}>
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />}
                {plan.counts.create === 0 ? 'Nothing to import' : `Import ${plan.counts.create.toLocaleString()} invoice${plan.counts.create === 1 ? '' : 's'}`}
              </button>
            </div>
          </div>
        )}

        {step === 'done' && plan && (
          <div className="p-6 text-center space-y-3">
            <CheckCircle2 className="w-10 h-10 mx-auto text-emerald-600" />
            <p className="text-lg font-semibold text-slate-900">
              Imported {plan.created.toLocaleString()} invoice{plan.created === 1 ? '' : 's'}
            </p>
            <p className="text-sm text-slate-600 max-w-md mx-auto">
              {plan.new_agencies.length > 0 && <>Added {plan.new_agencies.length} {plan.new_agencies.length === 1 ? 'agency' : 'agencies'}. </>}
              {plan.counts.skip > 0 && <>Skipped {plan.counts.skip}. </>}
              {plan.counts.error > 0 && <>{plan.counts.error} row{plan.counts.error === 1 ? '' : 's'} need fixing in the sheet. </>}
              Your reports now include them.
            </p>
            <button className="btn-primary" onClick={onClose}>See your invoices</button>
          </div>
        )}
      </div>
    </div>
  );
}
