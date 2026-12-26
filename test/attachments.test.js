// The PDF and the logo a fax_line message may carry, and the refusal of them everywhere else.
// Outbound fetches are stubbed and keep the exact bytes Forward Email would get;
// anything unrecognised throws.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { reportHtml, _resetReportThrottle } from '../src/index.js';
import { renderShell } from '../src/shell.js';
import { INLINE_LOGOS, LOGO_BYTES } from '../src/logos.js';

class FakeKV {
  constructor(entries) {
    this.entries = entries;
  }
  async get(key) {
    return this.entries[key] ?? null;
  }
}

const PRODUCT = {
  name: 'Fax line',
  domain: 'fax.example',
  from_addr: 'noreply@fax.example',
  contact_to: 'ops@fax.example',
  allowed_origins: ['https://fax.example'],
};
const ENV = {
  // The same record under both slugs, so only the slug can tell them apart. The
  // flags in the second are what a registry edit might try.
  PRODUCTS: new FakeKV({
    'product:fax_line': PRODUCT,
    'product:other': { ...PRODUCT, attachments: true, white_label: true, transactional_only: true },
  }),
  FORWARDEMAIL_API_KEY: 'test-fe-key',
  TURNSTILE_SECRET: 'test-turnstile-secret',
  SEND_TOKEN: 'test-send-token',
};

const MB10 = 10 * 1024 * 1024;
const pdf = (bytes = 64) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(bytes - 9, 0xfb)]);
const file = (over = {}) => ({
  filename: 'fax.pdf', content: pdf().toString('base64'), content_type: 'application/pdf', ...over,
});
const MAIL = { to: 'user@example.com', subject: 'Fax to 843-555-0100: delivered', message: 'Your fax was delivered.' };

let calls; // what Forward Email was sent: { type, body }
let notes; // what herald was sent
let logged;
let answers; // the statuses Forward Email gives, in order; 200 after that
const real = { fetch: globalThis.fetch, error: console.error, log: console.log, warn: console.warn };
beforeEach(() => {
  [calls, notes, logged, answers] = [[], [], [], []];
  _resetReportThrottle();
  for (const level of ['error', 'log', 'warn']) console[level] = (...args) => logged.push(args.join(' '));
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('challenges.cloudflare.com')) return Response.json({ success: true });
    if (String(url).startsWith('https://notify.example/')) {
      notes.push(opts.body);
      return Response.json({});
    }
    if (String(url) === 'https://api.forwardemail.net/v1/emails') {
      calls.push({ type: opts.headers['Content-Type'], body: await new Response(opts.body).text() });
      return Response.json({ id: 'msg-1' }, { status: answers.shift() ?? 200 });
    }
    throw new Error('unexpected fetch: ' + url);
  };
});
afterEach(() => {
  globalThis.fetch = real.fetch;
  Object.assign(console, { error: real.error, log: real.log, warn: real.warn });
});

