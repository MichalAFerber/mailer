// mailer — the outbound email worker for the herald platform.
//
// Three jobs, one tiny worker, zero runtime dependencies:
//
//   POST /send/:product     the dead-simple programmatic email API. Auth'd
//                           callers post {to?, reply_to?, name?, subject,
//                           message} and nothing more — no SMTP hosts, no
//                           credentials, no MIME assembly. A product in
//                           ATTACHMENT_SLUGS may add one PDF.
//   POST /contact/:product  the shared contact-form endpoint every site uses
//                           instead of rebuilding its own. Public, gated by
//                           server-side Turnstile + an Origin allowlist, and
//                           it emits the house contact format (DEV-STANDARDS
//                           §6) byte for byte.
//   POST /removed/:product  what someone answered when they removed a browser
//                           extension and its site asked why. The same two gates
//                           as /contact, and then a binding: it sends no mail.
//   GET  /health
//
// Per-product config comes from the PRODUCTS KV projection (written by
// `notifyctl sync-mailer` from the herald registry): {name, domain, from_addr,
// contact_to, allowed_origins, turnstile_ref?, send_token_sha256?, icon_url?,
// white_label?, transactional_only?}. Renderers live here in tested code; only
// per-product data varies.
//
// `turnstile_ref` NAMES a worker secret (never a value). A Turnstile widget
// caps at 10 domains, so a single shared secret would also cap the platform at
// 10 contact-form products; a product carrying a ref rides its own widget.

import { renderShell } from './shell.js';
import { renderEmail as renderBlocks } from './template.js';
import { renderEmail as renderMarkdownEmail, MarkdownError } from './email.js';
import { iconBytes } from './icon.js';
import { FIXTURE } from './fixture.js';
import { INLINE_LOGOS } from './logos.js';
import { prepareBrandOverride, selftestBrandOverride } from './sanitize.js';

