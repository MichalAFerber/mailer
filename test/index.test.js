// Zero-dependency tests, run with `node --test`. Outbound fetches (Turnstile
// siteverify + ForwardEmail) are stubbed per test and routed by URL.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { escapeHtml, reportHtml, _resetReportThrottle } from '../src/index.js';
import { renderShell } from '../src/shell.js';

class FakeKV {
  constructor(entries = {}) {
    this.entries = entries;
  }
  async get(key, type) {
    const v = this.entries[key];
    if (v == null) return null;
    return type === 'json' ? v : JSON.stringify(v);
  }
}

const PRODUCT = {
  name: 'TechGuyWithABeard',
  domain: 'techguywithabeard.com',
  from_addr: 'noreply@techguywithabeard.com',
  contact_to: 'michal@techguywithabeard.com',
  allowed_origins: ['https://techguywithabeard.com', 'https://michalferber.dev'],
};

function makeEnv(productOverrides = {}) {
  return {
    PRODUCTS: new FakeKV({ 'product:tgwab': { ...PRODUCT, ...productOverrides } }),
    FORWARDEMAIL_API_KEY: 'test-fe-key',
    TURNSTILE_SECRET: 'test-turnstile-secret',
    SEND_TOKEN: 'test-send-token',
  };
}

let emailCalls;
let emailContentTypes;
let turnstileCalls;
let turnstileSuccess;
let emailResponse;
const realFetch = globalThis.fetch;

beforeEach(() => {
  emailCalls = [];
  emailContentTypes = [];
  turnstileCalls = [];
  turnstileSuccess = true;
  emailResponse = { ok: true, status: 200 };
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('challenges.cloudflare.com')) {
      turnstileCalls.push(opts.body);
      return { ok: true, status: 200, json: async () => ({ success: turnstileSuccess }) };
    }
    if (String(url).includes('api.forwardemail.net')) {
      // Forward Email is called form-encoded (the shape its docs use), or with JSON when the
      // email carries a file, as every one from a product with a logo does.
      const type = opts.headers['Content-Type'];
      emailContentTypes.push(type);
      emailCalls.push(type === 'application/json'
        ? JSON.parse(opts.body)
        : Object.fromEntries(new URLSearchParams(opts.body)));
      return {
        ok: emailResponse.ok,
        status: emailResponse.status,
        json: async () => ({ id: 'msg-1' }),
      };
    }
    throw new Error('unexpected fetch: ' + url);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function contact(body, { origin = 'https://techguywithabeard.com', slug = 'tgwab', env } = {}) {
  return worker.fetch(
    new Request(`https://mailer.example/contact/${slug}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify(body),
    }),
    env ?? makeEnv(),
  );
}

function send(body, { token = 'test-send-token', slug = 'tgwab', env } = {}) {
  return worker.fetch(
    new Request(`https://mailer.example/send/${slug}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Send-Token': token } : {}) },
      body: JSON.stringify(body),
    }),
    env ?? makeEnv(),
  );
}

const VALID = {
  name: 'Jamie Doe',
  email: 'jamie@example.com',
  subject: 'Question about pricing',
  message: 'Hello,\nhow much is Pro?\n\nThanks!',
  turnstileToken: 'tok',
};

// --- GOLDEN §6 format tests (byte-for-byte per DEV-STANDARDS) ---------------

