/* SplitPay Gateway — server-rendered admin console (WS-2a).
 *
 * Deliberately dependency-free: HTML strings from template helpers, one small
 * stylesheet, one small script that is pure progressive enhancement. Every
 * read-only page works with JavaScript disabled.
 *
 * Auth
 *   The operator signs in with SPLITPAY_ADMIN_TOKEN (the same value the
 *   enrollment API uses). A successful sign-in mints a random session id that
 *   lives in memory with a 12 h TTL — a restart signs everyone out, which is
 *   the right trade for a self-hosted v1.
 *
 *   Cookie: sp_admin=…; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=43200
 *   (Secure whenever the request arrived over HTTPS.)
 *
 * CSRF
 *   Double submit inside the session: every mutating form carries the
 *   session's csrf token in a hidden field and the POST handler compares it
 *   before touching the database. The token never appears in a URL.
 *
 * Escaping
 *   Nothing from the database or a form is interpolated raw — escapeHtml()
 *   every value, exactly like the WebView rule in the app.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApiKey, randomToken, safeEqual, sha256 } from './auth.js';
import { nowIso } from './db.js';
import { ValidationError, paiseToString } from './money.js';
import {
  cancelOrder,
  createOrder,
  getOrderById,
  insertMerchant,
  listAllOrders,
  listMerchants,
  merchantProfile,
  reconcileOrder,
  setMerchantAccounts,
  setMerchantWebhook,
} from './orders.js';
import { MAX_CSV_BYTES, parseStatement } from './statement-parser.js';

const COOKIE = 'sp_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
// A 256 KB statement is form-encoded (%, + escapes multiply it), so the
// form cap has to sit well above the CSV cap.
const MAX_FORM_BYTES = 1024 * 1024;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC_FILES = {
  '/admin/static/admin.css': ['admin.css', 'text/css; charset=utf-8'],
  '/admin/static/admin.js': ['admin.js', 'text/javascript; charset=utf-8'],
};

// ─── helpers ──────────────────────────────────────────────────────

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const money = paise => '₹' + paiseToString(paise);

function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

const STATUS_LABEL = {
  CREATED: 'Waiting',
  PARTIALLY_OBSERVED: 'Partly reported',
  OBSERVED: 'Reported',
  RECONCILED: 'Reconciled',
  CANCELLED: 'Cancelled',
  PENDING: 'Not reported',
  DELIVERED: 'Delivered',
  FAILED: 'Failed',
};

// Parts and deliveries share PENDING, but "Not reported" is wrong for a
// queued webhook, so the outbox gets its own vocabulary.
const WEBHOOK_LABEL = { PENDING: 'Queued', DELIVERED: 'Delivered', FAILED: 'Failed' };

const label = status => STATUS_LABEL[status] || String(status || '');

const badge = (status, labels = STATUS_LABEL) =>
  `<span class="badge s-${escapeHtml(String(status || '').toLowerCase())}">` +
  `${escapeHtml(labels[status] || String(status || ''))}</span>`;

const csrfField = session => `<input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">`;

function isSecure(req) {
  if (req.socket && req.socket.encrypted) return true;
  return String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

function clientIp(req) {
  return String(req.socket?.remoteAddress || 'unknown');
}

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
  return '';
}

function sessionCookie(id, req, maxAgeSeconds) {
  const cookie = `${COOKIE}=${id}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
  return isSecure(req) ? cookie + '; Secure' : cookie;
}

/** Form body → plain object. URLSearchParams does the percent-decoding. */
function readForm(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_FORM_BYTES) {
        reject(new ValidationError('That form is too large', 'FORM_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(Object.fromEntries(new URLSearchParams(text)));
    });
    req.on('error', reject);
  });
}

function sendHtml(res, status, html, extraHeaders = {}) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; " +
      "img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(body);
}

function redirect(res, location) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Content-Length': 0 });
  res.end();
}

