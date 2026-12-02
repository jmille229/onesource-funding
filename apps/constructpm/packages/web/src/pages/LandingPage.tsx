import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight, Check, FileSpreadsheet, Gauge, BellRing, ListChecks, Upload, MousePointerClick, Mail,
  ShieldCheck, Landmark, FileCheck2, Hash, CalendarClock,
} from 'lucide-react';
import { PRODUCT_NAME } from '@constructpm/shared';
import { LedgerMark } from '../components/brand/LedgerMark';
import { OS_EMAIL, OS_PHONE, OS_PHONE_TEL } from './apply/shared';

/**
 * ledger.os-funding.com, signed out: the software's own front door.
 *
 * One Source runs two products for government contractors. os-funding.com
 * sells funding to someone who needs cash now; this page sells the invoice
 * tracker to someone who wants to stop losing track of what agencies owe — and
 * may never need funding. So the page is about the software. One Source Funding
 * is named (it makes the Ledger, and it's why the Ledger is free) but it isn't
 * the pitch: funding comes up once, honestly, in "Why it's free".
 */
const FUNDING_SITE = 'https://os-funding.com';

const OUTCOMES = [
  {
    icon: ListChecks,
    title: 'Every invoice, in one place',
    body: 'Submitted, approved, paid or sent back — for every agency, contract and job. No more digging through portals and email to find out where something stands.',
  },
  {
    icon: Gauge,
    title: 'See which agencies are slow',
    body: 'How many days each agency really takes to approve and to pay, and what’s sitting at 30, 60 and 90+ days. Know before it hurts, not after.',
  },
  {
    icon: BellRing,
    title: 'Nothing slips through',
    body: 'Invoices sent back for corrections, approved ones past due, ones waiting too long for approval — flagged on your dashboard and in a summary email each month.',
  },
];

const STEPS = [
  { icon: Upload, title: 'Bring in your invoices', body: 'Import the spreadsheet you use today — Excel, CSV or a QuickBooks export. Or log them one at a time.' },
  { icon: MousePointerClick, title: 'Update as agencies move', body: 'Mark an invoice approved, paid or returned in a click, and attach the agency’s approval.' },
  { icon: Mail, title: 'Get your summary', body: 'On the 1st of each month: what you billed and collected, and what needs a nudge.' },
];

const GOV = [
  { icon: Landmark, text: 'Agencies, not “customers” — every report is by agency' },
  { icon: FileCheck2, text: 'Keep each agency’s approval with the invoice it approves' },
  { icon: Hash, text: 'Contract, task order and agency reference numbers on every invoice' },
  { icon: CalendarClock, text: 'Due dates and real days-to-pay, so prompt payment isn’t a guess' },
];

const FAQ = [
  { q: 'Is it really free?', a: 'Yes. No paid plan, no credit card, no trial that runs out. See “Why it’s free” above.' },
  { q: 'Do I have to use One Source’s funding?', a: 'No. Most people who use the Ledger never do. If you’d like to be paid on an approved invoice before the agency pays, it’s there — otherwise you won’t be asked.' },
  { q: 'Do I have to change how I bill agencies?', a: 'No. Keep billing the way you do today — the agency’s portal, email, paper. The Ledger tracks each invoice from there to payment.' },
  { q: 'Can I bring in the invoices I already have?', a: 'Yes. Import a spreadsheet — Excel, CSV or a QuickBooks export — and it works out each invoice’s status from your dates and amounts. Anything already in the Ledger is skipped.' },
  { q: 'Does it replace my accounting software?', a: 'No. Keep QuickBooks or whatever you use for your books. The Ledger is for the part accounting software doesn’t do well: where each invoice stands with each agency.' },
  { q: 'Is my information secure?', a: 'Everything travels over an encrypted connection, each company’s data is kept separate from every other’s, and you can turn on two-step sign-in. We don’t sell your data.' },
];

function useLandingMeta() {
  useEffect(() => {
    const title = document.title;
    document.title = `${PRODUCT_NAME} — free invoice tracking for government contractors`;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    const created = !meta;
    if (!meta) { meta = document.createElement('meta'); meta.name = 'description'; document.head.appendChild(meta); }
    const before = meta.content;
    meta.content = 'Free invoice tracking for government contractors: see where every invoice stands with every agency, which agencies are slow, and what needs a nudge.';
    return () => {
      document.title = title;
      if (created) meta?.remove(); else if (meta) meta.content = before;
    };
  }, []);
}