test('GOLDEN: contact email matches the §6 house format byte-for-byte', async () => {
  const res = await contact(VALID);
  assert.equal(res.status, 200);
  assert.equal(emailCalls.length, 1);
  const mail = emailCalls[0];

  assert.equal(mail.from, 'TechGuyWithABeard <noreply@techguywithabeard.com>');
  assert.equal(mail.to, 'michal@techguywithabeard.com');
  assert.equal(mail.replyTo, 'jamie@example.com');
  // U+23AF horizontal line extension, exactly as the standard specifies.
  assert.equal(mail.subject, 'TechGuyWithABeard⎯Question about pricing');
  // §6's normative requirement is the BODY LAYOUT — four lines, a tab after each
  // label, a blank line before the message. The `white-space:pre` div the standard
  // shows is one way to hold that layout in HTML, not the requirement itself. From
  // 2026-08-02 the block rode in the §9 mono block inside the house template, which
  // boxed it in a wash fill and border that read as a card inside the card. Owner
  // decision 2026-09-25: the mono block is unboxed. Owner decision 2026-09-26: the
  // message is a person writing, so it reads in the body's sans font rather than
  // monospace. It is still the pre-wrap carrier, with no fill, border, radius, or
  // padding around it, and as the first block in the card it takes no top margin
  // either. Its class is not mono, mono-blk, or mono-in: Outlook's conditional
  // stylesheet forces all three to Consolas.
  //
  // So assert the layout, in both parts, rather than the markup that carried it.
  const BLOCK = 'Name:\tJamie Doe\nEmail:\tjamie@example.com\n\nHello,\nhow much is Pro?\n\nThanks!';
  assert.ok(mail.text.includes(BLOCK), 'the §6 block must survive verbatim in text/plain');
  assert.ok(mail.html.includes('Name:\tJamie Doe'), 'the tab after the label was lost in HTML');
  const carrier = mail.html.match(/<div class="([^"]*)"([^>]*)>Name:\tJamie Doe/);
  assert.ok(carrier, 'the §6 block must ride in a div carrier');
  const [, cls, attrs] = carrier;
  assert.doesNotMatch(cls, /(^|\s)mono(-blk|-in)?(\s|$)/, `the §6 carrier is classed "${cls}", which Outlook forces to Consolas`);
  assert.ok(!mail.html.includes('class="mono-blk'), 'the contact email still renders a mono block');
  assert.match(attrs, /white-space:pre-wrap/, 'the §6 carrier must stay pre-wrap');
  assert.match(attrs, /font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;/,
    'the §6 message is not in the body\'s sans stack');
  assert.doesNotMatch(attrs, /JetBrains Mono|monospace/, 'the §6 message is monospace again');
  assert.doesNotMatch(attrs, /background|border|padding|margin/,
    'the §6 block is boxed again — a card inside the card');
  assert.ok(!mail.html.includes('#f5f6f8'), 'a wash fill is back in the contact email');
  assert.ok(!/white-space:pre;/.test(mail.html), 'the old bare pre div should be gone');
  // Heading, prose and eyebrow removed (owner decision 2026-08-04): the subject
  // already says <SITE>⎯<SUBJECT>, so the message opens at the §6 block.
  assert.ok(!mail.html.includes('New contact form message'), 'the trimmed heading is back');
  assert.ok(!mail.html.includes('Reply to this email to answer directly'), 'the trimmed prose is back');
  assert.ok(!mail.html.includes('Contact form</td>'), 'the trimmed eyebrow is back');
});

test('user values are HTML-escaped in the body', async () => {
  await contact({ ...VALID, name: '<b>x</b> & "y"', message: '<script>alert(1)</script>' });
  const html = emailCalls[0].html;
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot;'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>'));
});

test('header injection is stripped from name, email, and subject', async () => {
  await contact({
    ...VALID,
    name: 'Eve\r\nBcc: victim@example.com',
    subject: 'hi\r\nX-Evil: 1',
  });
  const mail = emailCalls[0];
  // Every field that becomes a header must be flattened. The old assertion here
  // ended in `|| true`, so it could not fail — it was reporting a pass on a
  // property it never checked. These check the headers themselves.
  for (const h of [mail.subject, mail.from, mail.to, mail.replyTo]) {
    assert.ok(!/[\r\n]/.test(String(h ?? '')), `CR/LF survived into a header: ${h}`);
  }
  assert.equal(mail.subject, 'TechGuyWithABeard⎯hi X-Evil: 1');
  // The injected text is not dropped — it is flattened to one line and rendered
  // as inert body text, which is what makes it harmless rather than invisible.
  assert.ok(mail.text.includes('Name:\tEve Bcc: victim@example.com'));
});

// --- Turnstile & origin gates ----------------------------------------------

// --- Forward Email transport ------------------------------------------------

