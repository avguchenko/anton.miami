// /partner: a private page for one reader, behind a codeword checked here on the server.
//
//  GET  /partner  -> plan if the signed cookie is valid, otherwise the codeword form
//  POST /partner  -> check codeword (constant time, rate limited per IP), set cookie, show plan
//
// Secrets: PARTNER_CODEWORD, PARTNER_COOKIE_KEY. Binding: PARTNER (KV) holding the
// rendered plan under PLAN_KEY and the per-IP attempt counters. The plan's text is
// never in this repo or in ./public; scripts/partner-upload.mjs puts it into KV.

export const PATH = '/partner';
export const PLAN_KEY = 'plan:html';
const COOKIE = 'am_partner';
const COOKIE_DAYS = 30;
const MAX_ATTEMPTS = 5;
const WINDOW_SECONDS = 15 * 60;

const enc = new TextEncoder();

export function isPartnerPath(pathname) {
  return pathname === PATH || pathname.startsWith(PATH + '/');
}

export async function handlePartner(request, env) {
  const url = new URL(request.url);
  if (!env.PARTNER || !env.PARTNER_CODEWORD || !env.PARTNER_COOKIE_KEY) {
    return page(503, 'Unavailable', '<p class="note">This page is not set up yet.</p>');
  }
  if (url.pathname !== PATH) return redirect(PATH);

  if (request.method === 'GET' || request.method === 'HEAD') {
    if (await hasValidCookie(request, env)) return showPlan(env);
    return form(200);
  }
  if (request.method !== 'POST') {
    const res = page(405, 'Not allowed', '');
    res.headers.set('Allow', 'GET, HEAD, POST');
    return res;
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limitKey = `rl:${await hex(await sha256(ip))}`;
  const attempts = await readAttempts(env, limitKey);
  if (attempts.count >= MAX_ATTEMPTS) {
    const res = form(429, 'Too many tries. Wait a few minutes and try again.');
    res.headers.set('Retry-After', String(Math.max(1, attempts.resetAt - now())));
    return res;
  }

  let given = '';
  try {
    const body = await request.formData();
    given = String(body.get('codeword') ?? '');
  } catch {
    given = '';
  }

  if (!(await constantTimeEqual(given.trim(), String(env.PARTNER_CODEWORD)))) {
    await writeAttempts(env, limitKey, attempts);
    return form(401, 'That codeword didn’t match.');
  }

  await env.PARTNER.delete(limitKey);
  const res = await showPlan(env);
  res.headers.append('Set-Cookie', await makeCookie(env, url));
  return res;
}

async function showPlan(env) {
  const html = await env.PARTNER.get(PLAN_KEY);
  if (!html) return page(503, 'Unavailable', '<p class="note">The plan hasn’t been uploaded yet.</p>');
  return page(200, titleFrom(html), html, 'plan');
}

function titleFrom(html) {
  const m = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
  return m ? m[1].replace(/<[^>]+>/g, '').trim() : 'Plan';
}

// ---- cookie: "<expiry unix seconds>.<base64url HMAC-SHA256(expiry)>" ----

async function hmacKey(env, usage) {
  return crypto.subtle.importKey('raw', enc.encode(String(env.PARTNER_COOKIE_KEY)),
    { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

async function makeCookie(env, url) {
  const exp = String(now() + COOKIE_DAYS * 86400);
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env, 'sign'), enc.encode(`partner:${exp}`));
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${exp}.${b64url(sig)}; Path=${PATH}; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; SameSite=Lax${secure}`;
}

async function hasValidCookie(request, env) {
  const raw = readCookie(request, COOKIE);
  const m = raw && raw.match(/^(\d{1,12})\.([A-Za-z0-9_-]{43})$/);
  if (!m || Number(m[1]) <= now()) return false;
  let sig;
  try {
    sig = fromB64url(m[2]);
  } catch {
    return false;
  }
  // subtle.verify compares the MAC in constant time
  return crypto.subtle.verify('HMAC', await hmacKey(env, 'verify'), sig, enc.encode(`partner:${m[1]}`));
}

function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

// ---- codeword comparison ----

// Hash both sides so the comparison is over fixed-length values whatever was typed,
// then compare every byte without an early exit.
export async function constantTimeEqual(a, b) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---- rate limit (KV, per hashed IP, fixed 15-minute window) ----

async function readAttempts(env, key) {
  const v = await env.PARTNER.get(key, 'json');
  if (v && v.resetAt > now()) return v;
  return { count: 0, resetAt: now() + WINDOW_SECONDS };
}

async function writeAttempts(env, key, { count, resetAt }) {
  const ttl = Math.max(60, resetAt - now()); // KV minimum TTL is 60 s
  await env.PARTNER.put(key, JSON.stringify({ count: count + 1, resetAt }), { expirationTtl: ttl });
}

// ---- helpers ----

const now = () => Math.floor(Date.now() / 1000);

async function sha256(s) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

const hex = (bytes) => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');

function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

function redirect(to) {
  const res = new Response(null, { status: 308, headers: { Location: to } });
  privateHeaders(res.headers);
  return res;
}

function form(status, error = '') {
  const msg = error ? `<p class="error" role="alert">${error}</p>` : '';
  return page(status, 'Private', `
<main class="gate">
  <p class="eyebrow">anton.miami</p>
  <h1>Private page</h1>
  <form method="post" action="${PATH}">
    <label for="codeword">Codeword</label>
    <input id="codeword" name="codeword" type="password" autocomplete="current-password"
      autocapitalize="none" spellcheck="false" required autofocus>
    <button type="submit">Open</button>
    ${msg}
  </form>
</main>`);
}

function privateHeaders(h) {
  h.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  h.set('Cache-Control', 'private, no-store');
  h.set('Referrer-Policy', 'no-referrer');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Vary', 'Cookie');
}

function page(status, title, body, kind = 'gate') {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#080d24">
<title>${escapeHtml(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bodoni+Moda:ital,opsz,wght@0,6..96,400..600;1,6..96,400..600&family=IBM+Plex+Mono:wght@300;400&display=swap" rel="stylesheet">
<style>${CSS}</style>
</head>
<body class="${kind}">
${kind === 'plan' ? `<main class="plan"><article>${body}</article></main>` : body}
</body>
</html>`;
  const res = new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  privateHeaders(res.headers);
  res.headers.set('Content-Security-Policy', [
    "default-src 'none'",
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; '));
  return res;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const CSS = `
:root {
  --night: #080d24; --abyss: #040b16; --ink: #eef2f4; --ink-dim: rgba(238,242,244,.62);
  --rule: rgba(238,242,244,.14); --dawn: #f08a6c; --foam: #8fe6df; --glow: #ffd9ae;
  --display: "Bodoni Moda", Didot, "Bodoni MT", "Iowan Old Style", Georgia, serif;
  --text: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
  --mono: "IBM Plex Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  color-scheme: dark;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; min-height: 100vh; color: var(--ink); font: 18px/1.62 var(--text);
  background: radial-gradient(120% 80% at 50% -10%, #1a1f45 0%, var(--night) 45%, var(--abyss) 100%) fixed;
}
.eyebrow { font: 300 12px/1 var(--mono); letter-spacing: .22em; text-transform: uppercase; color: var(--foam); margin: 0 0 18px; }
.gate { max-width: 360px; margin: 0 auto; padding: 18vh 24px 48px; }
.gate h1 { font: italic 500 40px/1.1 var(--display); margin: 0 0 32px; }
.gate label { display: block; font: 300 12px/1 var(--mono); letter-spacing: .14em; text-transform: uppercase; color: var(--ink-dim); margin-bottom: 10px; }
.gate input {
  width: 100%; padding: 14px 16px; font: 400 16px/1.2 var(--mono); color: var(--ink);
  background: rgba(4,11,22,.6); border: 1px solid var(--rule); border-radius: 2px; outline: none;
}
.gate input:focus { border-color: var(--foam); }
.gate button {
  margin-top: 16px; width: 100%; padding: 14px 16px; cursor: pointer;
  font: 400 13px/1 var(--mono); letter-spacing: .18em; text-transform: uppercase;
  color: var(--abyss); background: var(--glow); border: 0; border-radius: 2px;
}
.gate button:hover, .gate button:focus-visible { background: var(--dawn); }
.error { color: var(--dawn); font: 400 14px/1.4 var(--mono); margin: 18px 0 0; }
.note { max-width: 520px; margin: 20vh auto; padding: 0 24px; color: var(--ink-dim); font-family: var(--mono); }

.plan { max-width: 760px; margin: 0 auto; padding: 72px 24px 96px; }
.plan h1 { font: italic 500 clamp(34px, 6vw, 54px)/1.08 var(--display); margin: 0 0 12px; }
.plan h1 + p { font: 300 13px/1.5 var(--mono); letter-spacing: .06em; color: var(--ink-dim); margin: 0 0 48px; }
.plan h2 {
  font: 500 clamp(24px, 3.6vw, 30px)/1.2 var(--display); margin: 56px 0 16px;
  padding-top: 20px; border-top: 1px solid var(--rule);
}
.plan h3 { font: 600 20px/1.3 var(--display); margin: 32px 0 8px; }
.plan p, .plan li { color: rgba(238,242,244,.9); }
.plan strong { color: var(--ink); font-weight: 600; }
.plan a { color: var(--foam); }
.plan ul, .plan ol { padding-left: 1.3em; }
.plan li { margin: 6px 0; }
.plan li::marker { color: var(--dawn); }
.plan blockquote { margin: 24px 0; padding: 4px 0 4px 20px; border-left: 2px solid var(--dawn); color: var(--ink-dim); }
.plan hr { border: 0; border-top: 1px solid var(--rule); margin: 48px 0; }
.plan code { font: 400 .88em var(--mono); }
.table-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 20px 0 28px; border: 1px solid var(--rule); }
.plan table { border-collapse: collapse; width: 100%; min-width: 560px; font: 400 14px/1.45 var(--mono); }
.plan th, .plan td { padding: 10px 14px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--rule); }
.plan th { font-weight: 400; font-size: 12px; letter-spacing: .08em; text-transform: uppercase; color: var(--foam); background: rgba(4,11,22,.5); }
.plan tr:last-child td { border-bottom: 0; }
.plan td:first-child { color: var(--ink); }

@media (max-width: 520px) {
  body { font-size: 17px; }
  .plan { padding: 48px 18px 72px; }
}

@media print {
  @page { margin: 18mm 16mm; }
  :root { color-scheme: light; }
  body { background: #fff; color: #111; font-size: 11pt; line-height: 1.5; }
  .plan { max-width: none; padding: 0; }
  .plan h1, .plan h2, .plan h3, .plan strong, .plan td:first-child { color: #000; }
  .plan p, .plan li, .plan h1 + p, .plan blockquote { color: #222; }
  .plan h2 { border-top-color: #ccc; break-after: avoid; page-break-after: avoid; }
  .plan h3 { break-after: avoid; page-break-after: avoid; }
  .plan li::marker { color: #000; }
  .plan a { color: #000; text-decoration: none; }
  .table-scroll { overflow: visible; border-color: #bbb; break-inside: avoid; page-break-inside: avoid; }
  .plan table { min-width: 0; font-size: 9pt; }
  .plan th { color: #000; background: #f2f2f2; }
  .plan th, .plan td { border-bottom-color: #ddd; }
}
`;