export function LandingPage() {
  useLandingMeta();
  return (
    <div className="min-h-screen bg-white text-slate-900">
      {/* ── Header ───────────────────────────────────────────────────── */}
      <header className="sticky top-0 z-20 bg-white/90 backdrop-blur border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <Link to="/" aria-label={`${PRODUCT_NAME} home`}><LedgerMark tone="light" size="sm" /></Link>
          <nav className="flex items-center gap-1 sm:gap-2">
            <Link to="/login" className="btn-ghost">Sign in</Link>
            <Link to="/register" className="btn-os">Start free</Link>
          </nav>
        </div>
      </header>

      <main>
        {/* ── Hero ───────────────────────────────────────────────────── */}
        <section className="relative overflow-hidden bg-gradient-to-b from-os-mist to-white">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 pt-12 pb-16 sm:pt-16 lg:pt-20 lg:pb-24 grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] gap-10 lg:gap-14 items-center">
            <div>
              <p className="inline-flex items-center gap-2 rounded-full bg-white border border-slate-200 px-3 py-1 text-xs font-semibold text-os-navy">
                <span className="w-1.5 h-1.5 rounded-full bg-os-green" aria-hidden /> Free for government contractors
              </p>
              <h1 className="mt-5 text-4xl sm:text-5xl font-bold tracking-tight text-os-navy leading-[1.08] text-balance">
                Know where every government invoice stands.
              </h1>
              <p className="mt-5 text-lg text-slate-600 max-w-xl">
                Track what you’ve billed each agency from submission to approval to payment — and see which
                agencies are slow before it costs you.
              </p>
              <div className="mt-8 flex flex-col sm:flex-row gap-3">
                <Link to="/register" className="btn-os px-5 py-3 text-base">
                  Start free <ArrowRight className="w-4 h-4" />
                </Link>
                <Link to="/login" className="btn-secondary px-5 py-3 text-base">Sign in</Link>
              </div>
              <ul className="mt-6 flex flex-wrap gap-x-5 gap-y-2 text-sm text-slate-600">
                {['Free, no credit card', 'Import your spreadsheet', 'Set up in minutes'].map((t) => (
                  <li key={t} className="flex items-center gap-1.5"><Check className="w-4 h-4 text-os-green" aria-hidden />{t}</li>
                ))}
              </ul>
            </div>
            <ProductPreview />
          </div>
        </section>

        {/* ── The problem ────────────────────────────────────────────── */}
        <section className="border-y border-slate-200 bg-white">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 py-14 text-center">
            <p className="text-xl sm:text-2xl font-semibold text-slate-900 text-balance">
              Agencies pay on their schedule, not yours.
            </p>
            <p className="mt-3 text-slate-600 text-balance">
              Invoices sit “submitted” for weeks. One comes back for a missing signature and nobody notices for
              a month. Approved ones still take 30, 60, 90 days. Most contractors track it all in a spreadsheet —
              and find out late.
            </p>
          </div>
        </section>

        {/* ── What you get ───────────────────────────────────────────── */}
        <section className="bg-slate-50" aria-labelledby="outcomes-title">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 py-16 sm:py-20">
            <h2 id="outcomes-title" className="text-2xl sm:text-3xl font-bold tracking-tight text-os-navy text-center text-balance">
              Stop chasing. Start knowing.
            </h2>
            <div className="mt-10 grid md:grid-cols-3 gap-5">
              {OUTCOMES.map((o) => (
                <div key={o.title} className="card p-6">
                  <span className="w-10 h-10 rounded-lg bg-brand-50 text-os-navy flex items-center justify-center" aria-hidden>
                    <o.icon className="w-5 h-5" />
                  </span>
                  <h3 className="mt-4 text-lg font-semibold text-slate-900">{o.title}</h3>
                  <p className="mt-2 text-slate-600">{o.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── How it works ───────────────────────────────────────────── */}
        <section className="bg-white" aria-labelledby="how-title">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 py-16 sm:py-20">
            <h2 id="how-title" className="text-2xl sm:text-3xl font-bold tracking-tight text-os-navy text-center">How it works</h2>
            <ol className="mt-10 grid md:grid-cols-3 gap-8">
              {STEPS.map((s, i) => (
                <li key={s.title} className="text-center md:text-left">
                  <div className="flex items-center justify-center md:justify-start gap-3">
                    <span className="w-9 h-9 rounded-full bg-os-navy text-white font-semibold flex items-center justify-center" aria-hidden>{i + 1}</span>
                    <s.icon className="w-5 h-5 text-slate-400" aria-hidden />
                  </div>
                  <h3 className="mt-4 text-lg font-semibold text-slate-900">{s.title}</h3>
                  <p className="mt-2 text-slate-600">{s.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* ── Built for government work ──────────────────────────────── */}
        <section className="bg-slate-50 border-y border-slate-200" aria-labelledby="gov-title">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 py-16 grid lg:grid-cols-2 gap-10 items-center">
            <div>
              <h2 id="gov-title" className="text-2xl sm:text-3xl font-bold tracking-tight text-os-navy text-balance">
                Built for how government work gets paid
              </h2>
              <p className="mt-3 text-slate-600">
                Generic invoicing tools assume a customer who pays in 30 days. Agencies approve first, pay later,
                and send things back. The Ledger is built around that.
              </p>
            </div>
            <ul className="grid sm:grid-cols-2 gap-4">
              {GOV.map((g) => (
                <li key={g.text} className="flex gap-3 rounded-lg bg-white border border-slate-200 p-4">
                  <g.icon className="w-5 h-5 text-os-navy flex-shrink-0 mt-0.5" aria-hidden />
                  <span className="text-sm text-slate-700">{g.text}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* ── Why it's free ──────────────────────────────────────────── */}
        <section className="bg-os-navy-dark text-white" aria-labelledby="free-title">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 py-16 sm:py-20">
            <h2 id="free-title" className="text-2xl sm:text-3xl font-bold tracking-tight">Why it’s free</h2>
            <div className="mt-5 space-y-4 text-slate-200 text-lg">
              <p>
                {PRODUCT_NAME} is made by <strong className="text-white">One Source Funding</strong>, a company that
                works only with government contractors.
              </p>
              <p>
                Sometimes a contractor would rather be paid on an approved invoice now than wait on the agency.
                One Source can do that, and in the Ledger it takes a click. That’s how we make money — when you
                choose it. It’s optional: you never have to use it, and the Ledger is free either way.
              </p>
            </div>
            <ul className="mt-8 grid sm:grid-cols-3 gap-3 text-sm">
              {['Free with no paid plan', 'Funding is optional, never required', 'We don’t sell your data'].map((t) => (
                <li key={t} className="flex items-center gap-2 rounded-lg bg-white/5 border border-white/10 px-3 py-2.5">
                  <Check className="w-4 h-4 text-os-green flex-shrink-0" aria-hidden /> {t}
                </li>
              ))}
            </ul>
            <p className="mt-6 text-sm text-slate-300">
              About One Source Funding:{' '}
              <a href={FUNDING_SITE} className="text-white underline underline-offset-2 hover:no-underline">os-funding.com</a>
            </p>
          </div>
        </section>

        {/* ── Questions ──────────────────────────────────────────────── */}
        <section className="bg-white" aria-labelledby="faq-title">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 py-16 sm:py-20">
            <h2 id="faq-title" className="text-2xl sm:text-3xl font-bold tracking-tight text-os-navy">Questions</h2>
            <div className="mt-6 divide-y divide-slate-200 border-y border-slate-200">
              {FAQ.map((f) => (
                <details key={f.q} className="group py-4">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-medium text-slate-900">
                    {f.q}
                    <span className="text-slate-400 transition-transform group-open:rotate-45 text-xl leading-none" aria-hidden>+</span>
                  </summary>
                  <p className="mt-2 text-slate-600">{f.a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* ── Last call ──────────────────────────────────────────────── */}
        <section className="bg-os-mist border-t border-slate-200">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 py-16 text-center">
            <FileSpreadsheet className="w-8 h-8 text-os-navy mx-auto" aria-hidden />
            <h2 className="mt-3 text-2xl sm:text-3xl font-bold tracking-tight text-os-navy text-balance">
              Bring in your invoices and see where they stand today.
            </h2>
            <p className="mt-3 text-slate-600">Free. Set up in minutes with the spreadsheet you already have.</p>
            <Link to="/register" className="btn-os mt-7 px-6 py-3 text-base">
              Start free <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </section>
      </main>

      <footer className="bg-white border-t border-slate-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 flex flex-col sm:flex-row gap-4 sm:items-center sm:justify-between text-sm text-slate-500">
          <div className="flex items-center gap-3">
            <ShieldCheck className="w-4 h-4 text-slate-400" aria-hidden />
            <span>{PRODUCT_NAME} is made by <a href={FUNDING_SITE} className="text-slate-700 hover:underline">One Source Funding</a>.</span>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            <a href={`mailto:${OS_EMAIL}`} className="hover:text-slate-800">{OS_EMAIL}</a>
            <a href={`tel:${OS_PHONE_TEL}`} className="hover:text-slate-800">{OS_PHONE}</a>
            <Link to="/login" className="hover:text-slate-800">Sign in</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}

/** A picture of the product, drawn in HTML so it's sharp at any size and never shows anyone's real data. */
function ProductPreview() {
  const rows = [
    { n: 'INV-1046', agency: 'Chester County', amt: '$9,800', tag: 'Waiting 47 days', tone: 'bg-amber-100 text-amber-800' },
    { n: 'INV-1044', agency: 'US Army Corps of Engineers', amt: '$42,750', tag: 'Approved', tone: 'bg-green-100 text-green-800' },
    { n: 'INV-1047', agency: 'Housing Authority', amt: '$12,400', tag: 'Returned', tone: 'bg-orange-100 text-orange-800' },
    { n: 'INV-1043', agency: 'PIDC', amt: '$7,250', tag: 'Paid in 34 days', tone: 'bg-slate-100 text-slate-700' },
  ];
  const pace = [{ a: 'Army Corps', d: 52 }, { a: 'PIDC', d: 41 }, { a: 'Housing Auth.', d: 33 }];
  return (
    <div role="img" aria-label="An example of One Source Ledger: invoices by status, and how many days each agency takes to pay"
         className="relative">
      <div className="absolute -inset-4 sm:-inset-6 rounded-3xl bg-gradient-to-tr from-brand-100 to-transparent blur-2xl opacity-70" aria-hidden />
      <div className="relative rounded-xl border border-slate-200 bg-white shadow-xl shadow-slate-900/10 overflow-hidden" aria-hidden>
        <div className="flex items-center gap-1.5 px-4 h-9 border-b border-slate-100 bg-slate-50">
          <span className="w-2.5 h-2.5 rounded-full bg-slate-300" /><span className="w-2.5 h-2.5 rounded-full bg-slate-300" /><span className="w-2.5 h-2.5 rounded-full bg-slate-300" />
        </div>
        <div className="p-4 sm:p-5">
          <div className="grid grid-cols-3 gap-2 sm:gap-3">
            {[['Waiting on approval', '$48,200'], ['Approved, not paid', '$82,750'], ['Collected this month', '$64,100']].map(([l, v]) => (
              <div key={l} className="rounded-lg border border-slate-200 p-2.5 sm:p-3">
                <p className="text-[10px] sm:text-[11px] uppercase tracking-wide text-slate-500 leading-tight">{l}</p>
                <p className="mt-1 text-base sm:text-lg font-bold text-slate-900 tabular-nums">{v}</p>
              </div>
            ))}
          </div>
          <div className="mt-4 divide-y divide-slate-100 rounded-lg border border-slate-200">
            {rows.map((r) => (
              <div key={r.n} className="flex items-center gap-3 px-3 py-2.5 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-slate-900">{r.n}</p>
                  <p className="text-xs text-slate-500 truncate">{r.agency}</p>
                </div>
                <span className="tabular-nums text-slate-700 hidden sm:inline">{r.amt}</span>
                <span className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${r.tone}`}>{r.tag}</span>
              </div>
            ))}
          </div>
          <div className="mt-4 rounded-lg border border-slate-200 p-3">
            <p className="text-xs font-medium text-slate-700">Days to pay, by agency</p>
            <div className="mt-2 space-y-1.5">
              {pace.map((p) => (
                <div key={p.a} className="flex items-center gap-2 text-xs">
                  <span className="w-24 text-slate-500 truncate">{p.a}</span>
                  <span className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                    <span className="block h-full rounded-full bg-brand-500" style={{ width: `${(p.d / 60) * 100}%` }} />
                  </span>
                  <span className="w-8 text-right tabular-nums text-slate-700">{p.d}d</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