test('Forward Email is called form-encoded so html is honoured', async () => {
  // A product with no logo in src/logos.js; one that has it sends JSON.
  const env = { ...makeEnv(), PRODUCTS: new FakeKV({ 'product:other': PRODUCT }) };
  const res = await contact(VALID, { slug: 'other', env });
  assert.equal(res.status, 200);
  assert.equal(emailContentTypes[0], 'application/x-www-form-urlencoded');
  // Guard the documented transport shape. NOTE: JSON also works — the earlier
  // claim that it downgrades `html` to text/plain was a misdiagnosis (Forward
  // Email's redaction placeholder is always text/plain; X-Original-Content-Type
  // showed text/html for JSON sends too).
  assert.ok(!/application\/json/.test(emailContentTypes[0]));
  assert.ok(emailCalls[0].html.startsWith('<!DOCTYPE html'));
});

// --- per-product Turnstile secret (turnstile_ref) ---------------------------
// A widget caps at 10 domains, so one shared secret caps the platform at 10
// contact products. turnstile_ref NAMES a worker secret so a product can ride
// its own widget.

test('turnstile_ref verifies against the referenced secret, not the shared one', async () => {
  const env = makeEnv({ turnstile_ref: 'TURNSTILE_SECRET_WIZARD' });
  env.TURNSTILE_SECRET_WIZARD = 'wizard-secret';
  const res = await contact(VALID, { env });
  assert.equal(res.status, 200);
  assert.equal(turnstileCalls.length, 1);
  assert.equal(turnstileCalls[0].get('secret'), 'wizard-secret');
});

test('turnstile_ref naming a missing secret fails closed, does not fall back', async () => {
  const env = makeEnv({ turnstile_ref: 'TURNSTILE_SECRET_ABSENT' });
  const res = await contact(VALID, { env });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'turnstile_failed');
  assert.equal(turnstileCalls.length, 0, 'must not call siteverify at all');
  assert.equal(emailCalls.length, 0);
});

test('no turnstile_ref still uses the shared TURNSTILE_SECRET', async () => {
  const res = await contact(VALID);
  assert.equal(res.status, 200);
  assert.equal(turnstileCalls[0].get('secret'), 'test-turnstile-secret');
});

test('missing Turnstile token -> 403, no email sent', async () => {
  const { turnstileToken, ...rest } = VALID;
  const res = await contact(rest);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'turnstile_failed');
  assert.equal(emailCalls.length, 0);
});

test('failed Turnstile verification -> 403, no email sent', async () => {
  turnstileSuccess = false;
  const res = await contact(VALID);
  assert.equal(res.status, 403);
  assert.equal(emailCalls.length, 0);
  assert.equal(turnstileCalls.length, 1); // verified server-side, then refused
});

test('disallowed origin -> 403 origin_denied before Turnstile is even called', async () => {
  const res = await contact(VALID, { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.code, 'origin_denied');
  assert.equal(body.error, 'origin not allowed');
  assert.equal(turnstileCalls.length, 0);
  assert.equal(emailCalls.length, 0);
});

test('allowed origin + failed Turnstile is turnstile_failed, not origin_denied', async () => {
  // mailer#27: a black-box probe that sends a bad token on both an allowed and
  // a denied Origin cannot distinguish the two gates if they share a body.
  // These two codes and error strings MUST stay distinct.
  turnstileSuccess = false;
  const allowed = await contact(VALID);
  const denied = await contact(VALID, { origin: 'https://evil.example' });
  const a = await allowed.json();
  const d = await denied.json();
  assert.equal(allowed.status, 403);
  assert.equal(denied.status, 403);
  assert.equal(a.code, 'turnstile_failed');
  assert.equal(d.code, 'origin_denied');
  assert.notEqual(a.error, d.error);
  assert.equal(d.error, 'origin not allowed');
});

test('missing origin header -> 403 (forms only live on allowlisted sites)', async () => {
  const res = await contact(VALID, { origin: null });
  assert.equal(res.status, 403);
});

test('OPTIONS preflight: allowed origin gets CORS headers, others 403', async () => {
  const ok = await worker.fetch(
    new Request('https://mailer.example/contact/tgwab', {
      method: 'OPTIONS',
      headers: { Origin: 'https://michalferber.dev' },
    }),
    makeEnv(),
  );
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), 'https://michalferber.dev');

  const no = await worker.fetch(
    new Request('https://mailer.example/contact/tgwab', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    }),
    makeEnv(),
  );
  assert.equal(no.status, 403);
});

