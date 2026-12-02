/**
 * The words of the emails clients get: funding updates as they happen, and
 * the monthly (or weekly) summary. Plain text, short, one idea per line — they
 * read like a note from One Source, not a newsletter. Pure functions, so the
 * wording is tested without a database or a mailbox.
 */

export interface Footer {
  appUrl: string;
  unsubscribeUrl: string;
  why: string;                         // "You get funding updates because …"
  contact?: { name?: string | null; title?: string | null; phone?: string | null; email?: string | null } | null;
  mailingAddress?: string | null;
  /** Replies reach a person (a reply-to is set); otherwise don't invite them. */
  replyable: boolean;
}

const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const cents = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const dateText = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

function footer(f: Footer): string {
  const lines = ['', '—'];
  const c = f.contact;
  if (c?.name) {
    const who = [c.name, c.title].filter(Boolean).join(', ');
    const reach = [c.phone, c.email].filter(Boolean).join(' · ');
    lines.push(`Questions? ${f.replyable ? 'Reply to this email or reach' : 'Reach'} ${who}${reach ? ` — ${reach}` : ''}.`);
  } else if (f.replyable) {
    lines.push('Questions? Just reply to this email.');
  }
  lines.push('', f.why, `Change your email settings: ${f.appUrl}/account#email`, `Unsubscribe: ${f.unsubscribeUrl}`);
  lines.push(f.mailingAddress ? `One Source Funding · ${f.mailingAddress.replace(/\s*\n\s*/g, ', ')}` : 'One Source Funding');
  return lines.join('\n');
}

// ─── Funding updates ────────────────────────────────────────────────────────
export type Notice =
  | { kind: 'request_received'; ref: string; at: string; invoice: string; agency: string | null; amount: number }
  | { kind: 'request_declined'; ref: string; at: string; invoice: string; agency: string | null; amount: number; reason: string | null }
  | { kind: 'advance'; ref: string; at: string; invoice: string; agency: string; amount: number; face: number; on: string }
  | { kind: 'payment_received'; ref: string; at: string; invoice: string; agency: string; amount: number; on: string }
  | { kind: 'reserve_release'; ref: string; at: string; invoice: string; agency: string; amount: number; on: string };

function noticeLine(n: Notice): { subject: string; body: string } {
  // "invoice 1044", but not "invoice INV-1044".
  const inv = /^inv/i.test(n.invoice) ? n.invoice : `invoice ${n.invoice}`;
  switch (n.kind) {
    case 'request_received':
      return {
        subject: `We have your request to fund ${inv}`,
        body: `We have your request to fund ${inv}${n.agency ? ` (${n.agency})` : ''} for ${cents(n.amount)}. `
            + 'We’ll review it and email you as soon as it’s funded — usually within 24 hours.',
      };
    case 'request_declined':
      return {
        subject: `We couldn’t fund ${inv}`,
        body: `We couldn’t fund ${inv}${n.agency ? ` (${n.agency})` : ''}.`
            + (n.reason ? ` ${n.reason.trim().replace(/\.?$/, '.')}` : '')
            + ' We’re happy to talk it through.',
      };
    case 'advance':
      return {
        subject: `Funded: ${cents(n.amount)} for ${inv}`,
        body: `${inv[0]!.toUpperCase()}${inv.slice(1)} (${n.agency}, ${cents(n.face)}) is funded: ${cents(n.amount)} was sent to your account on ${dateText(n.on)}. `
            + `The rest, less our fee, comes to you once ${n.agency} pays.`,
      };
    case 'payment_received':
      return {
        subject: `${n.agency} paid ${inv}`,
        body: `${n.agency} paid ${inv} (${cents(n.amount)}, received ${dateText(n.on)}). `
            + 'We’ll release what’s left to you, less our fee, shortly.',
      };
    case 'reserve_release':
      return {
        subject: `${cents(n.amount)} released to you for ${inv}`,
        body: `We released the rest of ${inv} (${n.agency}) to you: ${cents(n.amount)}, sent ${dateText(n.on)}. That settles it.`,
      };
  }
}