function post(path, body, { headers = {}, env = ENV } = {}) {
  return worker.fetch(new Request(`https://mailer.example${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Send-Token': 'test-send-token', ...headers },
    body: JSON.stringify(body),
  }), env);
}
const sendFax = (attachments, opts) => post('/send/fax_line', { ...MAIL, attachments }, opts);

async function refused(res, status, code) {
  const body = await res.json();
  assert.deepEqual([res.status, body.code], [status, code], body.error);
  assert.equal(calls.length, 0, 'nothing may be sent');
  return body.error;
}

// ── what Forward Email gets ────────────────────────────────────────────────

test('fax_line: the PDF reaches Forward Email whole, as one Nodemailer attachment', async () => {
  const bytes = pdf(5000);
  const res = await sendFax([file({ content: bytes.toString('base64') })]);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sent: true, id: null });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'application/json');
  const { attachments, ...mail } = JSON.parse(calls[0].body);
  assert.deepEqual(attachments, [{
    filename: 'fax.pdf', contentType: 'application/pdf', encoding: 'base64', content: bytes.toString('base64'),
  }]);
  assert.ok(Buffer.from(attachments[0].content, 'base64').equals(bytes));

  // Everything but the file is what the same message sends without one.
  await post('/send/fax_line', MAIL);
  assert.deepEqual(mail, Object.fromEntries(new URLSearchParams(calls[1].body)));
});

test('fax_line: text outside ASCII survives beside a file', async () => {
  await post('/send/fax_line', { ...MAIL, subject: '⚠️ Fax ⎯ "é"', message: 'naïve 📠\n"}]}', attachments: [file()] });
  const mail = JSON.parse(calls[0].body);
  assert.equal(mail.subject, '⚠ Fax ⎯ "é"', 'U+FE0F is still dropped');
  assert.equal(mail.text, 'naïve 📠\n"}]}');
  assert.equal(mail.attachments.length, 1);
});

test('without an attachment the request is byte for byte the form it always was', async () => {
  const expected = new URLSearchParams([
    ['from', 'Fax line <noreply@fax.example>'],
    ['to', MAIL.to],
    ['replyTo', 'reply@example.com'],
    ['subject', MAIL.subject],
    ['html', renderShell(PRODUCT, { heading: MAIL.subject, preheader: MAIL.subject, body: reportHtml(MAIL.message) })],
    ['text', MAIL.message],
  ]).toString();
  const body = { ...MAIL, reply_to: 'reply@example.com' };
  for (const [slug, extra] of [['other', {}], ['fax_line', {}], ['fax_line', { attachments: [] }]]) {
    calls = [];
    const res = await post(`/send/${slug}`, { ...body, ...extra });
    assert.deepEqual(await res.json(), { sent: true, id: 'msg-1' });
    assert.deepEqual(calls, [{ type: 'application/x-www-form-urlencoded', body: expected }], slug);
  }
});

test('every one of the three attempts carries the file', async () => {
  answers = [503, 429];
  assert.equal((await sendFax([file()])).status, 200);
  assert.equal(calls.length, 3);
  assert.equal(JSON.parse(calls[0].body).attachments[0].content, file().content);
  assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(calls[2], calls[0]);
});

test('a failed send logs and reports nothing about the file', async () => {
  answers = [400];
  const env = { ...ENV, NOTIFY_URL: 'https://notify.example', NOTIFY_TOKEN: 'ntfy_test' };
  const res = await sendFax([file({ filename: 'secret-name.pdf' })], { env });
  assert.deepEqual([res.status, (await res.json()).code], [502, 'email_upstream_failed']);
  assert.equal(calls.length, 1, 'a 400 is not retried');
  assert.equal(notes.length, 1);
  assert.ok(logged.length, 'the failure itself is logged');
  assert.doesNotMatch([...notes, ...logged].join('\n'), /secret-name|JVBERi|\.pdf|attachment/i);
});

// ── who may ────────────────────────────────────────────────────────────────

test('any other product is refused by name, whatever the attachments key holds', async () => {
  for (const attachments of [[file()], [], null, 'x', {}]) {
    await refused(await post('/send/other', { ...MAIL, attachments }), 400, 'attachments_not_allowed');
  }
});

test('/contact refuses an attachments key on every product, fax_line included', async () => {
  const form = { name: 'Jamie', email: 'jamie@example.com', message: 'Hello', turnstileToken: 'tok' };
  const headers = { Origin: 'https://fax.example' };
  for (const slug of ['other', 'fax_line']) {
    const res = await post(`/contact/${slug}`, { ...form, attachments: [file()] }, { headers });
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://fax.example');
    await refused(res, 400, 'attachments_not_allowed');
  }
  assert.equal((await post('/contact/other', form, { headers })).status, 200, 'the form itself is good');
});

test('the send token is checked before the file', async () => {
  await refused(await sendFax([file()], { headers: { 'X-Send-Token': 'wrong' } }), 401, 'unauthorized');
});

// ── what is a file ─────────────────────────────────────────────────────────

test('a malformed attachment is a 400 bad_attachment and nothing is sent', async () => {
  const b64 = file().content;
  const cases = {
    'not a list': file(),
    null: null,
    'two files': [file(), file()],
    'not an object': ['x'],
    'a null file': [null],
    'an extra field': [file({ path: '/etc/passwd' })],
    'no filename': [file({ filename: undefined })],
    'an empty filename': [file({ filename: '' })],
    'a filename that is not text': [file({ filename: ['a.pdf'] })],
    'no content_type': [file({ content_type: undefined })],
    'another content_type': [file({ content_type: 'text/html' })],
    'a content_type with a parameter': [file({ content_type: 'application/pdf; name=x' })],
    'no content': [file({ content: undefined })],
    'empty content': [file({ content: '' })],
    'content that is not text': [file({ content: [b64] })],
    'content with a line break': [file({ content: `${b64.slice(0, 40)}\r\n${b64.slice(40)}` })],
    'URL-safe base64': [file({ content: b64.replace(/\+/g, '-') })],
    'content that breaks out of the JSON': [file({ content: `${b64.slice(0, 40)}"}],"to":"x"}` })],
    'missing padding': [file({ content: b64.replace(/=+$/, '') })],
    'three padding characters': [file({ content: `${b64.slice(0, 40)}A===` })],
    'padding in the middle': [file({ content: `${b64.slice(0, 38)}==${b64.slice(40)}` })],
    'only padding': [file({ content: '====' })],
    'a data: URL': [file({ content: `data:application/pdf;base64,${b64}` })],
    'a file that is not a PDF': [file({ content: Buffer.from('<html>%PDF-1.7</html>').toString('base64') })],
    'a file shorter than the PDF mark': [file({ content: Buffer.from('%PDF').toString('base64') })],
  };
  for (const [name, attachments] of Object.entries(cases)) {
    await refused(await sendFax(attachments), 400, 'bad_attachment').catch((e) => assert.fail(`${name}: ${e.message}`));
  }
});

