import { CalendarClock, Phone, Mail } from 'lucide-react';
import type { FundingTerms } from '../../lib/estimate';

/**
 * A person, not a form: One Source's contact (set in the console) with a
 * "Book a call" link. Nothing renders until the console has a name.
 */
export function ContactCard({ contact, tone = 'app', onBook, heading = 'Prefer to talk it through?', message }: {
  contact: FundingTerms['contact'] | undefined;
  tone?: 'app' | 'web';
  onBook?: () => void;
  heading?: string;
  /** Instead of the prospect's line ("…whether it's right for you"). */
  message?: string;
}) {
  if (!contact?.name) return null;
  const initials = contact.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const first = contact.name.split(/\s+/)[0];
  return (
    <div className="card p-5">
      <p className="text-sm font-semibold text-slate-900">{heading}</p>
      <div className="flex items-center gap-3 mt-3">
        <span className={`w-11 h-11 rounded-full flex items-center justify-center text-white font-semibold flex-shrink-0 ${tone === 'web' ? 'bg-os-navy' : 'bg-brand-600'}`} aria-hidden>
          {initials}
        </span>
        <div className="min-w-0">
          <p className="font-medium text-slate-900">{contact.name}</p>
          {contact.title && <p className="text-sm text-slate-500">{contact.title}, One Source Funding</p>}
        </div>
      </div>
      <p className="text-sm text-slate-600 mt-3">
        {message ?? `Talk to ${first} directly — what it would cost on your invoices, how fast, and whether it’s right for you.`}
      </p>
      <div className="mt-4 flex flex-col gap-2">
        {contact.booking_url && (
          <a href={contact.booking_url} target="_blank" rel="noopener noreferrer" onClick={onBook}
             className={`${tone === 'web' ? 'btn-os' : 'btn-primary'} justify-center`}>
            <CalendarClock className="w-4 h-4" /> {message ? 'Book a call' : `Book a call with ${first}`}
          </a>
        )}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {contact.phone && (
            <a href={`tel:${contact.phone.replace(/[^0-9+]/g, '')}`} className="text-link hover:text-link-hover inline-flex items-center gap-1.5">
              <Phone className="w-3.5 h-3.5" /> {contact.phone}
            </a>
          )}
          {contact.email && (
            <a href={`mailto:${contact.email}`} className="text-link hover:text-link-hover inline-flex items-center gap-1.5">
              <Mail className="w-3.5 h-3.5" /> {contact.email}
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