function csvCell(value) {
  let text = String(value ?? '');
  // A note is merchant-supplied: never let a spreadsheet treat it as a formula.
  if (/^[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

// ─── layout ───────────────────────────────────────────────────────

function layout({ title, session, active = '', body, notice = '', error = '' }) {
  const nav = session ? `
    <nav class="nav">
      <a href="/admin"${active === 'home' ? ' class="on"' : ''}>Overview</a>
      <a href="/admin/orders"${active === 'orders' ? ' class="on"' : ''}>Orders</a>
      <a href="/admin/merchants"${active === 'merchants' ? ' class="on"' : ''}>Merchants</a>
      <a href="/admin/accounts"${active === 'accounts' ? ' class="on"' : ''}>Accounts</a>
      <a href="/admin/statements"${active === 'statements' ? ' class="on"' : ''}>Statements</a>
      <a href="/admin/webhooks"${active === 'webhooks' ? ' class="on"' : ''}>Webhooks</a>
      <a href="/admin/export.csv">Export CSV</a>
      <form method="post" action="/admin/logout" class="inline">
        ${csrfField(session)}
        <button class="link" type="submit">Sign out</button>
      </form>
    </nav>` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} · SplitPay</title>
<link rel="stylesheet" href="/admin/static/admin.css">
</head>
<body>
<header class="topbar">
  <a class="brand" href="/admin">SplitPay <span>gateway</span></a>
  ${nav}
</header>
<main>
  ${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ''}
  ${error ? `<p class="alert">${escapeHtml(error)}</p>` : ''}
  ${body}
</main>
<footer class="foot">
  Claims and alerts are never settlement. Only a statement-matched part is reconciled.
</footer>
<script src="/admin/static/admin.js" defer></script>
</body>
</html>`;
}

function loginPage(message = '') {
  return layout({
    title: 'Sign in',
    session: null,
    body: `
<section class="card narrow">
  <h1>Sign in</h1>
  <p class="muted">Use the admin token this gateway was started with
    (<code>SPLITPAY_ADMIN_TOKEN</code>).</p>
  ${message ? `<p class="alert">${escapeHtml(message)}</p>` : ''}
  <form method="post" action="/admin/login">
    <label for="token">Admin token</label>
    <input id="token" name="token" type="password" autocomplete="current-password" required autofocus>
    <button type="submit">Sign in</button>
  </form>
</section>`,
  });
}

function table(headers, rows, empty = 'Nothing here yet.') {
  if (!rows.length) return `<p class="muted">${escapeHtml(empty)}</p>`;
  return `<div class="scroll"><table>
  <thead><tr>${headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
  <tbody>${rows.join('')}</tbody>
</table></div>`;
}

function orderRows(orders) {
  return orders.map(o => `<tr>
    <td class="nowrap">${escapeHtml(formatTime(o.createdAt))}</td>
    <td><a href="/admin/orders/${encodeURIComponent(o.id)}">${escapeHtml(o.id.slice(4).toUpperCase())}</a></td>
    <td>${escapeHtml((o.merchant && o.merchant.name) || '—')}</td>
    <td class="num">${escapeHtml(money(o.amountPaise))}</td>
    <td class="num">${o.partsObserved}/${o.partsCount}</td>
    <td class="num">${o.partsReconciled}/${o.partsCount}</td>
    <td>${badge(o.status)}</td>
  </tr>`);
}

// ─── console ──────────────────────────────────────────────────────

/**
 * Build the admin console handler.
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} o.db
 * @param {string} o.adminToken
 */
export function createAdminConsole({ db, adminToken = '' }) {
  if (!db) throw new Error('createAdminConsole requires a database');

  /** id → { csrf, expires } */
  const sessions = new Map();
  const loginHits = new Map();
  let lastSweep = 0;

  /** Expired sessions are not just invisible — drop them so the map stays small. */
  function sweepSessions(now) {
    if (now - lastSweep < 60_000) return;
    lastSweep = now;
    for (const [id, session] of sessions) {
      if (session.expires <= now) sessions.delete(id);
    }
  }

  function currentSession(req) {
    sweepSessions(Date.now());
    const id = readCookie(req, COOKIE);
    if (!id) return null;
    const found = sessions.get(id);
    if (!found) return null;
    if (found.expires <= Date.now()) {
      sessions.delete(id);
      return null;
    }
    return { id, csrf: found.csrf };
  }

  function allowLogin(ip) {
    const now = Date.now();
    const bucket = loginHits.get(ip);
    if (!bucket || now - bucket.start >= LOGIN_WINDOW_MS) {
      loginHits.set(ip, { start: now, count: 1 });
      return true;
    }
    bucket.count++;
    return bucket.count <= LOGIN_MAX_ATTEMPTS;
  }

  // ── data helpers ────────────────────────────────────────────────

  function deliveries({ orderId = null, limit = 50 } = {}) {
    const where = orderId ? 'WHERE d.order_id = ?' : '';
    const params = orderId ? [orderId, limit] : [limit];
    return db.prepare(`
      SELECT d.*, o.merchant_id, m.name AS merchant_name
      FROM webhook_deliveries d
      JOIN orders o ON o.id = d.order_id
      LEFT JOIN merchants m ON m.id = o.merchant_id
      ${where}
      ORDER BY d.created_at DESC
      LIMIT ?
    `).all(...params);
  }

  /** SplitPay is an India product, so "today" means IST, not UTC. */
  function istDay(value) {
    const t = Date.parse(value);
    if (!Number.isFinite(t)) return '';
    return new Date(t + (5.5 * 60 * 60 * 1000)).toISOString().slice(0, 10);
  }

  function todayTotals(orders) {
    const today = istDay(new Date().toISOString());
    const totals = { claimed: 0, observed: 0, reconciled: 0 };
    orders.forEach(o => {
      if (istDay(o.createdAt) !== today) return;
      totals.observed += o.observedPaise;
      totals.reconciled += o.reconciledPaise;
      o.parts.forEach(p => { if ((p.evidenceLevel || 0) >= 1) totals.claimed += p.amountPaise; });
    });
    return totals;
  }

  // ── GET pages ───────────────────────────────────────────────────

  function dashboard(session) {
    const orders = listAllOrders(db, { limit: 200 });
    const totals = todayTotals(orders);
    const open = orders.filter(o => o.status === 'CREATED' || o.status === 'PARTIALLY_OBSERVED' ||
      o.status === 'OBSERVED');

    return layout({
      title: 'Overview',
      session,
      active: 'home',
      body: `
<h1>Today <span class="muted">(IST)</span></h1>
<div class="stats">
  <div class="stat"><span>Claimed</span><strong>${escapeHtml(money(totals.claimed))}</strong></div>
  <div class="stat"><span>Reported</span><strong>${escapeHtml(money(totals.observed))}</strong></div>
  <div class="stat"><span>Reconciled</span><strong>${escapeHtml(money(totals.reconciled))}</strong></div>
</div>
<p class="muted">${open.length} open ${open.length === 1 ? 'order' : 'orders'} of ${orders.length} loaded.</p>
<h2>Recent orders</h2>
${table(['Created', 'Order', 'Merchant', 'Amount', 'Reported', 'Reconciled', 'Status'], orderRows(orders.slice(0, 12)), 'No orders yet — create one from Merchants, then Orders.')}
<p><a class="button" href="/admin/orders/new">New order</a></p>`,
    });
  }

  function ordersPage(session, url) {
    const status = String(url.searchParams.get('status') || '');
    const merchantId = String(url.searchParams.get('merchant') || '');
    const orders = listAllOrders(db, { limit: 300, status: status || null, merchantId: merchantId || null });
    const merchants = listMerchants(db);

    const options = ['<option value="">All merchants</option>'].concat(merchants.map(m =>
      `<option value="${escapeHtml(m.id)}"${m.id === merchantId ? ' selected' : ''}>${escapeHtml(m.name)}</option>`));
    const statuses = ['', 'CREATED', 'PARTIALLY_OBSERVED', 'OBSERVED', 'RECONCILED', 'CANCELLED'];
    const statusOptions = statuses.map(s =>
      `<option value="${s}"${s === status ? ' selected' : ''}>${escapeHtml(s ? label(s) : 'Any status')}</option>`);

    return layout({
      title: 'Orders',
      session,
      active: 'orders',
      body: `
<h1>Orders</h1>
<form method="get" action="/admin/orders" class="filters">
  <label>Merchant <select name="merchant">${options.join('')}</select></label>
  <label>Status <select name="status">${statusOptions.join('')}</select></label>
  <button type="submit">Filter</button>
  <a class="button ghost" href="/admin/orders/new">New order</a>
  <a class="button ghost" href="/admin/export.csv${merchantId ? '?merchant=' + encodeURIComponent(merchantId) : ''}">Export this filter</a>
</form>
${table(['Created', 'Order', 'Merchant', 'Amount', 'Reported', 'Reconciled', 'Status'], orderRows(orders), 'No orders match that filter.')}`,
    });
  }

  function orderDetail(session, orderId, notice) {
    const order = getOrderById(db, orderId);
    if (!order) return { status: 404, html: layout({
      title: 'Not found', session, active: 'orders',
      body: '<h1>Order not found</h1><p><a href="/admin/orders">Back to orders</a></p>',
    }) };

    const parts = order.parts.map(p => `<tr>
      <td class="num">${p.partNo}</td>
      <td class="num">${escapeHtml(money(p.amountPaise))}</td>
      <td class="mono">${escapeHtml(p.accountVpa)}</td>
      <td>${badge(p.status)}</td>
      <td class="num">L${Number(p.evidenceLevel || 0)}</td>
      <td class="mono">${escapeHtml(p.utr || '—')}</td>
      <td class="mono">${escapeHtml(p.txnRef || '—')}</td>
      <td class="nowrap">${escapeHtml(p.claimedAt ? formatTime(p.claimedAt) : '—')}</td>
    </tr>`);

    const events = [];
    events.push({ at: order.createdAt, text: 'Order created' });
    order.parts.forEach(p => {
      if (p.claimedAt) events.push({ at: p.claimedAt, text: `Part ${p.partNo} reported via ${p.claimedVia || p.source || 'unknown'}` });
      if (p.reconciledAt) events.push({ at: p.reconciledAt, text: `Part ${p.partNo} reconciled against a statement` });
    });
    deliveries({ orderId: order.id }).forEach(d => {
      const deliveryState = (WEBHOOK_LABEL[d.status] || d.status).toLowerCase();
      events.push({ at: d.created_at, text: `${d.event} webhook ${deliveryState} (${d.attempts} attempts)` });
    });
    events.sort((a, b) => String(a.at).localeCompare(String(b.at)));

    const canCancel = order.status !== 'CANCELLED' && order.status !== 'RECONCILED';

    return {
      status: 200,
      html: layout({
        title: `Order ${order.id.slice(4).toUpperCase()}`,
        session,
        active: 'orders',
        notice,
        body: `
<p class="crumbs"><a href="/admin/orders">Orders</a> / ${escapeHtml(order.id.slice(4).toUpperCase())}</p>
<h1>${escapeHtml(money(order.amountPaise))} ${badge(order.status)}</h1>
<p class="muted">
  ${escapeHtml((order.merchant && order.merchant.name) || '')} ·
  ${order.partsCount} ${order.partsCount === 1 ? 'part' : 'parts'} ·
  created ${escapeHtml(formatTime(order.createdAt))}
  ${order.note ? '· ' + escapeHtml(order.note) : ''}
</p>
<p class="muted">Reported ${escapeHtml(money(order.observedPaise))} · Reconciled ${escapeHtml(money(order.reconciledPaise))}</p>
<p class="actions">
  ${order.status === 'CANCELLED' ? '' : `<a class="button" href="/admin/statements?order=${encodeURIComponent(order.id)}">Import statement</a>`}
  <a class="button ghost" href="/admin/orders/${encodeURIComponent(order.id)}">Refresh</a>
  ${canCancel ? `<form method="post" action="/admin/orders/${encodeURIComponent(order.id)}/cancel" class="inline"
      data-confirm="Cancel this order? Parts already reconciled block this.">
    ${csrfField(session)}
    <button class="danger" type="submit">Cancel order</button>
  </form>` : ''}
</p>
<h2>Parts</h2>
${table(['#', 'Amount', 'Account', 'Status', 'Evidence', 'UTR', 'Txn ref', 'Reported'], parts)}
<h2>Timeline</h2>
<ol class="timeline">
  ${events.map(e => `<li><time>${escapeHtml(formatTime(e.at))}</time> ${escapeHtml(e.text)}</li>`).join('')}
</ol>`,
      }),
    };
  }

  function newOrderPage(session, error) {
    const merchants = listMerchants(db);
    if (!merchants.length) {
      return layout({
        title: 'New order', session, active: 'orders', error,
        body: '<h1>New order</h1><p class="muted">Enroll a merchant first.</p>' +
          '<p><a class="button" href="/admin/merchants">Merchants</a></p>',
      });
    }
    const options = merchants.map(m =>
      `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)} (${m.accounts.length} accounts)</option>`);
    return layout({
      title: 'New order', session, active: 'orders', error,
      body: `
<h1>New order</h1>
<form method="post" action="/admin/orders">
  ${csrfField(session)}
  <label>Merchant <select name="merchantId" required>${options.join('')}</select></label>
  <label>Amount (₹) <input name="amountRupees" inputmode="decimal" required placeholder="e.g. 4500"></label>
  <label>Note <input name="note" maxlength="100" placeholder="e.g. Invoice 214"></label>
  <label>Parts <input name="partCount" inputmode="numeric" placeholder="optional"></label>
  <button type="submit">Create order</button>
</form>
<p class="muted">Parts are whole rupees at or below ₹1,999 and sum exactly to the total.</p>`,
    });
  }

  function merchantsPage(session, issued) {
    const merchants = listMerchants(db);
    const rows = merchants.map(m => `<tr>
      <td>${escapeHtml(m.name)}</td>
      <td class="mono">${escapeHtml(m.id)}</td>
      <td class="num">${m.accounts.length}</td>
      <td class="mono">${escapeHtml(m.webhookUrl || '—')}</td>
      <td><a href="/admin/accounts?merchant=${encodeURIComponent(m.id)}">Accounts</a></td>
    </tr>`);

    const issuedBlock = issued ? `<section class="card">
      <h2>Save these now</h2>
      <p class="alert">The merchant key and webhook secret are shown once and never again.</p>
      <dl class="keys">
        <dt>Merchant ID</dt><dd class="mono">${escapeHtml(issued.merchantId)}</dd>
        <dt>API key</dt><dd class="mono">${escapeHtml(issued.apiKey)}</dd>
        <dt>Webhook secret</dt><dd class="mono">${escapeHtml(issued.webhookSecret)}</dd>
      </dl>
      <p class="muted">Enter the API key in the app under Receive → Connected mode.</p>
    </section>` : '';

    return layout({
      title: 'Merchants', session, active: 'merchants',
      body: `${issuedBlock}
<h1>Merchants</h1>
${table(['Name', 'ID', 'Accounts', 'Webhook'], rows, 'No merchants yet — enroll one below.')}
<h2>Enroll a merchant</h2>
<form method="post" action="/admin/merchants">
  ${csrfField(session)}
  <label>Business name <input name="name" maxlength="80" required placeholder="e.g. Sharma Traders"></label>
  <label>Webhook URL <input name="webhookUrl" type="url" placeholder="https://… (optional)"></label>
  <button type="submit">Create merchant</button>
</form>`,
    });
  }

  function accountsPage(session, url, notice, error) {
    const merchants = listMerchants(db);
    const selected = String(url.searchParams.get('merchant') || '') || (merchants[0] ? merchants[0].id : '');
    const merchant = merchants.find(m => m.id === selected) || null;

    const options = merchants.map(m =>
      `<option value="${escapeHtml(m.id)}"${m.id === selected ? ' selected' : ''}>${escapeHtml(m.name)}</option>`);

    const body = merchant ? `
<form method="get" action="/admin/accounts" class="filters">
  <label>Merchant <select name="merchant" data-autosubmit>${options.join('')}</select></label>
  <noscript><button type="submit">Show</button></noscript>
</form>
<form method="post" action="/admin/accounts">
  ${csrfField(session)}
  <input type="hidden" name="merchantId" value="${escapeHtml(merchant.id)}">
  <label>Receiving UPI IDs — one per line, first is primary</label>
  <textarea name="accounts" rows="8" spellcheck="false" placeholder="primary@bank&#10;second@bank">${escapeHtml(merchant.accounts.join('\n'))}</textarea>
  <button type="submit">Save accounts</button>
</form>
<p class="muted">Reorder by moving lines. At most 12 accounts; the first one goes into the QR.</p>`
      : '<p class="muted">Enroll a merchant first.</p>';

    return layout({
      title: 'Accounts', session, active: 'accounts', notice, error,
      body: `<h1>Receiving accounts</h1>${body}`,
    });
  }

  function webhooksPage(session, notice) {
    const merchants = listMerchants(db);
    const merchantOptions = merchants.map(m =>
      `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`);
    const merchantRows = merchants.map(m => `<tr>
      <td>${escapeHtml(m.name)}</td>
      <td class="mono">${escapeHtml(m.webhookUrl || '—')}</td>
      <td><a href="/admin/accounts?merchant=${encodeURIComponent(m.id)}">Accounts</a></td>
    </tr>`);

    const rows = deliveries({ limit: 50 }).map(d => `<tr>
      <td class="nowrap">${escapeHtml(formatTime(d.created_at))}</td>
      <td>${escapeHtml(d.event)}</td>
      <td><a href="/admin/orders/${encodeURIComponent(d.order_id)}">${escapeHtml(String(d.order_id).slice(4).toUpperCase())}</a></td>
      <td>${badge(d.status, WEBHOOK_LABEL)}</td>
      <td class="num">${d.attempts}</td>
      <td class="mono small">${escapeHtml(d.last_error || '—')}</td>
      <td><form method="post" action="/admin/webhooks/${encodeURIComponent(d.id)}/replay" class="inline">
        ${csrfField(session)}
        <button class="ghost" type="submit">Replay</button>
      </form></td>
    </tr>`);

    return layout({
      title: 'Webhooks', session, active: 'webhooks', notice,
      body: `<h1>Webhooks</h1>
<h2>Delivery URL</h2>
${table(['Merchant', 'Webhook URL', ''], merchantRows, 'Enroll a merchant first.')}
${merchants.length ? `<form method="post" action="/admin/webhooks" class="filters">
  ${csrfField(session)}
  <label>Merchant <select name="merchantId" required>${merchantOptions.join('')}</select></label>
  <label class="grow">URL <input name="url" type="url" placeholder="https://shop.example.com/splitpay-hook"></label>
  <button type="submit">Save URL</button>
</form>
<p class="muted">Save an empty URL to stop deliveries. Rotating the signing secret is API-only.</p>` : ''}
<h2>Deliveries</h2>
${table(['Queued', 'Event', 'Order', 'Status', 'Attempts', 'Last error', ''], rows, 'No deliveries yet. Set a webhook URL to start.')}
<p class="muted">Replaying resets the outbox row to PENDING with a fresh backoff; the body is re-sent byte-for-byte.</p>`,
    });
  }

  function statementsPage(session, url, notice, error) {
    const requested = String(url.searchParams.get('order') || '');
    const orders = listAllOrders(db, { limit: 200 }).filter(o => o.status !== 'CANCELLED');
    if (!orders.length) {
      return layout({
        title: 'Statements', session, active: 'statements', notice, error,
        body: '<h1>Import a statement</h1><p class="muted">Create an order first.</p>',
      });
    }
    const options = orders.map(o =>
      `<option value="${escapeHtml(o.id)}"${o.id === requested ? ' selected' : ''}>` +
      `${escapeHtml(`${money(o.amountPaise)} · ${o.id.slice(4).toUpperCase()} · ${(o.merchant && o.merchant.name) || ''}`)}</option>`);

    return layout({
      title: 'Import statement', session, active: 'statements', notice, error,
      body: `
<h1>Import a bank statement</h1>
<form method="post" action="/admin/statements">
  ${csrfField(session)}
  <label>Order <select name="orderId" required>${options.join('')}</select></label>
  <label>Statement (CSV or TSV, or one &quot;amount UTR&quot; per line)</label>
  <input type="file" id="statement-file" accept=".csv,.tsv,text/csv,text/tab-separated-values" data-target="statement-text">
  <textarea id="statement-text" name="statement" rows="10" spellcheck="false"
    placeholder="Date,Narration,Deposit Amt&#10;01/10/2026,UPI/123456789012/SHARMA,1666"></textarea>
  <div class="row">
    <button type="submit" name="action" value="preview">Preview matches</button>
    <span class="muted">Nothing is written until you commit.</span>
  </div>
</form>
<p class="muted">Header aliases are detected automatically (amount/credit/deposit, utr/ref/rrn,
date, narration). Debits are skipped; an unreadable row is reported, never dropped.</p>`,
    });
  }

  function previewPage(session, { orderId, statement, result }) {
    const rows = [];
    result.matched.forEach(m => rows.push(`<tr class="ok">
      <td class="num">${escapeHtml(money(m.amountPaise))}</td>
      <td>Will reconcile part ${m.partNo}</td>
      <td class="mono">${escapeHtml(m.utr || '—')}</td>
    </tr>`));
    result.ambiguous.forEach(a => rows.push(`<tr class="warn">
      <td class="num">${escapeHtml(money(a.amountPaise))}</td>
      <td>Ambiguous — parts ${escapeHtml(a.candidates.join(', '))} all match</td>
      <td class="mono">${escapeHtml(a.utr || '—')}</td>
    </tr>`));
    result.unmatched.forEach(u => rows.push(`<tr class="grey">
      <td class="num">${escapeHtml(money(u.amountPaise))}</td>
      <td>No open part matches</td>
      <td class="mono">${escapeHtml(u.utr || '—')}</td>
    </tr>`));
    (result.warnings || []).forEach(w => rows.push(`<tr class="warn">
      <td class="num">line ${escapeHtml(w.line)}</td>
      <td>${escapeHtml(w.message)}</td>
      <td></td>
    </tr>`));

    return layout({
      title: 'Preview', session, active: 'statements',
      body: `
<p class="crumbs"><a href="/admin/statements">Statements</a> / preview</p>
<h1>${result.matched.length} will match</h1>
<p class="muted">${result.ambiguous.length} ambiguous · ${result.unmatched.length} unmatched ·
  ${(result.warnings || []).length} unreadable. Nothing has been written yet.</p>
${table(['Amount', 'Decision', 'UTR'], rows, 'No credit rows in that statement.')}
<form method="post" action="/admin/statements" class="inline">
  ${csrfField(session)}
  <input type="hidden" name="orderId" value="${escapeHtml(orderId)}">
  <input type="hidden" name="action" value="commit">
  <textarea name="statement" class="hidden" aria-hidden="true">${escapeHtml(statement)}</textarea>
  <button type="submit"${result.matched.length ? '' : ' disabled'}>
    Commit ${result.matched.length} ${result.matched.length === 1 ? 'match' : 'matches'}
  </button>
  <a class="button ghost" href="/admin/orders/${encodeURIComponent(orderId)}">Cancel</a>
</form>`,
    });
  }

  // ── POST handlers ───────────────────────────────────────────────

  async function handleLogin(req, res) {
    if (!allowLogin(clientIp(req))) {
      return sendHtml(res, 429, loginPage('Too many sign-in attempts. Wait fifteen minutes and try again.'));
    }
    const form = await readForm(req);
    const provided = String(form.token || '');
    if (!provided || !safeEqual(sha256(provided), sha256(adminToken))) {
      return sendHtml(res, 401, loginPage('That token is not valid.'));
    }
    const id = randomToken(32);
    sessions.set(id, { csrf: randomToken(32), expires: Date.now() + SESSION_TTL_MS });
    res.setHeader('Set-Cookie', sessionCookie(id, req, Math.floor(SESSION_TTL_MS / 1000)));
    return redirect(res, '/admin');
  }

  async function handlePost(req, res, url, path, session) {
    const form = await readForm(req);

    if (!safeEqual(sha256(String(form.csrf || '')), sha256(session.csrf))) {
      return sendHtml(res, 403, layout({
        title: 'Rejected', session,
        body: '<h1>That form expired</h1><p><a href="/admin">Back to the console</a></p>',
      }));
    }

    if (path === '/admin/logout') {
      sessions.delete(session.id);
      res.setHeader('Set-Cookie', sessionCookie('', req, 0));
      return redirect(res, '/admin');
    }

    if (path === '/admin/merchants') {
      const name = String(form.name ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
      if (!name) {
        return sendHtml(res, 400, merchantsPage(session, null));
      }
      const webhookUrl = String(form.webhookUrl ?? '').trim();
      if (webhookUrl && !/^https?:\/\//i.test(webhookUrl)) {
        return sendHtml(res, 400, layout({
          title: 'Merchants', session, active: 'merchants',
          error: 'Webhook URL must start with http:// or https://',
          body: '<h1>Merchants</h1>',
        }));
      }
      const merchantId = randomToken(6);
      const apiKey = createApiKey(merchantId);
      const webhookSecret = randomToken(24);
      insertMerchant(db, {
        id: merchantId,
        name,
        apiKeyHash: sha256(apiKey),
        webhookSecret,
        webhookUrl: webhookUrl.slice(0, 500),
      });
      return sendHtml(res, 201, merchantsPage(session, { merchantId, apiKey, webhookSecret }));
    }

    if (path === '/admin/orders') {
      const merchantId = String(form.merchantId || '');
      const amountRupees = String(form.amountRupees || '').trim();
      try {
        const profile = merchantProfile(db, merchantId);
        if (!profile) throw new ValidationError('Unknown merchant', 'UNKNOWN_MERCHANT');
        const result = createOrder(db, merchantId, {
          amountRupees,
          note: String(form.note || ''),
          partCount: String(form.partCount || '').trim() || undefined,
        });
        return redirect(res, `/admin/orders/${encodeURIComponent(result.order.id)}`);
      } catch (err) {
        const html = newOrderPage(session, err.message);
        return sendHtml(res, err.statusCode || 400, html);
      }
    }

    const cancelMatch = /^\/admin\/orders\/([A-Za-z0-9_]+)\/cancel$/.exec(path);
    if (cancelMatch) {
      const order = getOrderById(db, cancelMatch[1]);
      if (!order) return redirect(res, '/admin/orders');
      try {
        cancelOrder(db, order.merchant.id, order.id);
      } catch (err) {
        return sendHtml(res, err.statusCode || 400, layout({
          title: 'Order', session, active: 'orders', error: err.message,
          body: `<p><a href="/admin/orders/${encodeURIComponent(order.id)}">Back to the order</a></p>`,
        }));
      }
      return redirect(res, `/admin/orders/${encodeURIComponent(order.id)}`);
    }

    if (path === '/admin/webhooks') {
      try {
        setMerchantWebhook(db, String(form.merchantId || ''), { url: String(form.url || '') });
      } catch (err) {
        return sendHtml(res, err.statusCode || 400, layout({
          title: 'Webhooks', session, active: 'webhooks', error: err.message,
          body: '<p><a href="/admin/webhooks">Back to webhooks</a></p>',
        }));
      }
      return redirect(res, '/admin/webhooks');
    }

    if (path === '/admin/accounts') {
      const merchantId = String(form.merchantId || '');
      const accounts = String(form.accounts || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      try {
        setMerchantAccounts(db, merchantId, accounts);
        return redirect(res, `/admin/accounts?merchant=${encodeURIComponent(merchantId)}`);
      } catch (err) {
        return sendHtml(res, err.statusCode || 400, layout({
          title: 'Accounts', session, active: 'accounts', error: err.message,
          body: `<p><a href="/admin/accounts?merchant=${encodeURIComponent(merchantId)}">Back to accounts</a></p>`,
        }));
      }
    }

    const replayMatch = /^\/admin\/webhooks\/([A-Za-z0-9-]+)\/replay$/.exec(path);
    if (replayMatch) {
      db.prepare(`
        UPDATE webhook_deliveries
        SET status = 'PENDING', attempts = 0, next_attempt_at = ?, last_error = NULL
        WHERE id = ?
      `).run(nowIso(), replayMatch[1]);
      return redirect(res, '/admin/webhooks');
    }

    if (path === '/admin/statements') {
      const orderId = String(form.orderId || '');
      const order = getOrderById(db, orderId);
      if (!order) {
        return sendHtml(res, 404, layout({
          title: 'Statement', session, active: 'statements',
          error: 'That order does not exist.', body: '<h1>Import a bank statement</h1>',
        }));
      }

      const statement = String(form.statement || '');
      if (!statement.trim()) {
        return sendHtml(res, 400, statementsPage(session, url, '', 'Paste a statement or choose a file first.'));
      }
      if (Buffer.byteLength(statement, 'utf8') > MAX_CSV_BYTES) {
        return sendHtml(res, 400, statementsPage(session, url, '', 'That statement is larger than 256 KB.'));
      }

      let entries;
      let warnings = [];
      try {
        const parsed = parseLinesOrCsv(statement);
        entries = parsed.entries;
        warnings = parsed.warnings;
      } catch (err) {
        return sendHtml(res, 400, statementsPage(session, url, '', err.message));
      }

      const commit = String(form.action || 'preview') === 'commit';
      try {
        const result = reconcileOrder(db, order.merchant.id, order.id, entries, { dryRun: !commit });
        if (!commit) {
          return sendHtml(res, 200, previewPage(session, { orderId, statement, result: { ...result, warnings } }));
        }
        const matched = result.reconciled.length;
        return redirect(res, `/admin/orders/${encodeURIComponent(orderId)}?matched=${matched}`);
      } catch (err) {
        return sendHtml(res, err.statusCode || 400, layout({
          title: 'Statement', session, active: 'statements', error: err.message,
          body: `<p><a href="/admin/statements?order=${encodeURIComponent(orderId)}">Back to the statement form</a></p>`,
        }));
      }
    }

    return sendHtml(res, 404, layout({
      title: 'Not found', session, body: '<h1>Not found</h1><p><a href="/admin">Console</a></p>',
    }));
  }

  /**
   * A file is CSV/TSV; a paste box may still hold "amount UTR" lines. A
   * header-ish first row goes straight to the CSV parser; anything else is
   * tried as simple lines first and then as CSV, so neither format is a
   * dead end.
   */
  function parseLinesOrCsv(text) {
    const firstLine = text.split(/\r?\n/).find(line => line.trim()) || '';
    const headerish = /\b(amount|credit|deposit|debit|withdrawal|narration|description|particulars|date|utr|ref|rrn|balance)\b/i;
    if (headerish.test(firstLine) && /[,\t]/.test(firstLine)) return parseStatement(text);
    try {
      return { entries: parseSimpleLines(text), warnings: [] };
    } catch {
      return parseStatement(text);
    }
  }

  function parseSimpleLines(text) {
    const lines = String(text).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) throw new ValidationError('Paste at least one statement line', 'EMPTY_STATEMENT');
    if (lines.length > 200) throw new ValidationError('Too many statement lines', 'TOO_MANY_ENTRIES');
    return lines.map((line, i) => {
      const tokens = line.split(/[,\s]+/).filter(Boolean);
      const amount = tokens[0];
      if (!/^\d{1,7}(\.\d{1,2})?$/.test(amount || '')) {
        throw new ValidationError(`Line ${i + 1}: expected "amount [UTR]"`, 'INVALID_STATEMENT');
      }
      const utr = tokens.slice(1).find(t => /^\d{12}$/.test(t));
      return { amountRupees: amount, utr };
    });
  }

  function exportOrders(res, url) {
    const merchantId = String(url.searchParams.get('merchant') || '');
    const orders = listAllOrders(db, { limit: 500, merchantId: merchantId || null });
    const header = ['created_at', 'order_id', 'merchant', 'amount_inr', 'status',
      'parts', 'parts_reported', 'parts_reconciled', 'note'];
    const lines = [header.map(csvCell).join(',')];
    orders.forEach(o => lines.push([
      o.createdAt,
      o.id,
      (o.merchant && o.merchant.name) || '',
      paiseToString(o.amountPaise),
      o.status,
      o.partsCount,
      o.partsObserved,
      o.partsReconciled,
      o.note || '',
    ].map(csvCell).join(',')));

    const body = Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment; filename="splitpay-orders.csv"',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  }

  // ── dispatch ────────────────────────────────────────────────────

  async function handle(req, res, url, path, method) {
    if (STATIC_FILES[path]) {
      const [file, type] = STATIC_FILES[path];
      try {
        const body = readFileSync(join(PUBLIC_DIR, file));
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Length': body.length,
          'Cache-Control': 'public, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(body);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
    }

    // No token configured means no console. Never fall open.
    if (!adminToken) {
      return sendHtml(res, 503, layout({
        title: 'Console disabled',
        session: null,
        body: `<section class="card narrow">
          <h1>Console disabled</h1>
          <p class="alert">SPLITPAY_ADMIN_TOKEN is not set on this server.</p>
          <p class="muted">Start the gateway with a token to enable enrollment and the console.</p>
        </section>`,
      }));
    }

    try {
      if (path === '/admin/login') {
        if (method === 'POST') return await handleLogin(req, res);
        if (currentSession(req)) return redirect(res, '/admin');
        return sendHtml(res, 200, loginPage());
      }

      const session = currentSession(req);
      if (!session) {
        if (method !== 'GET') {
          return sendHtml(res, 401, loginPage('Sign in first.'));
        }
        return sendHtml(res, 200, loginPage());
      }

      if (method === 'POST') return await handlePost(req, res, url, path, session);
      if (method !== 'GET') {
        return sendHtml(res, 405, layout({ title: 'Method', session, body: '<h1>Method not allowed</h1>' }));
      }

      if (path === '/admin') return sendHtml(res, 200, dashboard(session));
      if (path === '/admin/orders') return sendHtml(res, 200, ordersPage(session, url));
      if (path === '/admin/orders/new') return sendHtml(res, 200, newOrderPage(session, ''));

      const orderMatch = /^\/admin\/orders\/([A-Za-z0-9_]+)$/.exec(path);
      if (orderMatch) {
        const notice = url.searchParams.get('matched') != null
          ? `Reconciled ${url.searchParams.get('matched')} part(s).`
          : '';
        const page = orderDetail(session, orderMatch[1], notice);
        return sendHtml(res, page.status, page.html);
      }

      if (path === '/admin/merchants') return sendHtml(res, 200, merchantsPage(session, null));
      if (path === '/admin/accounts') return sendHtml(res, 200, accountsPage(session, url, ''));
      if (path === '/admin/webhooks') return sendHtml(res, 200, webhooksPage(session, ''));
      if (path === '/admin/statements') return sendHtml(res, 200, statementsPage(session, url, ''));
      if (path === '/admin/export.csv') return exportOrders(res, url);

      return sendHtml(res, 404, layout({
        title: 'Not found', session,
        body: '<h1>Not found</h1><p><a href="/admin">Back to the console</a></p>',
      }));
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[admin]', err);
      return sendHtml(res, status, layout({
        title: 'Error',
        session: currentSession(req),
        error: status >= 500 ? 'Something went wrong on the server.' : err.message,
        body: '<p><a href="/admin">Back to the console</a></p>',
      }));
    }
  }

  return { handle };
}