// `blocks` is capped so one caller cannot post an unbounded document; the
// renderer additionally budgets the rendered size against Gmail's clip point.
// `sendSubject` is the /send subject alone: tenant subject templates allow 300
// characters (uploadwizard-app#95). `subject` still caps /contact, preheaders,
// and signoffs. Both clamp; neither rejects.
const LIMITS = { name: 100, email: 254, subject: 150, sendSubject: 300, message: 5000, blocks: 200, markdown: 40000 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The products that may attach a PDF on /send. Off for every other product, and
// in the worker rather than a KV field for the reason INTERNAL_SLUGS gives below:
// adding one takes a reviewed change here, never a registry edit.
const ATTACHMENT_SLUGS = new Set(['fax_line']);
// 10 MB of file, the length of its base64, and the most a request carrying it may
// weigh: 1 MB of room for the other fields. The base64 is held in memory, and an
// isolate has 128 MB.
const ATTACHMENT_BYTES = 10 * 1024 * 1024;
const ATTACHMENT_BASE64 = Math.ceil(ATTACHMENT_BYTES / 3) * 4;
const ATTACHMENT_REQUEST = ATTACHMENT_BASE64 + 1024 * 1024;
// The browser extensions whose sites ask why, and the answers the page offers, by code.
// In the worker for the reason INTERNAL_SLUGS gives below. The Worker behind the REMOVALS
// binding holds the same two lists, and checks again.
const REMOVAL_SLUGS = new Set(['capturewizard', 'copywizard', 'bookmarkwizard', 'resizewizard', 'mykk']);
const REMOVAL_ANSWERS = new Set(['not_needed', 'not_working', 'missing_feature', 'hard_to_use', 'too_paid', 'other']);
const REMOVAL_COMMENT = 500;
// What the HTML of an email calls the logo it carries. Unique within one message is enough.
const LOGO_CID = 'logo@mailer.tgwab.us';
const LOGO_URL = `cid:${LOGO_CID}`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+/g, '/').replace(/\/+$/, '') || '/';

    if (request.method === 'GET' && path === '/health') {
      return json({ status: 'up' }, 200);
    }

    // Post-deploy self-test. Exercises the whole render path in-process and
    // asserts the §9 guards still fire, then reports rather than sending.
    //
    // It exists because every render failure this worker has had looked healthy
    // from outside: /health returned 200 while `handleSend` could not run at all
    // (2026-08-02, renderMarkdownEmail and MarkdownError were used but never
    // imported — a clean-looking merge, 68 green tests, and an opaque 1101 in
    // production). A module-graph fault is exactly what a Node test suite cannot
    // see, so the check has to run in the deployed runtime.
    //
    // Deliberately unauthenticated and deliberately does NOT send: CI can call it
    // with no secret, and a smoke test that emailed on every deploy would violate
    // the rule that a job with nothing to say stays silent.
    if (request.method === 'GET' && path === '/selftest') {
      const report = { ok: false, render: null, guards: {} };
      try {
        const out = renderMarkdownEmail(FIXTURE);
        report.render = { html_bytes: out.html.length, text_bytes: out.text.length };
        // Every guard must still throw. A change that quietly disables one would
        // otherwise pass every other check and only surface as a mangled email.
        const guards = {
          wide_table: '| a | b | c | d |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |\n',
          second_h1: '# A\n\n# B\n',
          bad_pill: '## S {broken}',
          insecure_link: '[a](http://x.test)',
        };
        for (const [name, markdown] of Object.entries(guards)) {
          try {
            renderMarkdownEmail({ ...FIXTURE, markdown });
            report.guards[name] = 'DID NOT THROW';
          } catch (e) {
            // instanceof, because that is the predicate the send path uses to turn a
            // bad payload into a 400. If it ever stops holding in the deployed
            // runtime, every guard silently becomes a 500 — check what ships.
            report.guards[name] = e instanceof MarkdownError
              ? 'throws'
              : `wrong error: ${e?.constructor?.name ?? typeof e}`;
          }
        }
        // The contact lane, with input designed to break it. Every site in the
        // estate posts here, so this is the highest-blast-radius render in the
        // worker — and the one thing the fixture above does not exercise.
        // Hostile on purpose: backticks that would close a naive fence, and
        // constructs (image, 4-column table) that THROW when left unfenced.
        const hostile = {
          name: '![x](https://evil.test) **bold**',
          email: 'a@b.test',
          message: '```\nnot a real fence\n```\n\n| a | b | c | d |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |',
        };
        const cm = renderMarkdownEmail({
          ...FIXTURE, markdown: contactMarkdown(hostile), eyebrow: 'Contact form',
          proseFence: true,
        });
        report.contact = {
          renders: true,
          // §6's tab must survive into both parts, and the hostile markdown must
          // be inert: escaped text, not a table and not an image request.
          tab_in_html: cm.html.includes('Name:\t'),
          tab_in_text: cm.text.includes('Name:\t'),
          // If the pipes survive as literal text, the table was never parsed —
          // a parsed table becomes <td> cells and the pipes disappear. Checking
          // for absence of <table> would be wrong: the layout itself is tables.
          fence_held: cm.html.includes('| a | b | c | d |') && cm.html.includes('```'),
          no_img: !/<img[^>]+evil\.test/i.test(cm.html),
        };
        // The `blocks` lane's table cell `href` (mailer#36 Fix A): a cell with
        // no href must be untouched, an https href must render as a real link,
        // and anything else must fall back through safeHref exactly as the
        // links/button blocks already do.
        const th = renderBlocks({
          brand: FIXTURE.brand, subject: FIXTURE.subject, preheader: FIXTURE.preheader,
          blocks: [{
            type: 'table',
            columns: ['File', 'Link'],
            rows: [
              ['no-href.pdf', 'plain'],
              ['safe.pdf', { text: 'Download', href: 'https://good.test/f' }],
              ['bad.pdf', { text: 'Download', href: 'javascript:alert(1)' }],
            ],
          }],
        });
        const thAnchors = [...th.html.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)]
          .map(([, href, label]) => ({ href, label }));
        report.table_href = {
          hrefless_cell_has_no_anchor: !thAnchors.some((a) => a.label === 'plain'),
          https_href_survives: thAnchors.some((a) => a.label === 'Download' && a.href === 'https://good.test/f'),
          // safeHref's fallback, not a stripped attribute: the anchor still
          // renders, it just points at '#' — matching links/button today.
          javascript_href_falls_back_to_hash: thAnchors.some((a) => a.label === 'Download' && a.href === '#'),
          javascript_scheme_absent: !th.html.includes('javascript:'),
        };
        // The brand-override sanitizer (mailer#36 Fix B), on the HTMLRewriter this
        // runtime actually ships. Node tests run a WebAssembly build of the same
        // parser at a different version, so only this proves the deployed parser
        // strips what the tests say it strips. `available: false` means the runtime
        // has no HTMLRewriter at all; the deploy smoke test refuses that verdict.
        report.brand_override = await selftestBrandOverride();
        report.ok = Boolean(report.render)
          && Object.values(report.guards).every((v) => v === 'throws')
          && Object.values(report.contact).every(Boolean)
          && Object.values(report.table_href).every(Boolean)
          && (!report.brand_override.available || report.brand_override.ok);
      } catch (e) {
        report.error = `${e?.name}: ${e?.message}`;
      }
      return json(report, report.ok ? 200 : 500);
    }

    // Dev-only preview: renders the same fixture for eyeballing a layout change.
    // Gated on an env flag rather than a header — an unauthenticated route that
    // returns full HTML is not something to leave reachable in production.
    if (path === '/preview' && env.PREVIEW === '1') {
      const wantText = url.searchParams.get('text') === '1';
      const out = renderMarkdownEmail(FIXTURE);
      return new Response(wantText ? out.text : out.html, {
        headers: {
          'Content-Type': wantText ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8',
        },
      });
    }

    if (request.method === 'GET' && path === '/icon-192.png') {
      return new Response(iconBytes(), {
        headers: {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400',
        },
      });
    }

    const m = path.match(/^\/(send|contact|removed)\/([a-z0-9_]+)$/i);
    if (!m) return json({ error: 'not found', code: 'not_found' }, 404);
    const kind = m[1].toLowerCase();
    const slug = m[2].toLowerCase();

    const product = kind === 'removed' && !REMOVAL_SLUGS.has(slug) ? null : await getProduct(env, slug);

    if (kind !== 'send' && request.method === 'OPTIONS') {
      // CORS preflight: only allowlisted origins get an answer.
      const origin = request.headers.get('Origin');
      if (!product || !originAllowed(product, origin)) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method !== 'POST') return json({ error: 'not found', code: 'not_found' }, 404);
    if (!product) return json({ error: `unknown product '${slug}'`, code: 'unknown_product' }, 404);

    if (kind === 'removed') return handleRemoved(request, env, product, slug);
    return kind === 'send'
      ? handleSend(request, env, product, ctx, slug)
      : handleContact(request, env, product, ctx, slug);
  },
};