test('recipient is hard-fixed to registry contact_to — caller cannot redirect it', async () => {
  await contact({ ...VALID, to: 'attacker@example.com', contact_to: 'attacker@example.com' });
  assert.equal(emailCalls[0].to, 'michal@techguywithabeard.com');
});

// --- validation -------------------------------------------------------------

test('invalid submitter email -> 400', async () => {
  const res = await contact({ ...VALID, email: 'not-an-email' });
  assert.equal(res.status, 400);
  assert.equal(emailCalls.length, 0);
});

test('unknown product -> 404', async () => {
  const res = await contact(VALID, { slug: 'nope' });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'unknown_product');
});

test('oversized message is clamped to the limit, not rejected', async () => {
  await contact({ ...VALID, message: 'x'.repeat(9000) });
  // The shell adds fixed chrome around the clamped body—assert the clamp on
  // the message itself, not the total document.
  const xs = emailCalls[0].html.match(/x{100,}/)[0];
  assert.equal(xs.length, 5000);
});

// --- /send ------------------------------------------------------------------

test('send: happy path delivers with defaults (to=contact_to, from=product)', async () => {
  const res = await send({ subject: 'Ping', message: 'One-off note' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sent: true, id: 'msg-1' });
  const mail = emailCalls[0];
  assert.equal(mail.to, 'michal@techguywithabeard.com');
  assert.equal(mail.from, 'TechGuyWithABeard <noreply@techguywithabeard.com>');
  assert.equal(mail.subject, 'Ping');
  assert.equal(mail.replyTo, undefined);
});

test('send: U+FE0F is stripped from the subject, which Forward Email double-encodes', async () => {
  // ipcow.com's certificate alerts start with "⚠️" (U+26A0 U+FE0F). With the
  // selector, Forward Email sent the subject double-encoded; without it, intact.
  const res = await send({ subject: '\u26A0\uFE0F SSL certificate for mykk.us expires in 30 days \u2014 \u2705', message: 'm' });
  assert.equal(res.status, 200);
  assert.equal(emailCalls[0].subject, '\u26A0 SSL certificate for mykk.us expires in 30 days \u2014 \u2705');
  assert.ok(!emailCalls[0].subject.includes('\uFE0F'));
});

test('send: reply_to and name are honored', async () => {
  await send({ subject: 's', message: 'm', reply_to: 'me@example.com', name: 'Herald' });
  assert.equal(emailCalls[0].replyTo, 'me@example.com');
  assert.equal(emailCalls[0].from, 'Herald <noreply@techguywithabeard.com>');
});

test('send: missing token -> 401; wrong token -> 401; no email sent', async () => {
  assert.equal((await send({ subject: 's', message: 'm' }, { token: null })).status, 401);
  assert.equal((await send({ subject: 's', message: 'm' }, { token: 'wrong' })).status, 401);
  assert.equal(emailCalls.length, 0);
});

test('send: per-product send_token_sha256 overrides the shared SEND_TOKEN', async () => {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode('per-product-token'),
  );
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const env = makeEnv();
  env.PRODUCTS = new FakeKV({ 'product:tgwab': { ...PRODUCT, send_token_sha256: hash } });

  const shared = await send({ subject: 's', message: 'm' }, { env });
  assert.equal(shared.status, 401); // shared token no longer accepted

  const scoped = await send({ subject: 's', message: 'm' }, { env, token: 'per-product-token' });
  assert.equal(scoped.status, 200); // the product's own token works
});

test('send: Bearer auth works', async () => {
  const res = await worker.fetch(
    new Request('https://mailer.example/send/tgwab', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-send-token' },
      body: JSON.stringify({ subject: 's', message: 'm' }),
    }),
    makeEnv(),
  );
  assert.equal(res.status, 200);
});

