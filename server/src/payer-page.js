/* SplitPay Gateway — the public payer page (WS-5).
 *
 * `GET /o/:token` is the only page in this service a customer ever sees. It is
 * rendered entirely on the server: no <script>, no inline style, no cookie, no
 * analytics, no payer account. The order token in the URL is the only
 * credential, so the page is `noindex`, sends `Referrer-Policy: no-referrer`,
 * and a CSP whose default-src is 'none'.
 *
 * What it is for: a payer without the app can read the plan, pay each part on
 * its own (tap a link or scan a server-drawn QR), and report a part they have
 * already paid. Once the order is reported — or reconciled against the bank
 * statement — the same page renders a receipt, and `?format=json` serves the
 * same facts to a machine.
 *
 * What it must never imply: that a report is settlement. The wording says
 * "reported" until the merchant's statement matches the part.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { escapeHtml } from './admin.js';
import { MAX_PART_PAISE, paiseToString } from './money.js';
import { buildPartUri, claimPart, getPublicOrder, NotFoundError } from './orders.js';
import { cancelSession, getSession, listSessions, markPaid } from './sessions.js';
import { qrSvg } from './qr.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const PAGE_PATH = /^\/o\/([a-f0-9]{32})$/;
const CLAIM_PATH = /^\/o\/([a-f0-9]{32})\/claim$/;
const SESSION_ACTION_PATH = /^\/o\/([a-f0-9]{32})\/session$/;
const MAX_FORM_BYTES = 8 * 1024;
// The plan's budget for this page: 30 page views per IP per minute.
const PAGE_WINDOW_MS = 60_000;
const PAGE_MAX = 30;
// A payer has at most a handful of parts; ten reports an hour is generous and
// still not a useful oracle for guessing a token.
const CLAIM_WINDOW_MS = 60 * 60_000;
const CLAIM_MAX = 10;
// Slot updates are rarer than claims; five an hour per connection is plenty.
const SESSION_MAX = 5;

const HTML_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; "
    + "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

const ORDER_STATUS_TEXT = {
  CREATED: 'Waiting for payment',
  PARTIALLY_OBSERVED: 'Partly reported',
  OBSERVED: 'Every part reported',
  RECONCILED: 'Reconciled against the statement',
  CANCELLED: 'Cancelled',
};

const PART_STATUS_TEXT = {
  PENDING: 'Waiting',
  OBSERVED: 'Reported',
  RECONCILED: 'Reconciled',
};

const SESSION_STATUS_TEXT = {
  INITIATED: 'Queued',
  ACTIVE: 'Your turn',
  PROCESSING: 'Payment being confirmed',
  OBSERVED_SUCCESS: 'Confirmed',
  FAILED: 'Not confirmed',
  EXPIRED: 'Timed out',
  CANCELLED: 'Cancelled',
};

const EVIDENCE_TEXT = {
  0: 'No report yet',
  1: 'Reported by the payer',
  2: 'Seen on the merchant\u2019s device',
  3: 'Matched to the bank statement',
};

const CLAIM_ERRORS = {
  INVALID_UTR: 'A UTR is exactly 12 digits, as shown in your UPI app.',
  INVALID_TXN_REF: 'A UPI reference is 12–35 characters with no spaces.',
  INVALID_APPROVAL_REF: 'An approval reference is 12–35 characters with no spaces.',
  REFERENCE_ALREADY_USED: 'That UTR is already recorded on another part of this order.',
  ORDER_CANCELLED: 'This order was cancelled. Please do not pay it.',
  NOT_FOUND: 'That part is not on this order.',
  RATE_LIMITED: 'Too many reports from this connection. Try again in an hour.',
  SESSION_NOT_ACTIVE: 'Your turn has not started yet. Wait until the slot opens on the merchant\u2019s side.',
  SESSION_EXPIRED: 'That slot timed out. Ask the merchant for a new one.',
  SESSION_CLOSED: 'That slot is already finished.',
  INVALID_CLAIMED_VIA: 'That report could not be read.',
  INVALID: 'That report could not be read.',
};

// ─── helpers ──────────────────────────────────────────────────────

/** ₹1,23,456.00 — Indian grouping, from integer paise, never a float. */
function money(paise) {
  const [whole, fraction] = paiseToString(paise).split('.');
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3 : last3;
  return `₹${grouped}.${fraction}`;
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function clientIp(req) {
  return String(req.socket?.remoteAddress || 'unknown');
}

/** Fixed-window limiter keyed by client IP, same shape as app.js. */
function createLimiter({ windowMs, max }) {
  const hits = new Map();
  function sweep(now) {
    for (const [key, bucket] of hits) {
      if (now - bucket.start >= windowMs) hits.delete(key);
    }
  }
  return function allow(ip) {
    const now = Date.now();
    if (hits.size > 2048) sweep(now);
    const bucket = hits.get(ip);
    if (!bucket || now - bucket.start >= windowMs) {
      hits.set(ip, { start: now, count: 1 });
      return true;
    }
    bucket.count++;
    return bucket.count <= max;
  };
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_FORM_BYTES) {
        reject(new Error('FORM_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    });
    req.on('error', reject);
  });
}

/**
 * A cross-site form post against a public page is always an attack in
 * progress: there is no cookie, so nothing legitimate needs to POST here from
 * another origin. Same-origin navigations send no Origin header at all.
 */
function crossSite(req) {
  const origin = req.headers.origin;
  const host = String(req.headers.host || '');
  if (origin) {
    try {
      return new URL(origin).host !== host;
    } catch {
      return true;
    }
  }
  return String(req.headers['sec-fetch-site'] || '') === 'cross-site';
}

function sendHtml(res, status, html, retryAfter = 0) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    ...HTML_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    ...(retryAfter ? { 'Retry-After': String(retryAfter) } : {}),
  });
  res.end(body);
}

