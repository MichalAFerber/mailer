// POST /removed/:product: the gates, what crosses the REMOVALS binding, and what must not go anywhere.
// Turnstile and the binding are stubs. Any other outbound fetch fails the test, Forward Email's included.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';

const SITE = 'https://capturewizard.example';
const IP = '203.0.113.7';
const VALID = { answer: 'other', comment: 'A made-up comment.', turnstileToken: 'made-up-token' };

let siteverify;   // each form sent to Turnstile
let added;        // each answer that crossed the binding
let logged;
let turnstileSays;
let bindingSays;
const real = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };

beforeEach(() => {
  siteverify = [];
  added = [];
  logged = [];
  turnstileSays = { success: true };
  bindingSays = () => ({ saved: true });
  for (const level of ['log', 'warn', 'error']) console[level] = (...args) => logged.push(args.map(String).join(' '));
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') throw new Error('unexpected fetch: ' + url);
    siteverify.push(Object.fromEntries(init.body));
    return new Response(JSON.stringify(turnstileSays));
  };
});
afterEach(() => {
  globalThis.fetch = real.fetch;
  for (const level of ['log', 'warn', 'error']) console[level] = real[level];
});

const record = { name: 'Made Up', domain: 'capturewizard.example', from_addr: 'a@example.com', contact_to: 'b@example.com', allowed_origins: [SITE], turnstile_ref: 'WIDGET' };
const makeEnv = (over = {}) => ({
  PRODUCTS: { get: async (key) => (/^product:(capturewizard|copywizard|bookmarkwizard|resizewizard|mykk|tgwab)$/.test(key) ? record : null) },
  TURNSTILE_SECRET: 'shared-widget',
  WIDGET: 'own-widget',
  REMOVALS: { add: async (answer) => { added.push(answer); return bindingSays(); } },
  ...over,
});
async function post(body, { slug = 'capturewizard', origin = SITE, method = 'POST', env = makeEnv() } = {}) {
  const res = await worker.fetch(new Request(`https://mailer.example/removed/${slug}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': IP, 'User-Agent': 'MadeUpBrowser/1.0', ...(origin ? { Origin: origin } : {}) },
    body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  }), env);
  return { status: res.status, body: await res.json().catch(() => null), cors: res.headers.get('Access-Control-Allow-Origin') };
}

test('an answer crosses the binding as the product, the code, and the comment, and nothing else', async () => {
  const res = await post({ ...VALID, email: 'person@example.com', license: 'MADE-UP-KEY', version: '9.9.9', product: 'mykk' });
  assert.deepEqual(res, { status: 200, body: { saved: true }, cors: SITE });
  assert.deepEqual(added, [{ product: 'capturewizard', answer: 'other', comment: VALID.comment }]);
  assert.deepEqual(logged, []);
});

test('the IP address and the browser go nowhere: not to Turnstile, not over the binding, not to a log line, whether it is saved or fails', async () => {
  await post(VALID);
  bindingSays = () => { throw new TypeError(`could not write ${VALID.comment} from ${IP}`); };
  await post(VALID);
  assert.deepEqual(siteverify, [{ secret: 'own-widget', response: VALID.turnstileToken }, { secret: 'own-widget', response: VALID.turnstileToken }]);
  const out = JSON.stringify([siteverify, added, logged]);
  assert.ok(!out.includes(IP) && !out.includes('MadeUpBrowser'), out);
  assert.deepEqual(logged, ['removal answer not saved: TypeError']);
});

test('each of the five sites may ask, and no other product, registered or not', async () => {
  for (const slug of ['capturewizard', 'copywizard', 'bookmarkwizard', 'resizewizard', 'mykk']) {
    assert.equal((await post(VALID, { slug })).status, 200, slug);
  }
  assert.deepEqual(added.map((a) => a.product), ['capturewizard', 'copywizard', 'bookmarkwizard', 'resizewizard', 'mykk']);
  for (const slug of ['tgwab', 'nope']) {
    const res = await post(VALID, { slug });
    assert.equal(res.status, 404, slug);
    assert.equal(res.body.code, 'unknown_product');
  }
  assert.equal(added.length, 5);
});

test('a refused origin, or none, is origin_denied before Turnstile is asked', async () => {
  for (const origin of ['https://evil.example', null]) {
    const res = await post(VALID, { origin });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'origin_denied');
    assert.equal(res.cors, null);
  }
  assert.equal(siteverify.length, 0);
  assert.equal(added.length, 0);
});

test('a body that is not an answer is bad_payload before Turnstile is asked; 500 characters and none at all are fine', async () => {
  for (const bad of ['not json', 'null', '[]', {}, { ...VALID, answer: 'Something else' }, { ...VALID, answer: undefined }, { ...VALID, comment: 'x'.repeat(501) }, { ...VALID, comment: { a: 1 } }]) {
    const res = await post(bad);
    assert.equal(res.status, 400, JSON.stringify(bad).slice(0, 60));
    assert.equal(res.body.code, 'bad_payload');
  }
  assert.equal(siteverify.length, 0);
  assert.equal((await post({ ...VALID, comment: 'x'.repeat(500) })).status, 200);
  assert.equal((await post({ ...VALID, comment: undefined })).status, 200);
  assert.deepEqual(added.map((a) => a.comment.length), [500, 0]);
});

test('no token, a refused token, and a widget with no secret are turnstile_failed, and nothing is kept', async () => {
  assert.equal((await post({ ...VALID, turnstileToken: undefined })).body.code, 'turnstile_failed');
  assert.equal((await post(VALID, { env: makeEnv({ WIDGET: undefined }) })).body.code, 'turnstile_failed');
  assert.equal(siteverify.length, 0);
  turnstileSays = { success: false };
  const res = await post(VALID);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'turnstile_failed');
  assert.equal(siteverify.length, 1);
  assert.equal(added.length, 0);
});

test('only { saved: true } is an answer kept: a full day, an odd answer, a throw, and no binding are all not_saved', async () => {
  for (const says of [() => ({ saved: false }), () => undefined, () => ({ saved: 'yes' }), () => { throw new Error('down'); }]) {
    bindingSays = says;
    const res = await post(VALID);
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'not_saved');
    assert.equal(res.cors, SITE, 'the page must be able to read the refusal');
  }
  assert.equal((await post(VALID, { env: makeEnv({ REMOVALS: undefined }) })).status, 503);
});

test('the preflight answers an allowed origin and refuses the rest; GET is not found', async () => {
  const ok = await post(null, { method: 'OPTIONS' });
  assert.equal(ok.status, 204);
  assert.equal(ok.cors, SITE);
  assert.equal((await post(null, { method: 'OPTIONS', origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(null, { method: 'OPTIONS', slug: 'tgwab' })).status, 403);
  assert.equal((await post(null, { method: 'GET' })).status, 404);
});

test('wrangler.toml binds REMOVALS to one entrypoint, and leaves the automatic request logs, which hold IP addresses, off', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8').replace(/^\s*#.*$/gm, '');
  assert.match(toml, /\[\[services\]\]\s+binding = "REMOVALS"\s+service = "tgwab-admin"\s+entrypoint = "RemovalAnswers"/);
  assert.match(toml, /\[observability\.logs\]\s+invocation_logs = false/);
});