// The brand the §9 markdown renderer takes. Distinct from brandOf() below, which
// feeds the block renderer and calls the same field footerLegal — one helper for
// both markdown callers, so the postal notice cannot drift between the two lanes.
// Internal senders mail the operator, not customers. Kept in the worker rather
// than as a KV field: `notifyctl sync-mailer` rebuilds the projection from D1
// and silently drops fields it does not know, which is exactly how the ipcow
// name drift survived so long.
const INTERNAL_SLUGS = new Set(['ops']);

// The logo the message carries for a product in INLINE_LOGOS, and the one on the web for any other.
function logoUrl(product, slug) {
  if (INLINE_LOGOS.has(slug)) return LOGO_URL;
  return product.icon_url || `https://${product.domain}/icon-192.png`;
}

function mdBrand(product, slug) {
  return {
    internal: INTERNAL_SLUGS.has(slug),
    name: product.name,
    logoUrl: logoUrl(product, slug),
    accent: product.accent || '#a8322a',
    footerNotice: `Sent by ${product.name} from ${product.from_addr}. `
      + 'Add that address to your contacts so this keeps landing in the inbox.',
    footerPostal: 'ThompsonBlack LLC · PO Box 3071, Florence SC 29502',
    unsubscribeUrl: product.unsubscribe_url,
  };
}

// The §6 contact body. Exported so /selftest can run the REAL composition in the
// deployed runtime rather than only under Node: the contact lane is public, and a
// render fault there breaks form submissions for every site in the estate at once.
//
// §9 renders authored markdown and THROWS on anything it cannot map to a
// component. Contact input is public and untrusted, so every submitted field goes
// inside a fence, where content is escaped verbatim and never parsed. Outside the
// fence there is no interpolation at all: a name of `![x](https://y)` would
// otherwise be an image token, and an image token throws — turning one crafted
// submission into a broken form for everybody.
//
// §6 mandates the body layout exactly: four lines, a TAB after each label, blank
// line before the message. The tab is normative and preserved verbatim — the
// carrier is white-space:pre-wrap, so it survives in the HTML, and the markdown
// source IS the text/plain part (§10), so the text part matches the standard's
// `text` block byte for byte.
export function contactMarkdown({ name, email, message }) {
  // No heading, no prose, no eyebrow (owner decision, 2026-08-04): the subject
  // line already carries <SITE>⎯<SUBJECT>, so the message opens straight at the
  // §6 block. §9 permits zero H1 — only a second one throws.
  return `${fenceBlock(`Name:\t${name}\nEmail:\t${email}\n\n${message}`)}\n`;
}