test('10 MB is sent; one byte more is 413 attachment_too_large', async () => {
  const most = pdf(MB10).toString('base64');
  assert.equal((await sendFax([file({ content: most })])).status, 200);
  assert.ok(JSON.parse(calls[0].body).attachments[0].content === most, 'the largest file arrives whole');
  calls = [];
  await refused(await sendFax([file({ content: pdf(MB10 + 1).toString('base64') })]), 413, 'attachment_too_large');
  await refused(await sendFax([file({ content: pdf(MB10 + 3).toString('base64') })]), 413, 'attachment_too_large');
});

test('a request too large to hold such a file is refused before it is read', async () => {
  const request = (slug, length) => {
    const r = new Request(`https://mailer.example/send/${slug}`, {
      method: 'POST',
      headers: { 'X-Send-Token': 'test-send-token', 'Content-Length': String(length) },
      body: JSON.stringify(MAIL),
    });
    return r;
  };
  const limit = Math.ceil(MB10 / 3) * 4 + 1024 * 1024;
  const over = request('fax_line', limit + 1);
  await refused(await worker.fetch(over, ENV), 413, 'attachment_too_large');
  assert.equal(over.bodyUsed, false);
  assert.equal((await worker.fetch(request('fax_line', limit), ENV)).status, 200);
  assert.equal((await worker.fetch(request('other', limit + 1), ENV)).status, 200, 'no other product gains a limit');
});

test('the filename is reduced to plain ASCII, with no path, ending in .pdf', async () => {
  const cases = {
    'fax.pdf': 'fax.pdf',
    'Fax to 843-555-0100 (page 1).PDF': 'Fax to 843-555-0100 (page 1).pdf',
    fax: 'fax.pdf',
    'invoice.exe': 'invoice.exe.pdf',
    '../../etc/passwd': 'passwd.pdf',
    'C:\\Users\\me\\scan.pdf': 'scan.pdf',
    'a／b.pdf': 'b.pdf', // a full-width slash, which NFKD makes a real one
    'résumé.pdf': 'resume.pdf',
    'a\r\nBcc: x@example.com\u0000.pdf': 'aBcc xexample.com.pdf',
    'a";name="b.pdf': 'anameb.pdf',
    '\u202Efdp.exe': 'fdp.exe.pdf',
    '...': 'attachment.pdf',
    '.pdf': 'attachment.pdf',
    'dir/': 'attachment.pdf',
    '📠': 'attachment.pdf',
    [`${'a'.repeat(3000)}.pdf`]: `${'a'.repeat(100)}.pdf`,
  };
  for (const [given, sent] of Object.entries(cases)) {
    calls = [];
    assert.equal((await sendFax([file({ filename: given })])).status, 200);
    assert.equal(JSON.parse(calls[0].body).attachments[0].filename, sent, JSON.stringify(given.slice(0, 40)));
  }
});