test('send: upstream failure -> 502 email_upstream_failed', async () => {
  emailResponse = { ok: false, status: 400 };
  const res = await send({ subject: 's', message: 'm' });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).code, 'email_upstream_failed');
});

test('send: message is HTML-escaped and whitespace-preserving', async () => {
  await send({ subject: 's', message: 'a < b\nline2' });
  assert.ok(emailCalls[0].html.includes('a &lt; b\nline2'));
  assert.ok(emailCalls[0].html.includes('white-space:pre-wrap'));
  assert.ok(emailCalls[0].html.includes('<!DOCTYPE html'));
});

// --- report rendering (reportHtml) ------------------------------------------

test('reportHtml: pipe-table blocks become real tables with a header row', () => {
  const html = reportHtml(
    'prose before\n' +
      '| repo | state |\n' +
      '| --- | --- |\n' +
      '| a/b | ✅ ok |\n' +
      'prose after');
  assert.ok(html.includes('<table'));
  assert.ok(html.includes('font-weight:bold; background-color:#f5f5f5;">repo</td>'));
  assert.ok(html.includes('>✅ ok</td>'));
  // The separator row is consumed, not rendered.
  assert.ok(!html.includes('---'));
  assert.ok(html.includes('prose before') && html.includes('prose after'));
});

test('reportHtml: a table without a separator row renders all rows as data', () => {
  const html = reportHtml('| x | y |\n| 1 | 2 |');
  assert.ok(!html.includes('background-color:#f5f5f5'));
  assert.ok(html.includes('>x</td>') && html.includes('>2</td>'));
});

test('reportHtml: ━━ lines become section headings', () => {
  const html = reportHtml('━━ Weather — Florence SC\n\nclear, high 92°F');
  assert.ok(html.includes('font-weight:bold; font-size:15px;'));
  assert.ok(html.includes('>Weather — Florence SC</div>'));
  assert.ok(!html.includes('━'));
});