export function fundingUpdateEmail(firstName: string | null, notices: Notice[], f: Footer): { subject: string; text: string } {
  const sorted = [...notices].sort((a, b) => a.at.localeCompare(b.at));
  const lines = sorted.map(noticeLine);
  let subject: string;
  if (lines.length === 1) subject = lines[0]!.subject;
  else {
    const counts = new Map<string, number>();
    for (const n of sorted) counts.set(n.kind, (counts.get(n.kind) ?? 0) + 1);
    const words: Record<Notice['kind'], [string, string]> = {
      advance: ['invoice funded', 'invoices funded'],
      payment_received: ['agency payment', 'agency payments'],
      reserve_release: ['release to you', 'releases to you'],
      request_received: ['request received', 'requests received'],
      request_declined: ['request declined', 'requests declined'],
    };
    const order: Notice['kind'][] = ['advance', 'reserve_release', 'payment_received', 'request_declined', 'request_received'];
    subject = `Funding update: ${order.filter((k) => counts.get(k)).map((k) => `${counts.get(k)} ${words[k][counts.get(k) === 1 ? 0 : 1]}`).join(', ')}`;
  }
  const text = [
    `Hi ${firstName || 'there'},`,
    '',
    ...(lines.length === 1 ? [lines[0]!.body] : lines.map((l) => `• ${l.body}`)),
    '',
    `See your funded invoices: ${f.appUrl}/funding`,
    footer(f),
  ].join('\n');
  return { subject, text };
}

// ─── Summary ────────────────────────────────────────────────────────────────
export interface SummaryData {
  company: string;
  periodLabel: string;                 // "November" or "the week of Nov 23"
  periodNoun: 'month' | 'week';
  billed: { count: number; amount: number };
  collected: number;
  outstanding: { count: number; amount: number };
  slow: { count: number; amount: number; oldest?: { invoice: string; agency: string; days: number } | null };
  returned: number;
  pastDue: { count: number; amount: number };
  drafts: number;
  agencies: { name: string; days: number }[];      // slowest first, enough paid to say
  funding?: {
    funded: { count: number; amount: number };
    open: { count: number; face: number };
  } | null;
  /** Not a client yet, with approved invoices waiting: the one funding line. */
  approvedWaiting?: { amount: number; low: number; high: number } | null;
}

export function summaryEmail(firstName: string | null, d: SummaryData, f: Footer): { subject: string; text: string } {
  const title = d.periodNoun === 'month' ? d.periodLabel : `The week of ${d.periodLabel}`;
  const subject = `${title} at ${d.company}: ${money(d.billed.amount)} billed, ${money(d.collected)} collected`;
  const pad = (s: string) => s.padEnd(13);
  const lines: string[] = [
    `Hi ${firstName || 'there'},`,
    '',
    `Here’s ${d.periodNoun === 'month' ? d.periodLabel : `the week of ${d.periodLabel}`} at ${d.company}.`,
    '',
    `  ${pad('Billed')}${money(d.billed.amount)}${d.billed.count ? `  (${plural(d.billed.count, 'invoice')})` : ''}`,
    `  ${pad('Collected')}${money(d.collected)}`,
    `  ${pad('Still owed')}${money(d.outstanding.amount)}  across ${plural(d.outstanding.count, 'invoice')}`,
  ];

  const nudges: string[] = [];
  if (d.returned) nudges.push(`${plural(d.returned, 'invoice')} returned by the agency — fix and resubmit: ${f.appUrl}/invoices?status=returned`);
  if (d.pastDue.count) nudges.push(`${plural(d.pastDue.count, 'invoice')} approved but past due (${money(d.pastDue.amount)}) — worth a call: ${f.appUrl}/invoices?status=approved`);
  if (d.slow.count) {
    const o = d.slow.oldest;
    nudges.push(`${plural(d.slow.count, 'invoice')} waiting over 30 days for approval (${money(d.slow.amount)})`
      + (o ? ` — the oldest is ${o.invoice} with ${o.agency}, ${o.days} days` : ''));
  }
  if (d.drafts) nudges.push(`${plural(d.drafts, 'invoice')} logged but not marked submitted`);
  if (nudges.length) lines.push('', 'Worth a look', ...nudges.map((n) => `  • ${n}`));

  if (d.agencies.length) {
    lines.push('', 'How long your agencies take to pay (last 12 months)',
      ...d.agencies.slice(0, 4).map((a) => `  ${a.name} — ${a.days} days on average`));
  }

  if (d.funding) {
    lines.push('', 'Funding');
    lines.push(`  ${pad('Funded')}${d.funding.funded.count ? `${money(d.funding.funded.amount)} advanced on ${plural(d.funding.funded.count, 'invoice')}` : `nothing new this ${d.periodNoun}`}`);
    if (d.funding.open.count) lines.push(`  ${pad('Open')}${plural(d.funding.open.count, 'advance')} on ${money(d.funding.open.face)} of invoices — we’ll email you as each agency pays`);
  } else if (d.approvedWaiting && d.approvedWaiting.amount > 0) {
    lines.push('', `You have ${money(d.approvedWaiting.amount)} approved and waiting on the agencies. One Source could advance ${money(d.approvedWaiting.low)}–${money(d.approvedWaiting.high)} of it now, no cost to set up: ${f.appUrl}/funding`);
  }

  lines.push('', `Open your dashboard: ${f.appUrl}/dashboard`, footer(f));
  return { subject, text: lines.join('\n') };
}