// ── the logo inside the email ──────────────────────────────────────────────

const LOGO = {
  filename: 'logo.png',
  contentType: 'image/png',
  contentDisposition: 'inline',
  cid: 'logo@mailer.tgwab.us',
  encoding: 'base64',
  content: INLINE_LOGOS.get('fax_line'),
};
const images = (html) => html.match(/<img[^>]*>/g);
const REMOTE_LOGO = '<img class="logo-image" width="48" height="48" style="border-radius: 100%;height: 48px;vertical-align: middle;width: 48px;" src="https://fax.example/icon-192.png" alt="Fax line">';
const INLINE_LOGO = '<img width="26" height="26" style="border-radius: 6px;height: 26px;vertical-align: middle;width: 26px;" src="cid:logo@mailer.tgwab.us" alt="Fax line">';

test('inline_logo: the logo goes as an inline image that the HTML shows by its cid', async () => {
  const res = await post('/send/fax_line', { ...MAIL, inline_logo: true });
  assert.deepEqual([res.status, await res.json()], [200, { sent: true, id: 'msg-1' }]);
  assert.equal(calls[0].type, 'application/json');
  const { attachments, html, ...mail } = JSON.parse(calls[0].body);
  assert.deepEqual(attachments, [LOGO]);
  assert.deepEqual(images(html), [INLINE_LOGO]);

  // Nothing else about the email changes, and without the field it is the one it always was.
  await post('/send/fax_line', MAIL);
  const { html: without, ...before } = Object.fromEntries(new URLSearchParams(calls[1].body));
  assert.deepEqual(images(without), [REMOTE_LOGO]);
  assert.deepEqual(mail, before);
  assert.equal(html, without.replace(REMOTE_LOGO, INLINE_LOGO));
});

test('inline_logo beside a PDF: both go, on every attempt', async () => {
  answers = [503];
  const res = await post('/send/fax_line', { ...MAIL, inline_logo: true, attachments: [file()] });
  assert.deepEqual(await res.json(), { sent: true, id: null });
  assert.deepEqual(JSON.parse(calls[0].body).attachments, [
    LOGO,
    { filename: 'fax.pdf', contentType: 'application/pdf', encoding: 'base64', content: file().content },
  ]);
  assert.deepEqual(calls[1], calls[0]);
});

test('every logo held here is a small PNG of 52 px', () => {
  for (const [slug, content] of INLINE_LOGOS) {
    const png = Buffer.from(content, 'base64');
    assert.equal(png.toString('base64'), content, slug);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', slug);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [52, 52], slug);
    assert.ok(png.length <= LOGO_BYTES, slug);
  }
});

test('inline_logo is refused on any other product, and /contact sends none', async () => {
  for (const inline_logo of [true, false, null, 'https://evil.example/x.png', { content: LOGO.content }]) {
    await refused(await post('/send/other', { ...MAIL, inline_logo }), 400, 'inline_logo_not_allowed');
  }
  const form = { name: 'Jamie', email: 'jamie@example.com', message: 'Hello', turnstileToken: 'tok', inline_logo: true };
  assert.equal((await post('/contact/fax_line', form, { headers: { Origin: 'https://fax.example' } })).status, 200);
  assert.equal(calls[0].type, 'application/x-www-form-urlencoded');
});

test('inline_logo names no image, and goes only with message', async () => {
  for (const inline_logo of [false, null, 1, 'true', 'https://evil.example/x.png', { content: LOGO.content }]) {
    await refused(await post('/send/fax_line', { ...MAIL, inline_logo }), 400, 'bad_payload');
  }
  for (const other of [{ blocks: [{ type: 'text', body: 'x' }] }, { markdown: 'x' }, { brand_override: { html: 'x' } }]) {
    const error = await refused(await post('/send/fax_line', { ...MAIL, inline_logo: true, ...other }), 400, 'bad_payload');
    assert.match(error, /inline_logo/);
  }
});
