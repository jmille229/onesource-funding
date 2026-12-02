import { Router } from 'express';
import { writePool } from '../../lib/db.js';
import { env } from '../../lib/env.js';
import { asyncHandler } from '../../middleware/index.js';
import { checkUnsubscribeToken } from '../../lib/client-emails.js';

/**
 * The unsubscribe link at the foot of client emails. No sign-in: the link is
 * signed for one person and one kind of email. Opening it shows a button
 * (mail scanners open links, and shouldn't unsubscribe anyone); the button, or
 * a mail app's one-click unsubscribe (RFC 8058), posts back here.
 */
export const emailRouter = Router();

const WHAT = { summary: 'the invoice summary emails', funding: 'funding update emails' } as const;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:#f8fafc;color:#0f172a}
main{max-width:28rem;margin:12vh auto;padding:2rem;background:#fff;border:1px solid #e2e8f0;border-radius:12px}
h1{font-size:1.25rem;margin:0 0 .5rem}p{color:#475569}button{font:inherit;background:#193557;color:#fff;border:0;border-radius:8px;padding:.6rem 1.1rem;cursor:pointer}
a{color:#1d63c9}</style></head><body><main>${body}</main></body></html>`;

// The API's default policy forbids forms and styles; this page needs exactly those.
const CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function read(q: Record<string, unknown>) {
  const u = String(q['u'] ?? ''), k = String(q['k'] ?? ''), t = String(q['t'] ?? '');
  const ok = /^[0-9a-f-]{36}$/i.test(u) && checkUnsubscribeToken(u, k, t);
  return ok ? { u, k: k as keyof typeof WHAT } : null;
}

emailRouter.get('/unsubscribe', (req, res) => {
  const v = read(req.query);
  res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP }).type('html');
  if (!v) { res.status(400).send(page('Link not valid', '<h1>That link isn’t valid</h1><p>Change your email settings in the app, under Your account.</p>')); return; }
  res.send(page('Unsubscribe', `<h1>Stop ${WHAT[v.k]}?</h1><p>You can turn them back on any time under Your account.</p>
<form method="post"><button type="submit">Unsubscribe</button></form>`));
});

emailRouter.post('/unsubscribe', asyncHandler(async (req, res) => {
  const v = read(req.query);
  res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP }).type('html');
  if (!v) { res.status(400).send(page('Link not valid', '<h1>That link isn’t valid</h1>')); return; }
  await writePool.query('SELECT email_unsubscribe($1, $2)', [v.u, v.k]);
  res.send(page('Unsubscribed', `<h1>Done</h1><p>You won’t get ${WHAT[v.k]} any more.</p>
<p><a href="${esc(env.APP_URL)}/account#email">Email settings</a></p>`));
}));