// Wrap untrusted text in a fence longer than any backtick run inside it. A
// submitter whose message contains ``` would otherwise close the fence early and
// spill the rest of their text into the parser as live markdown.
function fenceBlock(body) {
  const longest = (String(body).match(/`+/g) || [])
    .reduce((n, run) => Math.max(n, run.length), 0);
  const bars = '`'.repeat(Math.max(3, longest + 1));
  return `${bars}\n${body}\n${bars}`;
}

// Brand for the block renderer, derived from the same KV projection renderShell
// uses — so a product looks identical whichever lane it sends through. The logo
// is the one src/logos.js holds or, for a product not in it, the product's own
// /icon-192.png (§11 manifest icon, absolute https) unless the projection carries
// an explicit icon_url.
function brandOf(product, slug) {
  return {
    name: product.name,
    logoUrl: logoUrl(product, slug),
    accent: product.accent || '#a8322a',
    footerNotice: `Sent by ${product.name} from ${product.from_addr}. `
      + 'Add that address to your contacts so this keeps landing in the inbox.',
    // CAN-SPAM requires a valid physical postal address; it does not require a
    // copyright line, and a notice claiming rights over a transactional receipt
    // is noise. Legal entity + address is the whole obligation.
    footerLegal: 'ThompsonBlack LLC · PO Box 3071, Florence SC 29502',
    unsubscribeUrl: product.unsubscribe_url,
  };
}

// ---------------------------------------------------------------- /send ----

// `slug` comes from the ROUTE, not from `product`: the KV projection carries only
// public-safe display fields and has no slug, so reading it from there would send
// every failure alert to /notify/undefined.
async function handleSend(request, env, product, ctx, slug) {
  const token = request.headers.get('X-Send-Token') || bearer(request);
  if (!(await sendAuthed(env, product, token))) {
    return json({ error: 'unauthorized', code: 'unauthorized' }, 401);
  }
  // Refused before it is read, so a huge request never reaches memory.
  if (ATTACHMENT_SLUGS.has(slug) && Number(request.headers.get('Content-Length')) > ATTACHMENT_REQUEST) {
    return json({ error: 'the request is too large for a 10 MB attachment', code: 'attachment_too_large' }, 413);
  }

  let b;
  try {
    b = await request.json();
  } catch (e) {
    return json({ error: 'bad payload: ' + e.message, code: 'bad_payload' }, 400);
  }
  let attachment = null;
  if (b.attachments !== undefined) {
    if (!ATTACHMENT_SLUGS.has(slug)) return attachmentsNotAllowed();
    const checked = checkAttachments(b.attachments);
    if (checked.error) return json({ error: checked.error, code: checked.code }, checked.status);
    attachment = checked.attachment;
  }
  const subject = clean(b.subject, LIMITS.sendSubject);
  const message = String(b.message ?? '').slice(0, LIMITS.message);
  // `blocks` is the structured lane: callers that pass it get the full template
  // (stat rows, data tables, status pills). Callers that pass `message` keep the
  // plain-text-in-a-shell behaviour unchanged — this is additive, not a swap.
  const blocks = Array.isArray(b.blocks) ? b.blocks.slice(0, LIMITS.blocks) : null;
  // The markdown lane is what §6 documents for reports: scripts author markdown,
  // the mailer parses it to an AST and emits components. It is preferred over
  // `blocks`, which stays for callers already on it.
  const markdown = typeof b.markdown === 'string' ? b.markdown.slice(0, LIMITS.markdown) : null;
  const hasOverride = b.brand_override !== undefined;
  if (!subject || (!message && !blocks && !markdown && !hasOverride)) {
    return json({ error: 'subject and one of message, markdown or blocks are required', code: 'bad_payload' }, 400);
  }
  const to = clean(b.to, LIMITS.email) || product.contact_to;
  const replyTo = clean(b.reply_to, LIMITS.email);
  if (!EMAIL_RE.test(to) || (replyTo && !EMAIL_RE.test(replyTo))) {
    return json({ error: 'invalid recipient address', code: 'bad_payload' }, 400);
  }
  const fromName = clean(b.name, LIMITS.name) || product.name;

  let rendered = null;
  // The brand-override lane (mailer#36 Fix B): a white-label product's own
  // document, sanitized, in place of the house layout. Everything above this
  // point (auth, subject, recipient, Reply-To, From) is shared with every lane
  // and unchanged; this decides the body only.
  if (hasOverride) {
    if (message || blocks || markdown) {
      return json({ error: 'brand_override cannot be combined with message, markdown or blocks', code: 'bad_payload' }, 400);
    }
    const prepared = await prepareBrandOverride(product, b.brand_override);
    if (prepared.error) return json({ error: prepared.error, code: 'bad_payload' }, 400);
    rendered = prepared;
  }
  if (markdown) {
    try {
      rendered = renderMarkdownEmail({
        brand: mdBrand(product, slug),
        subject,
        preheader: clean(b.preheader, LIMITS.subject) || subject,
        markdown,
        eyebrow: clean(b.eyebrow, LIMITS.name) || undefined,
        signoff: clean(b.signoff, LIMITS.subject) || undefined,
      });
    } catch (e) {
      // §9 fails loudly. Surfacing the reason to the caller is the point: the
      // author sees "table has 4 columns" rather than a mangled table landing
      // in someone's inbox.
      if (e instanceof MarkdownError) {
        return json({ error: e.message, code: 'bad_markdown' }, 400);
      }
      throw e;
    }
  }
  const renderedBlocks = !markdown && blocks
    ? renderBlocks({
        brand: brandOf(product, slug),
        subject,
        preheader: clean(b.preheader, LIMITS.subject) || subject,
        blocks,
      })
    : null;
  rendered = rendered || renderedBlocks;

  const sent = await sendEmail(env, {
    from: `${fromName} <${product.from_addr}>`,
    to,
    replyTo,
    subject,
    html: rendered
      ? rendered.html
      : renderShell(product, {
          heading: subject,
          preheader: subject,
          body: reportHtml(message),
          logoUrl: INLINE_LOGOS.has(slug) ? LOGO_URL : null,
        }),
    // A text/plain alternative ships with every message: a missing text part hurts
    // deliverability and makes the mail unreadable in text-only clients and most
    // watch notifications. The message lane's body is already plain text, so it
    // is its own text part.
    text: rendered ? rendered.text : message,
    unsubscribe: product.unsubscribe_url,
    attachment,
    slug,
    lane: 'send',
    ctx,
  });
  if (!sent.ok) {
    return json({ error: 'email upstream failed', code: 'email_upstream_failed' }, 502);
  }
  return json({ sent: true, id: sent.id ?? null }, 200);
}

// Refused by name on every product but those above, /contact included: a caller
// whose file was quietly dropped would believe it had been sent.
function attachmentsNotAllowed(origin) {
  return json({ error: 'this product cannot send attachments', code: 'attachments_not_allowed' }, 400, origin);
}

const ATTACHMENT_FIELDS = ['filename', 'content', 'content_type'];

// At most one PDF, checked without decoding it: a decoded copy would be another
// 10 MB. Returns { attachment } (null for an empty list) or an error to answer with.
// No error quotes the file or its name.
function checkAttachments(list) {
  const bad = (error) => ({ error, code: 'bad_attachment', status: 400 });
  if (!Array.isArray(list) || list.length > 1) return bad('attachments must be a list of at most one file');
  if (!list.length) return { attachment: null };
  const [file] = list;
  if (!file || typeof file !== 'object' || Object.keys(file).some((k) => !ATTACHMENT_FIELDS.includes(k))) {
    return bad('an attachment is {filename, content, content_type} and nothing more');
  }
  const { filename, content, content_type: type } = file;
  if (typeof filename !== 'string' || !filename) return bad('attachment filename is required');
  if (type !== 'application/pdf') return bad('attachment content_type must be application/pdf');
  if (typeof content !== 'string' || !content) return bad('attachment content is required');

  const padding = content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0;
  if (content.length > ATTACHMENT_BASE64 || (content.length / 4) * 3 - padding > ATTACHMENT_BYTES) {
    return { error: 'the attachment is over 10 MB', code: 'attachment_too_large', status: 413 };
  }
  // A search for one wrong character, not a match of the whole: it cannot backtrack.
  if (content.length % 4 || /[^A-Za-z0-9+/]/.test(content.slice(0, content.length - padding))) {
    return bad('attachment content must be base64, with padding and no line breaks');
  }
  if (!atob(content.slice(0, 8)).startsWith('%PDF-')) return bad('the attachment is not a PDF');
  return { attachment: { filename: pdfName(filename), content } };
}

// The last part of any path, in plain ASCII, ending in one .pdf.
function pdfName(name) {
  const stem = name.slice(0, 1000).normalize('NFKD').split(/[\\/]/).pop()
    .replace(/[^A-Za-z0-9 ._()-]/g, '')
    .replace(/\.pdf$/i, '')
    .slice(0, 100)
    .replace(/^[. ]+|[. ]+$/g, '');
  return `${stem || 'attachment'}.pdf`;
}

async function sendAuthed(env, product, token) {
  if (!token) return false;
  if (product.send_token_sha256) return (await sha256Hex(token)) === product.send_token_sha256;
  return !!env.SEND_TOKEN && token === env.SEND_TOKEN;
}

// ------------------------------------------------------------- /contact ----

async function handleContact(request, env, product, ctx, slug) {
  const origin = request.headers.get('Origin');
  if (!originAllowed(product, origin)) {
    return json({ error: 'origin not allowed', code: 'origin_denied' }, 403);
  }

  let b;
  try {
    b = await request.json();
  } catch (e) {
    return json({ error: 'bad payload: ' + e.message, code: 'bad_payload' }, 400, origin);
  }

  // Origin allowlist first, then Turnstile. A denied origin must not reach
  // siteverify — otherwise a black-box probe with a bad token cannot tell
  // origin_denied from turnstile_failed (mailer#27). Turnstile is still
  // server-side against siteverify, never trusted from the client (§7).
  const turnstileToken = b.turnstileToken || b['cf-turnstile-response'];
  if (!(await turnstileOk(env, turnstileToken, request, product))) {
    return json({ error: 'turnstile verification failed', code: 'turnstile_failed' }, 403, origin);
  }

  if (b.attachments !== undefined) return attachmentsNotAllowed(origin);

  const name = clean(b.name, LIMITS.name);
  const email = clean(b.email, LIMITS.email);
  const subject = clean(b.subject, LIMITS.subject) || 'Contact form';
  const message = String(b.message ?? '').slice(0, LIMITS.message);
  if (!name || !message || !EMAIL_RE.test(email)) {
    return json({ error: 'name, valid email, and message are required', code: 'bad_payload' }, 400, origin);
  }

  // The §6 house format, byte for byte: From = site name, Reply-To =
  // submitter, Subject `<SITE>⎯<SUBJECT>`, recipient HARD-FIXED to the
  // registry contact_to (worst-case abuse is Turnstile-gated self-spam).
  const contactMd = contactMarkdown({ name, email, message });
  const rendered = renderMarkdownEmail({
    brand: mdBrand(product, slug),
    subject: `${product.name}⎯${subject}`,
    preheader: `${name} via ${product.domain}`,
    markdown: contactMd,
    proseFence: true,
  });

  const sent = await sendEmail(env, {
    from: `${product.name} <${product.from_addr}>`,
    to: product.contact_to,
    replyTo: email,
    subject: `${product.name}⎯${subject}`,
    html: rendered.html,
    text: rendered.text,
    slug,
    lane: 'contact',
    ctx,
  });
  if (!sent.ok) {
    return json({ error: 'email upstream failed', code: 'email_upstream_failed' }, 502, origin);
  }
  return json({ sent: true }, 200, origin);
}

// ------------------------------------------------------------- /removed ----

// The privacy pages say what this keeps: the answer, the comment, the product, and the date, and nothing
// about who sent it. So the visitor's IP address goes nowhere from here, siteverify included (it is optional
// there), nothing typed is logged, and no mail is sent. The answer goes over a service binding whose one
// method can add an answer and cannot read one, so this public Worker still holds no database.
async function handleRemoved(request, env, product, slug) {
  const origin = request.headers.get('Origin');
  if (!originAllowed(product, origin)) {
    return json({ error: 'origin not allowed', code: 'origin_denied' }, 403);
  }

  const b = await request.json().catch(() => null);
  const comment = b?.comment ?? '';
  if (!REMOVAL_ANSWERS.has(b?.answer) || typeof comment !== 'string' || comment.length > REMOVAL_COMMENT) {
    return json({ error: `an answer from the list, and a comment of at most ${REMOVAL_COMMENT} characters`, code: 'bad_payload' }, 400, origin);
  }
  if (!(await turnstileOk(env, b.turnstileToken, null, product))) {
    return json({ error: 'turnstile verification failed', code: 'turnstile_failed' }, 403, origin);
  }

  let kept;
  try {
    kept = await env.REMOVALS.add({ product: slug, answer: b.answer, comment });
  } catch (e) {
    console.error('removal answer not saved:', e.name);
  }
  return kept?.saved === true
    ? json({ saved: true }, 200, origin)
    : json({ error: 'the answer was not saved', code: 'not_saved' }, 503, origin);
}

function originAllowed(product, origin) {
  if (!origin) return false;
  return Array.isArray(product.allowed_origins) && product.allowed_origins.includes(origin);
}

// Resolve the Turnstile secret for a product. A widget caps at 10 domains, so
// one shared secret also caps the platform at 10 products. `turnstile_ref`
// NAMES a worker secret (never a value) so a product can ride its own widget;
// products without one keep using the shared TURNSTILE_SECRET.
function turnstileSecret(env, product) {
  const ref = product && product.turnstile_ref;
  if (ref) {
    const scoped = env[ref];
    // A configured-but-missing secret must fail closed rather than silently
    // falling back to the shared one, which would verify against the wrong
    // widget and reject every token from the product's real sitekey.
    return scoped || null;
  }
  return env.TURNSTILE_SECRET || null;
}

// `request` is there for the visitor's IP address, which siteverify can take. /removed passes null.
async function turnstileOk(env, token, request, product) {
  const secret = turnstileSecret(env, product);
  if (!secret || !token) return false;
  try {
    const form = new FormData();
    form.set('secret', secret);
    form.set('response', token);
    const ip = request?.headers.get('CF-Connecting-IP');
    if (ip) form.set('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });
    const body = await res.json();
    return body.success === true;
  } catch (e) {
    console.error('turnstile verify failed:', e.message);
    return false; // fail closed: no verification, no send
  }
}

// ------------------------------------------------------------ rendering ----


// /send bodies are script reports: pipe tables, "━━ Section" headings, and
// column-aligned monospace runs. A single white-space:pre div made them
// unreadable — the body's word-break:break-word chops long padded lines into
// run-on fragments. Render structure instead: pipe-table blocks become real
// <table>s, "━━ " lines become section headings, everything else keeps its
// whitespace in a monospace pre-wrap block. Every value is escaped per line;
// the §6 contact format (contactHtml) is untouched.
const MONO = "ui-monospace, Menlo, Consolas, 'Courier New', monospace";

export function reportHtml(message) {
  const out = [];
  let text = [];
  let table = [];
  const flushText = () => {
    if (!text.length) return;
    // Trim blank edges so spacing comes from the blocks, not stray newlines.
    const chunk = text.join('\n').replace(/^\n+|\n+$/g, '');
    if (chunk) {
      out.push(`<div style="white-space:pre-wrap; font-family:${MONO}; font-size:13px; line-height:1.5;">${escapeHtml(chunk)}</div>`);
    }
    text = [];
  };
  const flushTable = () => {
    if (!table.length) return;
    out.push(tableHtml(table));
    table = [];
  };
  for (const line of String(message).split('\n')) {
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushText();
      table.push(line);
    } else if (/^━+\s*\S/.test(line.trim())) {
      flushText();
      flushTable();
      const title = line.trim().replace(/^━+\s*/, '');
      out.push(`<div style="font-weight:bold; font-size:15px; color:#222222; margin:18px 0 6px;">${escapeHtml(title)}</div>`);
    } else {
      flushTable();
      text.push(line);
    }
  }
  flushText();
  flushTable();
  return out.join('\n');
}

function tableHtml(lines) {
  const rows = lines.map((l) =>
    l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()));
  // A markdown separator row (---, :--:) marks the row above it as the header.
  let header = null;
  if (rows.length > 1 && rows[1].every((c) => /^:?-{2,}:?$/.test(c))) {
    header = rows[0];
    rows.splice(0, 2);
  }
  const td = (c, bold) =>
    `<td style="border:1px solid #d9d9d9; padding:5px 9px; vertical-align:top;${bold ? ' font-weight:bold; background-color:#f5f5f5;' : ''}">${escapeHtml(c)}</td>`;
  const tr = (cells, bold) => `<tr>${cells.map((c) => td(c, bold)).join('')}</tr>`;
  return `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse; margin:10px 0; font-family:${MONO}; font-size:12px; line-height:1.4;">${
    header ? tr(header, true) : ''
  }${rows.map((r) => tr(r, false)).join('')}</table>`;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Strip CR/LF (header injection) and clamp. Empty -> ''.
function clean(v, max) {
  return String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

// ------------------------------------------------------------- delivery ----

// ForwardEmail REST with the 3-attempt retry proven in resizewizard-api.
// No List-Unsubscribe header. Everything this worker sends is operational or
// transactional — ops alerts, contact-form submissions — which CAN-SPAM exempts
// from the opt-out requirement, and which is nowhere near the ~5k/day threshold
// where Gmail and Yahoo require one-click unsubscribe of bulk senders.
//
// This once took an `unsubscribe` parameter that was destructured and then never
// used, so a caller passing it got no header and no error. Removed rather than
// left in place: a parameter that looks implemented is worse than an absent one.
// A product that ever does send recurring non-transactional mail sets
// `unsubscribe_url` in its KV projection and gets the footer link (see email.js).
async function sendEmail(env, { from, to, replyTo, subject, html, text, attachment, slug, lane, ctx }) {
  const auth = 'Basic ' + btoa(env.FORWARDEMAIL_API_KEY + ':');
  // Only when the HTML shows it: a client lists a picture nothing shows as an attached file.
  // Nothing a caller sends can fake the match: every lane escapes its quotes, and the brand-override
  // sanitizer drops a cid.
  const logo = html.includes(`src="${LOGO_URL}"`) ? INLINE_LOGOS.get(slug) : null;
  let withFiles = null;
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Form-encoded because that is the shape Forward Email documents (their
      // API example uses -d). A JSON body works too -- an earlier claim here
      // that JSON silently downgrades `html` to text/plain was WRONG: it came
      // from misreading Forward Email's redaction placeholder, which is always
      // `text/plain; charset=us-ascii` once a message is purged. The real type
      // is preserved in X-Original-Content-Type, and it was text/html either
      // way. Kept form-encoded to match the docs, not to fix a bug.
      const form = new URLSearchParams();
      form.set('from', from);
      form.set('to', to);
      if (replyTo) form.set('replyTo', replyTo);
      // Forward Email's API double-encodes a subject that holds U+FE0F, the emoji
      // variation selector: it encodes each non-ASCII character as an RFC 2047
      // word, then encodes that result again, so clients show the raw
      // =?UTF-8?Q?=E2=9A=A0?= text. The same subject without U+FE0F arrives
      // intact (two direct API sends, 2026-11-14). Dropping the selector only
      // loses the hint to draw the emoji in color; "⚠️" still shows as "⚠".
      form.set('subject', subject.replace(/\uFE0F/g, ''));
      form.set('html', html);
      // The text/plain alternative. This was accepted as a parameter and then
      // dropped on the floor: every renderer built one, nothing ever sent it, and
      // a comment two lanes up asserted it "ships with every block-rendered
      // message". A missing text part hurts deliverability and leaves the message
      // unreadable in text-only clients and most watch notifications.
      if (text) form.set('text', text);
      // Built once: every attempt sends the same bytes.
      if (attachment || logo) withFiles ??= jsonWithFiles(Object.fromEntries(form), attachment, logo);
      const res = await fetch('https://api.forwardemail.net/v1/emails', {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': withFiles ? 'application/json' : 'application/x-www-form-urlencoded' },
        body: withFiles ?? form,
      });
      if (res.ok && attachment) {
        // Forward Email's answer to a create quotes the whole message, file and
        // all. Reading it for the id would hold the file in memory twice more. The
        // catch is so that a sent message is never sent again.
        await res.body?.cancel().catch(() => {});
        return { ok: true };
      }
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        return { ok: true, id: body.id };
      }
      lastError = 'status ' + res.status;
      if (res.status < 500 && res.status !== 429) break; // not retryable
    } catch (e) {
      lastError = e.message;
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
  console.error('sendEmail failed:', lastError);
  // A console line is not a notification. Until now an upstream rejection --
  // Forward Email refusing the message outright -- left no trace anywhere: the
  // caller got a 502, the submitter saw an error, and nobody was told. This is
  // NOT a bounce; the bounce lane only sees messages Forward Email accepted and
  // then failed to deliver. A rejected send never reaches it.
  //
  // Reported THROUGH herald rather than written to D1 directly: the mailer is
  // the public-facing surface and deliberately holds no write handle to fleet
  // history. A scoped ingest token is the whole of its privilege.
  const report = reportSendFailure(env, { slug, lane, to, subject, reason: lastError });
  if (ctx && ctx.waitUntil) ctx.waitUntil(report); else await report;
  return { ok: false };
}

// The same fields as the form, plus the file and the logo, as JSON: `attachments` is an Array of
// Nodemailer attachment objects, which a flat form cannot carry.
//   https://forwardemail.net/en/email-api#create-outbound-smtp-email
//   https://nodemailer.com/message/attachments (filename, content, encoding, contentType)
// The logo has a `cid` too, by which the HTML shows it. Nodemailer puts such an image beside the
// HTML, in a multipart/related, and not among the attached files:
//   https://nodemailer.com/message/embedded-images
// A message may be 50 MB there, attachments included:
//   https://forwardemail.net/en/faq#what-is-the-max-email-size-limit
// A Blob of the pieces, not one long string: a single non-Latin-1 character in the
// subject would make that string two bytes a character. The base64 was checked, so
// it needs no escaping, and its `content` is last so that it can go in between.
function jsonWithFiles(fields, file, logo) {
  const attachments = [];
  if (logo) {
    attachments.push({ filename: 'logo.png', contentType: 'image/png', contentDisposition: 'inline', cid: LOGO_CID, encoding: 'base64', content: logo });
  }
  if (!file) return JSON.stringify({ ...fields, attachments });
  attachments.push({ filename: file.filename, contentType: 'application/pdf', encoding: 'base64', content: '' });
  const shell = JSON.stringify({ ...fields, attachments });
  const end = '"}]}';
  return new Blob([shell.slice(0, -end.length), file.content, end]);
}

// Best-effort, per-isolate throttle. /contact is public, so an upstream outage
// would otherwise turn every submission into its own Discord message. This does
// not bound the total across isolates -- it turns hundreds into a handful, which
// is the difference that matters when you are trying to read the channel.
const lastReported = new Map();
const REPORT_EVERY_MS = 5 * 60 * 1000;

// Exported for tests: module state must not leak between cases.
export function _resetReportThrottle() {
  lastReported.clear();
}

async function reportSendFailure(env, { slug, lane, to, subject, reason }) {
  if (!env.NOTIFY_URL || !env.NOTIFY_TOKEN) return;
  const now = Date.now();
  const key = `${slug}:${lane}`;
  if (now - (lastReported.get(key) ?? 0) < REPORT_EVERY_MS) return;
  lastReported.set(key, now);

  try {
    const res = await fetch(`${env.NOTIFY_URL}/notify/${encodeURIComponent(slug)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': env.NOTIFY_TOKEN },
      body: JSON.stringify({
        level: 'error',
        source: 'mailer',
        title: `Outbound email REJECTED — ${slug} (${lane})`,
        description:
          'Forward Email refused the message after 3 attempts, so it was never queued and ' +
          'will NOT produce a bounce. The recipient did not get it.',
        fields: [
          { name: 'Recipient', value: String(to || 'unknown') },
          { name: 'Subject', value: String(subject || '(none)') },
          { name: 'Upstream', value: String(reason || 'unknown') },
        ],
      }),
    });
    if (!res.ok) console.error('sendEmail failure report rejected:', res.status);
  } catch (e) {
    // The platform being down must never turn a send failure into an exception
    // on the request path.
    console.error('sendEmail failure report failed:', e.message);
  }
}

// ----------------------------------------------------------------- misc ----

async function getProduct(env, slug) {
  if (!env.PRODUCTS) return null;
  try {
    return await env.PRODUCTS.get('product:' + slug, 'json');
  } catch (e) {
    console.error('product lookup failed:', e.message);
    return null;
  }
}

function bearer(request) {
  const h = request.headers.get('Authorization');
  return h && h.startsWith('Bearer ') ? h.slice(7) : null;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(origin ? corsHeaders(origin) : {}),
    },
  });
}