function sendJson(res, status, value) {
  const payload = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  res.end(payload);
}

function redirect(res, location) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Content-Length': 0 });
  res.end();
}

// ─── layout ───────────────────────────────────────────────────────

function layout({ title, body }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/o/static/receipt.css">
</head>
<body>
<main class="page">
${body}
</main>
<footer class="foot">
  <p>SplitPay never holds money. A report here tells the merchant you paid;
  only their bank statement can confirm it.</p>
</footer>
</body>
</html>`;
}

function noticeBlock({ notice, error }) {
  if (error) {
    const text = CLAIM_ERRORS[error] || 'That did not work. Check the details and try again.';
    return `<p class="banner warn" role="alert">${escapeHtml(text)}</p>`;
  }
  if (notice === 'notified') {
    return '<p class="banner ok" role="status">Thanks — the merchant knows you have paid. '
      + 'They still confirm it against their bank statement.</p>';
  }
  if (notice === 'claimed') {
    return '<p class="banner ok" role="status">Thanks — your report is with the merchant. '
      + 'It is not settlement yet: they confirm it against their bank statement.</p>';
  }
  return '';
}

function errorPage({ title, message, status, retryAfter = 0 }) {
  return {
    status,
    retryAfter,
    html: layout({
      title,
      body: `<h1>${escapeHtml(title)}</h1>
<p class="lede">${escapeHtml(message)}</p>`,
    }),
  };
}

// ─── sections ─────────────────────────────────────────────────────

function headerBlock(order) {
  const cancelled = order.status === 'CANCELLED';
  return `<header class="head">
  <p class="eyebrow">Payment request</p>
  <h1>${escapeHtml((order.merchant && order.merchant.name) || 'Merchant')}</h1>
  ${order.group ? `<p class="share-for">Share for <strong>${escapeHtml(order.group.participantName)}</strong>
    <span class="meta">· person ${escapeHtml(String(order.group.participantPosition))} of ${escapeHtml(String(order.group.participantCount))}</span></p>` : ''}
  <p class="amount">${escapeHtml(money(order.amountPaise))}</p>
  <p class="status"><span class="badge s-${escapeHtml(String(order.status).toLowerCase())}">${
    escapeHtml(ORDER_STATUS_TEXT[order.status] || order.status)}</span></p>
  <p class="meta">${order.partsCount} ${order.partsCount === 1 ? 'part' : 'parts'}
    ${order.note ? '· ' + escapeHtml(order.note) : ''}
    · ${escapeHtml(formatTime(order.createdAt))}</p>
  <p class="ref mono">${escapeHtml(order.id)}</p>
</header>
${cancelled ? `<p class="banner warn" role="alert">This order was cancelled
on ${escapeHtml(formatTime(order.updatedAt))}. Do not pay it.</p>` : ''}`;
}

function progressBlock(order) {
  return `<section class="progress">
  <progress value="${order.partsObserved}" max="${order.partsCount}">${
    escapeHtml(`${order.partsObserved} of ${order.partsCount} parts reported`)}</progress>
  <p class="meta">Reported ${escapeHtml(money(order.observedPaise))}
    · Reconciled ${escapeHtml(money(order.reconciledPaise))}
    of ${escapeHtml(money(order.amountPaise))}</p>
</section>`;
}

function partsBlock(order) {
  const rows = order.parts.map(part => {
    const evidence = EVIDENCE_TEXT[part.evidenceLevel || 0] || EVIDENCE_TEXT[0];
    return `<tr>
      <td data-label="Part">${part.partNo}</td>
      <td data-label="Amount" class="num">${escapeHtml(money(part.amountPaise))}</td>
      <td data-label="Paid to" class="mono">${escapeHtml(part.accountVpa)}</td>
      <td data-label="Status"><span class="badge s-${escapeHtml(String(part.status).toLowerCase())}">${
        escapeHtml(PART_STATUS_TEXT[part.status] || part.status)}</span></td>
      <td data-label="Evidence">${escapeHtml(evidence)}</td>
      <td data-label="UTR" class="mono">${escapeHtml(part.utr || '—')}</td>
    </tr>`;
  }).join('');

  return `<h2>Parts</h2>
<table class="parts">
  <thead><tr><th>Part</th><th>Amount</th><th>Paid to</th><th>Status</th><th>Evidence</th><th>UTR</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function payBlock(order, token) {
  const open = order.parts.filter(part => part.status !== 'RECONCILED');
  if (!open.length || order.status === 'CANCELLED') return '';

  const links = open.map(part => `<li>
    <span class="pay-label"><strong>Part ${part.partNo}</strong> · ${escapeHtml(money(part.amountPaise))}
      <span class="mono small">→ ${escapeHtml(part.accountVpa)}</span></span>
    <a class="button" href="${escapeHtml(buildPartUri({
      merchantName: (order.merchant && order.merchant.name) || '',
      account: part.accountVpa,
      amountPaise: part.amountPaise,
      note: order.note,
      partNo: part.partNo,
      partsCount: order.partsCount,
    }))}">Pay ${escapeHtml(money(part.amountPaise))}</a>
  </li>`).join('');

  const codes = open.map(part => {
    let svg = '';
    try {
      svg = qrSvg(buildPartUri({
        merchantName: (order.merchant && order.merchant.name) || '',
        account: part.accountVpa,
        amountPaise: part.amountPaise,
        note: order.note,
        partNo: part.partNo,
        partsCount: order.partsCount,
      }), { scale: 3, border: 3, label: `UPI code for part ${part.partNo}` });
    } catch {
      // A pathological UPI ID can exceed the encoder's capacity; the link
      // above still works, so the page degrades instead of failing.
      svg = '<p class="hint">Open the link on your phone to pay this part.</p>';
    }
    return `<figure class="qr">
      ${svg}
      <figcaption>Part ${part.partNo} · ${escapeHtml(money(part.amountPaise))}</figcaption>
    </figure>`;
  }).join('');

  return `<h2>Pay</h2>
<p class="lede">Each part is its own UPI payment of ${escapeHtml(money(MAX_PART_PAISE))} or less,
so no single transfer crosses into the MDR band. Pay only the parts you can cover now —
the rest stay open.</p>
<ul class="pay">${links}</ul>
<details class="scan">
  <summary>Scan the code instead</summary>
  <div class="qrs">${codes}</div>
</details>
<p class="fine">This page never asks for your UPI PIN, card, or bank login, and SplitPay
cannot see your account.</p>`;
}

function claimBlock(order, token) {
  const open = order.parts.filter(part => part.status !== 'RECONCILED');
  if (!open.length || order.status === 'CANCELLED') return '';

  const options = open.map(part => {
    const suffix = part.status === 'OBSERVED' ? ' (already reported)' : '';
    return `<option value="${part.partNo}">Part ${part.partNo} · ${
      escapeHtml(money(part.amountPaise))}${suffix}</option>`;
  }).join('');

  return `<h2>Already paid?</h2>
<form method="post" action="/o/${token}/claim" class="claim">
  <label>Which part did you pay?
    <select name="partNo" required>${options}</select>
  </label>
  <label>UTR from your UPI app <span class="hint">12 digits, optional but it helps a lot</span>
    <input name="utr" inputmode="numeric" autocomplete="off" maxlength="12" pattern="\\d{12}" placeholder="402312345678">
  </label>
  <label>UPI reference <span class="hint">optional</span>
    <input name="txnRef" autocomplete="off" maxlength="35" placeholder="YX1234567890">
  </label>
  <button type="submit">I have paid this part</button>
  <p class="hint">This tells the merchant you paid. It does not settle the part by itself —
  only their bank statement does.</p>
</form>`;
}

/** The receipt is only meaningful once every part is reported. */
export function receiptFor(order) {
  if (order.status !== 'OBSERVED' && order.status !== 'RECONCILED') return null;
  return {
    available: true,
    issuedAt: order.updatedAt,
    orderId: order.id,
    merchant: (order.merchant && order.merchant.name) || '',
    amount: order.amount,
    amountPaise: order.amountPaise,
    reportedAmount: order.observedAmount,
    reportedPaise: order.observedPaise,
    reconciledAmount: order.reconciledAmount,
    reconciledPaise: order.reconciledPaise,
    settled: order.status === 'RECONCILED',
    parts: order.parts.map(part => ({
      partNo: part.partNo,
      amount: part.amount,
      amountPaise: part.amountPaise,
      status: part.status,
      evidenceLevel: part.evidenceLevel,
      utr: part.utr,
      txnRef: part.txnRef,
      reportedAt: part.claimedAt,
      reconciledAt: part.reconciledAt,
    })),
  };
}

function receiptBlock(order, token) {
  const receipt = receiptFor(order);
  if (!receipt) return '';

  const rows = receipt.parts.map(part => `<tr>
    <td data-label="Part">${part.partNo}</td>
    <td data-label="Amount" class="num">${escapeHtml(money(part.amountPaise))}</td>
    <td data-label="UTR" class="mono">${escapeHtml(part.utr || '—')}</td>
    <td data-label="Evidence">${escapeHtml(EVIDENCE_TEXT[part.evidenceLevel || 0] || '')}</td>
    <td data-label="Reported" class="small">${escapeHtml(part.reportedAt ? formatTime(part.reportedAt) : '—')}</td>
    <td data-label="Reconciled" class="small">${escapeHtml(part.reconciledAt ? formatTime(part.reconciledAt) : '—')}</td>
  </tr>`).join('');

  return `<section class="receipt" id="receipt">
  <h2>Receipt</h2>
  <dl class="facts">
    <div><dt>Order</dt><dd class="mono">${escapeHtml(receipt.orderId)}</dd></div>
    <div><dt>Merchant</dt><dd>${escapeHtml(receipt.merchant)}</dd></div>
    <div><dt>Amount</dt><dd>${escapeHtml(money(receipt.amountPaise))}</dd></div>
    <div><dt>Reported</dt><dd>${escapeHtml(money(receipt.reportedPaise))}</dd></div>
    <div><dt>Reconciled</dt><dd>${escapeHtml(money(receipt.reconciledPaise))}</dd></div>
    <div><dt>Issued</dt><dd>${escapeHtml(formatTime(receipt.issuedAt))}</dd></div>
  </dl>
  <table class="parts">
    <thead><tr><th>Part</th><th>Amount</th><th>UTR</th><th>Evidence</th><th>Reported</th><th>Reconciled</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <p class="fine">${receipt.settled
    ? 'Every part was matched against the merchant\u2019s bank statement.'
    : 'The merchant has not yet matched these payments against a bank statement.'}
    <a href="/o/${token}?format=json">Machine-readable version</a>.</p>
</section>`;
}

// ─── page ─────────────────────────────────────────────────────────

function sessionBlock(order, token, sessions) {
  if (!sessions || !sessions.length || order.status === 'CANCELLED') return '';
  const rows = sessions.map(session => {
    const waiting = session.status === 'INITIATED' || session.status === 'ACTIVE';
    const controls = waiting ? `<form method="post" action="/o/${token}/session" class="slot-actions">
      <input type="hidden" name="sessionId" value="${escapeHtml(session.id)}">
      <button type="submit" name="action" value="paid">I have paid</button>
      <button type="submit" name="action" value="cancel" class="secondary">Cancel</button>
    </form>` : '<span class="meta">No action left on this slot.</span>';
    return `<li>
      <span class="pay-label"><strong>Part ${escapeHtml(String(session.partNo))}</strong> · ${escapeHtml(money(session.amountPaise))}
        <span class="mono small">→ ${escapeHtml(session.accountVpa)}</span></span>
      <span class="badge s-${escapeHtml(String(session.status).toLowerCase())}">${escapeHtml(SESSION_STATUS_TEXT[session.status] || session.status)}</span>
      ${controls}
    </li>`;
  }).join('');
  return `<h2>Payment slots</h2>
<p class="meta">A slot is your turn to pay on a receiving account. Saying you have paid does not
confirm it — the merchant still checks their bank statement.</p>
<ul class="slots">${rows}</ul>`;
}

function renderOrderPage(order, { token, notice, error, sessions }) {
  return layout({
    title: `${money(order.amountPaise)} to ${(order.merchant && order.merchant.name) || 'merchant'}`,
    body: `${headerBlock(order)}
${noticeBlock({ notice, error })}
${progressBlock(order)}
${partsBlock(order)}
${payBlock(order, token)}
${sessionBlock(order, token, sessions)}
${claimBlock(order, token)}
${receiptBlock(order, token)}`,
  });
}

// ─── app ──────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} o.db
 */
export function createPayerPage({ db, onRequest = req => req }) {
  if (!db) throw new Error('createPayerPage requires a database');
  const allowPage = createLimiter({ windowMs: PAGE_WINDOW_MS, max: PAGE_MAX });
  const allowClaim = createLimiter({ windowMs: CLAIM_WINDOW_MS, max: CLAIM_MAX });
  const allowSession = createLimiter({ windowMs: CLAIM_WINDOW_MS, max: SESSION_MAX });
  let css = null;

  function servedCss() {
    if (css === null) css = readFileSync(join(PUBLIC_DIR, 'receipt.css'));
    return css;
  }

  function page(req, res, url, token) {
    if (!allowPage(clientIp(req))) {
      const { status, html, retryAfter } = errorPage({
        status: 429,
        title: 'Too many requests',
        message: 'This link has been opened a lot from this connection. Wait a minute and try again.',
        retryAfter: PAGE_WINDOW_MS / 1000,
      });
      return sendHtml(res, status, html, retryAfter);
    }

    let order;
    try {
      order = getPublicOrder(db, token);
    } catch {
      const { status, html } = errorPage({
        status: 404,
        title: 'Link not found',
        message: 'This payment link is not valid. Ask the merchant for a fresh one.',
      });
      return sendHtml(res, status, html);
    }

    if (url.searchParams.get('format') === 'json') {
      return sendJson(res, 200, { ...order, receipt: receiptFor(order) });
    }

    const error = String(url.searchParams.get('err') || '');
    const notice = url.searchParams.get('claimed') ? 'claimed'
      : url.searchParams.get('notified') ? 'notified' : '';
    let sessions = [];
    try {
      sessions = listSessions(db, { orderId: order.id, limit: 20 });
    } catch {
      sessions = [];
    }
    // A rejected report still leaves a perfectly good page to look at, so the
    // error is a banner, not a 4xx on the order itself.
    return sendHtml(res, 200, renderOrderPage(order, { token, notice, error, sessions }));
  }

  async function claim(req, res, token) {
    if (!allowClaim(clientIp(req))) {
      const { status, html, retryAfter } = errorPage({
        status: 429,
        title: 'Too many reports',
        message: 'Too many reports came from this connection. Try again in an hour.',
        retryAfter: CLAIM_WINDOW_MS / 1000,
      });
      return sendHtml(res, status, html, retryAfter);
    }
    if (crossSite(req)) {
      const { status, html } = errorPage({
        status: 403,
        title: 'Blocked',
        message: 'Reports must be sent from this page.',
      });
      return sendHtml(res, status, html);
    }

    let form;
    try {
      form = await readForm(req);
    } catch {
      return redirect(res, `/o/${token}?err=INVALID`);
    }

    try {
      claimPart(db, {
        token,
        partNo: form.partNo,
        utr: form.utr,
        txnRef: form.txnRef,
        claimedVia: 'payer_web',
        source: 'payer',
      });
      return redirect(res, `/o/${token}?claimed=1`);
    } catch (err) {
      const code = err && err.code ? String(err.code) : 'INVALID';
      return redirect(res, `/o/${token}?err=${encodeURIComponent(code)}`);
    }
  }

  async function sessionAction(req, res, token) {
    if (!allowSession(clientIp(req))) {
      const { status, html, retryAfter } = errorPage({
        status: 429,
        title: 'Too many updates',
        message: 'Too many updates came from this connection. Try again in an hour.',
        retryAfter: CLAIM_WINDOW_MS / 1000,
      });
      return sendHtml(res, status, html, retryAfter);
    }
    if (crossSite(req)) {
      const { status, html } = errorPage({
        status: 403,
        title: 'Blocked',
        message: 'Updates must be sent from this page.',
      });
      return sendHtml(res, status, html);
    }

    let form;
    try {
      form = await readForm(req);
    } catch {
      return redirect(res, `/o/${token}?err=INVALID`);
    }

    try {
      // The token is the only credential here, so the session must belong to
      // this order — an unknown id reads exactly like one on another order.
      const order = getPublicOrder(db, token);
      const session = getSession(db, String(form.sessionId || ''));
      if (session.orderId !== order.id) throw new NotFoundError('Session not found');
      if (form.action === 'cancel') {
        cancelSession(db, session.id);
        return redirect(res, `/o/${token}`);
      }
      markPaid(db, session.id);
      return redirect(res, `/o/${token}?notified=1`);
    } catch (err) {
      if (err instanceof NotFoundError) {
        const { status, html } = errorPage({
          status: 404,
          title: 'Link not found',
          message: 'This payment link is not valid. Ask the merchant for a fresh one.',
        });
        return sendHtml(res, status, html);
      }
      const code = err && err.code ? String(err.code) : 'INVALID';
      return redirect(res, `/o/${token}?err=${encodeURIComponent(code)}`);
    }
  }

  async function handle(req, res, url, path, method) {
    req = onRequest(req) || req;
    if (path === '/o/static/receipt.css') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        return res.end();
      }
      const body = servedCss();
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      return res.end(method === 'HEAD' ? undefined : body);
    }

    const claimMatch = CLAIM_PATH.exec(path);
    if (claimMatch) {
      if (method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' });
        return res.end();
      }
      return claim(req, res, claimMatch[1]);
    }

    const sessionMatch = SESSION_ACTION_PATH.exec(path);
    if (sessionMatch) {
      if (method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' });
        return res.end();
      }
      return sessionAction(req, res, sessionMatch[1]);
    }

    const pageMatch = PAGE_PATH.exec(path);
    if (pageMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        return res.end();
      }
      return page(req, res, url, pageMatch[1]);
    }

    const { status, html } = errorPage({
      status: 404,
      title: 'Link not found',
      message: 'This payment link is not valid. Ask the merchant for a fresh one.',
    });
    return sendHtml(res, status, html);
  }

  return { handle };
}
