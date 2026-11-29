import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.HTMLRewriter ??= class { on() { return this; } transform(r) { return r; } };
const { default: worker } = await import('../src/worker.js');
const { constantTimeEqual, PLAN_KEY } = await import('../src/partner.js');

const PLAN = '<h1>Test plan</h1><p>secret-sentence-xyz</p>';

function kv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(k, type) { const v = store.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
  };
}

function env(over = {}) {
  return {
    VARIANTS: 'dawn,chart', WEIGHTS: '1,1', EXPERIMENT: 'e', POSTHOG_REGION: 'us',
    ASSETS: { fetch: async () => new Response('asset', { status: 404 }) },
    PARTNER: kv({ [PLAN_KEY]: PLAN }),
    PARTNER_CODEWORD: 'tide-line',
    PARTNER_COOKIE_KEY: 'k'.repeat(32),
    ...over,
  };
}

const get = (e, headers = {}, path = '/partner') =>
  worker.fetch(new Request('https://anton.miami' + path, { headers }), e);
const post = (e, codeword, ip = '203.0.113.7') =>
  worker.fetch(new Request('https://anton.miami/partner', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip },
    body: new URLSearchParams({ codeword }),
  }), e);
const cookieOf = (res) => res.headers.getSetCookie().find(c => c.startsWith('am_partner='));

test('without a cookie only the form is shown', async () => {
  const res = await get(env());
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.match(body, /name="codeword"/);
  assert.doesNotMatch(body, /secret-sentence-xyz/);
});

test('private headers on every response', async () => {
  for (const res of [await get(env()), await post(env(), 'nope'), await post(env(), 'tide-line')]) {
    assert.match(res.headers.get('X-Robots-Tag'), /noindex/);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  }
});

test('wrong codeword gets 401 and the form', async () => {
  const res = await post(env(), 'wrong');
  const body = await res.text();
  assert.equal(res.status, 401);
  assert.match(body, /name="codeword"/);
  assert.doesNotMatch(body, /secret-sentence-xyz/);
  assert.equal(cookieOf(res), undefined);
});

test('right codeword shows the plan and sets a scoped, signed cookie', async () => {
  const res = await post(env(), 'tide-line');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /secret-sentence-xyz/);
  const c = cookieOf(res);
  assert.match(c, /^am_partner=\d+\.[A-Za-z0-9_-]{43};/);
  for (const attr of ['Path=/partner', 'Max-Age=2592000', 'HttpOnly', 'SameSite=Lax', 'Secure']) {
    assert.ok(c.includes(attr), `${attr} missing in ${c}`);
  }
});

test('valid cookie shows the plan on GET', async () => {
  const e = env();
  const c = cookieOf(await post(e, 'tide-line')).split(';')[0];
  const res = await get(e, { Cookie: c });
  assert.match(await res.text(), /secret-sentence-xyz/);
});

test('forged, tampered, expired or wrong-key cookies are rejected', async () => {
  const e = env();
  const real = cookieOf(await post(e, 'tide-line')).split(';')[0].slice('am_partner='.length);
  const [exp, sig] = real.split('.');
  const flip = sig.slice(0, -1) + (sig.at(-1) === 'A' ? 'B' : 'A');
  const forged = [
    'yes', '1', `${exp}.${'A'.repeat(43)}`, `${exp}.${flip}`, `${Number(exp) + 999}.${sig}`, `100.${sig}`,
  ];
  for (const v of forged) {
    const body = await (await get(e, { Cookie: `am_partner=${v}` })).text();
    assert.doesNotMatch(body, /secret-sentence-xyz/, v);
    assert.match(body, /name="codeword"/, v);
  }
  const other = await get(env({ PARTNER_COOKIE_KEY: 'x'.repeat(32) }), { Cookie: `am_partner=${real}` });
  assert.doesNotMatch(await other.text(), /secret-sentence-xyz/);
});

test('rate limit: 5 wrong tries per IP, then 429 even for the right codeword', async () => {
  const e = env();
  for (let i = 0; i < 5; i++) assert.equal((await post(e, 'wrong')).status, 401);
  const blocked = await post(e, 'tide-line');
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
  assert.doesNotMatch(await blocked.text(), /secret-sentence-xyz/);
  assert.equal((await post(e, 'tide-line', '198.51.100.9')).status, 200, 'other IPs unaffected');
});

test('success clears the attempt counter', async () => {
  const e = env();
  for (let i = 0; i < 3; i++) await post(e, 'wrong');
  assert.equal((await post(e, 'tide-line')).status, 200);
  assert.equal([...e.PARTNER.store.keys()].filter(k => k.startsWith('rl:')).length, 0);
});

test('IPs are stored hashed, not in the clear', async () => {
  const e = env();
  await post(e, 'wrong');
  assert.ok(![...e.PARTNER.store.keys()].some(k => k.includes('203.0.113.7')));
});

test('missing secrets or KV fail closed', async () => {
  for (const over of [{ PARTNER_CODEWORD: undefined }, { PARTNER_COOKIE_KEY: undefined }, { PARTNER: undefined }]) {
    const res = await post(env(over), 'tide-line');
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /secret-sentence-xyz/);
  }
});

test('/partner/ and subpaths redirect to /partner; other methods 405', async () => {
  for (const p of ['/partner/', '/partner/x']) {
    const res = await get(env(), {}, p);
    assert.equal(res.status, 308);
    assert.equal(res.headers.get('Location'), '/partner');
  }
  const put = await worker.fetch(new Request('https://anton.miami/partner', { method: 'PUT' }), env());
  assert.equal(put.status, 405);
});

test('/partnership is not captured by the partner route', async () => {
  assert.equal((await get(env(), {}, '/partnership')).status, 404);
});

test('constantTimeEqual', async () => {
  assert.equal(await constantTimeEqual('a', 'a'), true);
  assert.equal(await constantTimeEqual('a', 'b'), false);
  assert.equal(await constantTimeEqual('', 'a'), false);
});