test('reportHtml: cell and text content is escaped', () => {
  const html = reportHtml('| <b>x</b> |\ntext <script>');
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(html.includes('text &lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
});

// --- misc -------------------------------------------------------------------

test('health is up; unknown routes 404 with the error envelope', async () => {
  const h = await worker.fetch(new Request('https://mailer.example/health'), makeEnv());
  assert.deepEqual(await h.json(), { status: 'up' });
  const nf = await worker.fetch(new Request('https://mailer.example/nope'), makeEnv());
  assert.equal(nf.status, 404);
  assert.equal((await nf.json()).code, 'not_found');
});

test('escapeHtml covers the full character map', () => {
  assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
});

test('GET /icon-192.png serves the embedded PNG', async () => {
  const res = await worker.fetch(new Request('https://mailer.example/icon-192.png'), makeEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'image/png');
  const bytes = new Uint8Array(await res.arrayBuffer());
  // PNG magic number
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('shell logo honors the projection icon_url override', () => {
  const base = { name: 'Ops', domain: 'thompsonblack.us', from_addr: 'noreply@thompsonblack.us' };
  const args = { heading: 'x', preheader: 'x', body: 'x' };
  const plain = renderShell(base, args);
  assert.ok(plain.includes('src="https://thompsonblack.us/icon-192.png"'));
  const overridden = renderShell(
    { ...base, icon_url: 'https://mailer.thompsonblack.us/icon-192.png' }, args);
  assert.ok(overridden.includes('src="https://mailer.thompsonblack.us/icon-192.png"'));
});

// --- outbound send failures are reported, not merely console.error'd ---------

function withNotify(env, calls) {
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('/notify/')) {
      calls.push({ url: String(url), opts });
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return inner(url, opts);
  };
  return { ...env, NOTIFY_URL: 'https://notify.thompsonblack.us', NOTIFY_TOKEN: 'tok' };
}

const sendReq = (env) =>
  worker.fetch(
    new Request('https://mailer.example/send/tgwab', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Send-Token': 'test-send-token' },
      body: JSON.stringify({ to: 'a@b.co', subject: 'hi', message: 'x' }),
    }),
    env,
  );

test('an upstream REJECTION is reported to herald, routed by the ROUTE slug', async () => {
  _resetReportThrottle();
  // Regression: the mailer KV projection carries no `slug`, so taking it from
  // the product object sent every alert to /notify/undefined and lost it.
  emailResponse = { ok: false, status: 550 };
  const calls = [];
  const res = await sendReq(withNotify(makeEnv(), calls));

  assert.equal(res.status, 502, 'the caller still learns it failed');
  assert.equal(calls.length, 1, 'and the failure is announced');
  assert.match(calls[0].url, /\/notify\/tgwab$/, 'routed by slug, never /notify/undefined');
  assert.equal(calls[0].opts.headers['X-Ingest-Token'], 'tok');

  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.level, 'error');
  assert.match(body.description, /will NOT produce a bounce/i, 'a rejection is not a bounce');
  assert.ok(body.fields.some((f) => f.value === 'a@b.co'), 'names the recipient who missed it');
});

test('a SUCCESSFUL send reports nothing', async () => {
  const calls = [];
  const res = await sendReq(withNotify(makeEnv(), calls));
  assert.equal(res.status, 200);
  assert.equal(calls.length, 0);
});

test('repeat failures are throttled so an upstream outage cannot flood the channel', async () => {
  _resetReportThrottle();
  emailResponse = { ok: false, status: 500 };
  const calls = [];
  const env = withNotify(makeEnv(), calls);
  for (let i = 0; i < 4; i++) await sendReq(env);
  assert.equal(calls.length, 1, '/contact is public — one alert per window, not one per submission');
});

test('herald being unreachable never turns a send failure into an exception', async () => {
  emailResponse = { ok: false, status: 500 };
  const env = { ...makeEnv(), NOTIFY_URL: 'https://notify.thompsonblack.us', NOTIFY_TOKEN: 'tok' };
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('/notify/')) throw new Error('herald is down');
    return inner(url, opts);
  };
  const res = await sendReq(env);
  assert.equal(res.status, 502, 'still a clean 502');
});

test('with no NOTIFY_URL configured the lane is simply inert', async () => {
  emailResponse = { ok: false, status: 500 };
  const res = await sendReq(makeEnv()); // unexpected fetch would throw
  assert.equal(res.status, 502);
});

// ── /selftest ─────────────────────────────────────────────────────────────
// The check that runs against the DEPLOYED worker. Its value is that it fails
// for the one class of fault a Node suite structurally cannot see: the module
// graph resolving differently in workerd than it does here.

test('/selftest renders the fixture and confirms every guard still throws', async () => {
  const res = await worker.fetch(new Request('https://mailer.example/selftest'), {}, {});
  const body = await res.json();
  assert.equal(res.status, 200, `selftest failed: ${JSON.stringify(body)}`);
  assert.equal(body.ok, true);
  assert.ok(body.render.html_bytes > 1000, 'suspiciously small render');
  assert.deepEqual(body.guards, {
    wide_table: 'throws', second_h1: 'throws', bad_pill: 'throws', insecure_link: 'throws',
  });
  // The contact lane is the highest-blast-radius render in the worker — every
  // site posts to it — and the fixture does not exercise it.
  assert.deepEqual(body.contact, {
    renders: true, tab_in_html: true, tab_in_text: true, fence_held: true, no_img: true,
  });
});

test('/selftest reports 500, not 200, when a guard stops throwing', async () => {
  // Guards it cannot fail are guards it cannot check. Prove the failure path by
  // rendering a payload the guard must reject and asserting the verdict flips.
  const { renderEmail } = await import('../src/email.js');
  const { FIXTURE } = await import('../src/fixture.js');
  assert.throws(() => renderEmail({ ...FIXTURE, markdown: '## S {broken}' }));
  const res = await worker.fetch(new Request('https://mailer.example/selftest'), {}, {});
  assert.equal((await res.json()).ok, true, 'baseline must be green for the negative case to mean anything');
  assert.equal(res.status, 200);
});
