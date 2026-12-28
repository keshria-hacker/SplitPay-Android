/* SplitPay Gateway — HTTP API.
 *
 * Routes (JSON unless noted):
 *   GET    /healthz                       liveness probe
 *   POST   /api/v1/merchants              admin-guarded enrollment
 *   GET    /api/v1/merchant               profile + receiving accounts
 *   PUT    /api/v1/merchant/accounts      replace the receiving UPI IDs
 *   PUT    /api/v1/merchant/webhook       set the webhook URL
 *   POST   /api/v1/group-bills            create a group bill (one bill, many payers)
 *   GET    /api/v1/group-bills            recent group bills
 *   GET    /api/v1/group-bills/:id        one group bill with shares and parts
 *   POST   /api/v1/group-bills/:id/cancel cancel every share's order
 *   POST   /api/v1/group-bills/:id/reconcile  match one statement across shares
 *   GET    /api/v1/summary?from&to        daily-close totals (IST dates)
 *   GET    /api/v1/export.csv?from&to     one CSV row per part for accountants
 *   POST   /api/v1/orders                 create (or replay) a split order
 *   GET    /api/v1/orders                 recent orders
 *   GET    /api/v1/orders/:id             one order
 *   POST   /api/v1/orders/:id/cancel      cancel before reconciliation
 *   POST   /api/v1/orders/:id/reconcile   match entries or a CSV (dryRun ok)
 *   POST   /api/v1/orders/:id/observe     merchant-device alert for a part
 *   GET    /api/v1/orders/:id/stream      SSE order state
 *   GET    /api/v1/orders/:id/sessions    payment sessions for the order
 *   POST   /api/v1/orders/:id/sessions    open a session for one part
 *   GET    /api/v1/sessions/:id           one session (slot + clocks)
 *   POST   /api/v1/sessions/:id/paid      ACTIVE → PROCESSING (30 s)
 *   POST   /api/v1/sessions/:id/observed  PROCESSING → OBSERVED_SUCCESS
 *   POST   /api/v1/sessions/:id/failed    close as FAILED
 *   POST   /api/v1/sessions/:id/cancel    close as CANCELLED
 *   GET    /api/v1/order/:token           payer view (token from the QR)
 *   POST   /api/v1/order/:token/claim     payer reports a part
 *   GET    /o/:token                      payer page (HTML)
 *   *      /admin...                      operator console (HTML)
 *
 * Merchants authenticate with `X-Merchant-Key: spk_...`. The payer only
 * ever holds the order token. Enrollment requires `X-Admin-Token` when
 * SPLITPAY_ADMIN_TOKEN is configured on the server.
 */

import { createAdminConsole } from './admin.js';
import { createApiKey, merchantIdFromKey, randomToken, safeEqual, sha256 } from './auth.js';
import {
  cancelOrder,
  claimPart,
  createOrder,
  getMerchantById,
  getOrderForMerchant,
  getPublicOrder,
  insertMerchant,
  listOrders,
  merchantProfile,
  reconcileOrder,
  setMerchantAccounts,
  setMerchantWebhook,
} from './orders.js';
import {
  cancelGroupBill,
  createGroupBill,
  getGroupBillForMerchant,
  listGroupBills,
  reconcileGroupBill,
} from './groups.js';
import { ValidationError } from './money.js';
import { exportPartsCsv, reportParts, reportSummary, resolveRange } from './reports.js';
import { MAX_CSV_BYTES, parseStatement } from './statement-parser.js';
import { createPayerPage } from './payer-page.js';
import {
  cancelSession,
  createSession,
  getSession,
  listSessions,
  markFailed,
  markObserved,
  markPaid,
  sweepSessions,
} from './sessions.js';

const MAX_BODY_BYTES = 512 * 1024;
const MAX_NAME_LENGTH = 80;
const MAX_WEBHOOK_URL_LENGTH = 500;

function nowIso() {
  return new Date().toISOString();
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(payload);
}

/** Sliding one-minute window per client IP. Idle keys are evicted so a flood
 * of distinct addresses cannot grow the map without bound. */
function createRateLimiter({ max = 240, windowMs = 60_000 } = {}) {
  const buckets = new Map();
  function sweep() {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (now - bucket.start >= windowMs) buckets.delete(key);
    }
  }
  return function allow(key) {
    const now = Date.now();
    if (buckets.size > 2048) sweep();
    const bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      buckets.set(key, { start: now, count: 1 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= max;
  };
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = String(raw || '').split(',')[0].trim();
  if (first && /^[0-9a-fA-F:.]+$/.test(first)) return first;
  const remote = req.socket && req.socket.remoteAddress;
  return remote || '127.0.0.1';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Answer 413 instead of destroying the socket: a client still
        // uploading would otherwise see ECONNRESET rather than the error.
        tooLarge = true;
        chunks.length = 0;
        reject(new ValidationError('Request body is too large', 'BODY_TOO_LARGE', 413));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) return;
      if (!chunks.length) return resolve({});
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new ValidationError('Body must be a JSON object', 'INVALID_JSON'));
        }
        resolve(parsed);
      } catch {
        reject(new ValidationError('Body must be valid JSON', 'INVALID_JSON'));
      }
    });

    req.on('error', reject);
  });
}

/** Resolve the calling merchant or throw a 401/403 ValidationError. */
function requireMerchant(db, req) {
  const header = req.headers['x-merchant-key'];
  const apiKey = String(Array.isArray(header) ? header[0] : header || '').trim();
  if (!apiKey) throw new ValidationError('X-Merchant-Key header is required', 'UNAUTHORIZED', 401);

  const merchantId = merchantIdFromKey(apiKey);
  const merchant = merchantId ? getMerchantById(db, merchantId) : null;
  if (!merchant || !safeEqual(merchant.api_key_hash, sha256(apiKey))) {
    throw new ValidationError('Invalid merchant key', 'UNAUTHORIZED', 401);
  }
  return merchant;
}

function adminAuthorized(req, adminToken) {
  const header = req.headers['x-admin-token'];
  const provided = String(Array.isArray(header) ? header[0] : header || '');
  return safeEqual(sha256(provided), sha256(adminToken));
}

/**
 * Server-sent events for one order: the current state, then a frame each
 * time the status or a part changes. Nothing is ever pushed that the
 * merchant could not have read with GET /api/v1/orders/:id.
 */
const HEARTBEAT_MS = 20_000;

function streamOrder(res, initial, fetcher) {
  let started = false;
  let last = initial;
  let timer = null;
  let closed = false;
  let lastWrite = Date.now();

  function write(event, data) {
    if (closed) return;
    if (!started) {
      started = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
    }
    lastWrite = Date.now();
    res.write(`id: ${Date.now()}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function stop() {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  function tick() {
    let current;
    try {
      current = fetcher();
    } catch {
      // The order vanished or no longer belongs to this merchant: end the
      // stream rather than holding the socket open forever.
      write('error', { code: 'NOT_FOUND' });
      stop();
      if (started) res.end();
      return;
    }
    if (JSON.stringify(current) !== JSON.stringify(last)) {
      last = current;
      write('order', current);
    } else if (Date.now() - lastWrite >= HEARTBEAT_MS) {
      // A comment frame keeps idle proxies and browsers from dropping the
      // connection; the 1.5 s poll above is shorter than this, so the timer
      // rides on it rather than keeping a second interval.
      lastWrite = Date.now();
      res.write(': keep-alive\n\n');
    }
  }

  write('order', initial);
  if (!started) return; // the first write already failed; nothing to stream
  timer = setInterval(tick, 1500);
  if (timer.unref) timer.unref();

  res.on('close', stop);
  res.on('error', stop);
}

export function createGatewayApp({ db, adminToken = '', rateLimit = 240, rateLimitWindowMs } = {}) {
  if (!db) throw new Error('createGatewayApp requires a database');

  // Every handler creates JSON errors and payer pages throw HTML ones; the
  // logger must not inspect a response that already ended.
  const safeLog = (req, err) => {
    if (req && req.baseLogger) req.baseLogger(err);
    else console.error(err);
  };
  const quietReq = req => Object.assign(req, { baseLogger: () => {} });

  const allow = createRateLimiter({ max: rateLimit, windowMs: rateLimitWindowMs });
  const consoleApp = createAdminConsole({ db, adminToken, onError: safeLog, wrapErrors: true });
  const payerPage = createPayerPage({ db, onRequest: quietReq });

  return async function handle(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://gateway.local');
      // Trailing slashes are equivalent; collapse them once here.
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && path === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
        return res.end();
      }

      if (path === '/') {
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
          return res.end();
        }
        res.writeHead(303, { Location: '/admin', 'Cache-Control': 'no-store' });
        return res.end();
      }

      if (path === '/admin' || path.startsWith('/admin/')) {
        return consoleApp.handle(req, res, url, path, method);
      }

      if (path.startsWith('/o/')) {
        return payerPage.handle(req, res, url, path, method);
      }

      if (method === 'GET' && path === '/healthz') {
        return sendJson(res, 200, { ok: true, service: 'splitpay-gateway', time: nowIso() });
      }

      if (!path.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
      }

      if (!allow(clientIp(req))) {
        res.writeHead(429, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Retry-After': '60',
        });
        return res.end(JSON.stringify({ error: 'Too many requests', code: 'RATE_LIMITED' }));
      }

      // ── enrollment ──────────────────────────────────────────────
      if (path === '/api/v1/merchants') {
        if (method !== 'POST') {
          res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
          return res.end();
        }
        if (adminToken && !adminAuthorized(req, adminToken)) {
          throw new ValidationError('Invalid admin token', 'UNAUTHORIZED', 401);
        }

        const body = await readBody(req);
        const name = String(body.name ?? '')
          .replace(/[\u0000-\u001f\u007f]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, MAX_NAME_LENGTH);
        if (!name) throw new ValidationError('name is required', 'INVALID_NAME');

        const webhookUrl = String(body.webhookUrl ?? '').trim();
        if (webhookUrl && !/^https?:\/\//i.test(webhookUrl)) {
          throw new ValidationError('webhookUrl must be an http(s) URL', 'INVALID_WEBHOOK_URL');
        }

        const merchantId = randomToken(6);
        const apiKey = createApiKey(merchantId);
        const webhookSecret = randomToken(24);
        insertMerchant(db, {
          id: merchantId,
          name,
          apiKeyHash: sha256(apiKey),
          webhookSecret,
          webhookUrl: webhookUrl.slice(0, MAX_WEBHOOK_URL_LENGTH),
        });

        return sendJson(res, 201, {
          merchantId,
          name,
          apiKey,
          webhookSecret,
          note: 'Add receiving accounts with PUT /api/v1/merchant/accounts before creating orders.',
        });
      }

      // ── payer view (order token only) ───────────────────────────
      if (path.startsWith('/api/v1/order/')) {
        const match = /^\/api\/v1\/order\/([A-Za-z0-9_-]+)(\/claim)?$/.exec(path);
        if (!match) throw new ValidationError('Order not found', 'NOT_FOUND', 404);
        const token = match[1];

        if (!match[2]) {
          if (method !== 'GET') {
            res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
            return res.end();
          }
          return sendJson(res, 200, getPublicOrder(db, token));
        }

        if (method !== 'POST') {
          res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
          return res.end();
        }
        const body = await readBody(req);
        return sendJson(res, 200, claimPart(db, {
          token,
          partNo: body.partNo,
          utr: body.utr,
          txnRef: body.txnRef,
          approvalRef: body.approvalRef,
          claimedVia: body.via,
          source: 'payer',
        }));
      }

      // ── merchant routes ─────────────────────────────────────────
      const isMerchantRoute = path === '/api/v1/merchant'
        || path.startsWith('/api/v1/merchant/')
        || path === '/api/v1/orders'
        || path.startsWith('/api/v1/orders/')
        || path === '/api/v1/group-bills'
        || path.startsWith('/api/v1/group-bills/')
        || path === '/api/v1/summary'
        || path === '/api/v1/export.csv'
        || path.startsWith('/api/v1/sessions/');
      if (!isMerchantRoute) {
        throw new ValidationError('Not found', 'NOT_FOUND', 404);
      }

      const merchant = requireMerchant(db, req);

      if (path === '/api/v1/merchant') {
        if (method !== 'GET') {
          res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
          return res.end();
        }
        return sendJson(res, 200, merchantProfile(db, merchant.id));
      }

      if (path === '/api/v1/merchant/accounts') {
        if (method !== 'PUT') {
          res.writeHead(405, { Allow: 'PUT', 'Cache-Control': 'no-store' });
          return res.end();
        }
        const body = await readBody(req);
        return sendJson(res, 200, setMerchantAccounts(db, merchant.id, body.accounts));
      }

      if (path === '/api/v1/merchant/webhook') {
        if (method !== 'PUT') {
          res.writeHead(405, { Allow: 'PUT', 'Cache-Control': 'no-store' });
          return res.end();
        }
        const body = await readBody(req);
        return sendJson(res, 200, setMerchantWebhook(db, merchant.id, {
          url: body.url,
          rotateSecret: body.rotateSecret === true,
        }));
      }

      // Daily close: date-ranged summary and the accountant's part-level CSV.
      if (path === '/api/v1/summary' || path === '/api/v1/export.csv') {
        if (method !== 'GET') {
          res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
          return res.end();
        }
        const from = url.searchParams.get('from');
        const to = url.searchParams.get('to');
        if (path === '/api/v1/summary') {
          return sendJson(res, 200, reportSummary(db, { from, to, merchantId: merchant.id }));
        }
        const range = resolveRange({ from, to });
        const rows = reportParts(db, { from: range.from, to: range.to, merchantId: merchant.id });
        const body = Buffer.from(exportPartsCsv(rows), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
          'Content-Disposition': `attachment; filename="splitpay-parts-${range.from}-to-${range.to}.csv"`,
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(body);
      }

      // Group bills: one bill split between named participants. Every share
      // is an ordinary order underneath, so all existing order routes apply.
      const groupMatch = /^\/api\/v1\/group-bills(?:\/([A-Za-z0-9_-]+)(?:\/(cancel|reconcile))?)?$/.exec(path);
      if (groupMatch) {
        const groupId = groupMatch[1] || '';
        const action = groupMatch[2] || '';

        if (!groupId) {
          if (method === 'POST') {
            const body = await readBody(req);
            const result = createGroupBill(db, merchant.id, body);
            return sendJson(res, result.created ? 201 : 200, result.group);
          }
          if (method === 'GET') {
            return sendJson(res, 200, {
              groupBills: listGroupBills(db, merchant.id, { limit: url.searchParams.get('limit') }),
            });
          }
          res.writeHead(405, { Allow: 'GET, POST', 'Cache-Control': 'no-store' });
          return res.end();
        }

        if (!action) {
          if (method !== 'GET') {
            res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
            return res.end();
          }
          return sendJson(res, 200, getGroupBillForMerchant(db, merchant.id, groupId));
        }

        if (method !== 'POST') {
          res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
          return res.end();
        }

        if (action === 'cancel') {
          return sendJson(res, 200, cancelGroupBill(db, merchant.id, groupId));
        }

        const body = await readBody(req);
        let entries = body.entries;
        let warnings, skipped;
        if (body.csv != null && String(body.csv).trim() !== '') {
          const csv = String(body.csv);
          if (Buffer.byteLength(csv, 'utf8') > MAX_CSV_BYTES) {
            throw new ValidationError('Statement file is larger than 256 KB', 'STATEMENT_TOO_LARGE');
          }
          const parsed = parseStatement(csv);
          entries = parsed.entries;
          warnings = parsed.warnings;
          skipped = parsed.skipped;
        }
        const reconciled = reconcileGroupBill(db, merchant.id, groupId, entries, {
          dryRun: body.dryRun === true, fromFile: warnings !== undefined,
        });
        return sendJson(res, 200, warnings === undefined ? reconciled : { ...reconciled, warnings, skipped });
      }

      if (path === '/api/v1/orders') {
        if (method === 'POST') {
          const body = await readBody(req);
          const result = createOrder(db, merchant.id, body);
          return sendJson(res, result.created ? 201 : 200, result.order);
        }
        if (method === 'GET') {
          return sendJson(res, 200, {
            orders: listOrders(db, merchant.id, { limit: url.searchParams.get('limit') }),
          });
        }
        res.writeHead(405, { Allow: 'GET, POST', 'Cache-Control': 'no-store' });
        return res.end();
      }

      // Payment sessions (YouPI Phase 1): the slot queue and its two clocks.
      const sessionMatch = /^\/api\/v1\/sessions\/(ses_[A-Za-z0-9-]+)(?:\/(paid|observed|failed|cancel))?$/.exec(path);
      if (sessionMatch) {
        const sessionId = sessionMatch[1];
        const action = sessionMatch[2] || '';

        // Timers run on wall-clock time, so settle them before answering.
        sweepSessions(db);

        const session = getSession(db, sessionId);
        // A session is only visible to the merchant whose order owns it.
        getOrderForMerchant(db, merchant.id, session.orderId);

        if (!action) {
          if (method !== 'GET') {
            res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
            return res.end();
          }
          return sendJson(res, 200, session);
        }
        if (method !== 'POST') {
          res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
          return res.end();
        }

        if (action === 'paid') return sendJson(res, 200, markPaid(db, sessionId));
        if (action === 'observed') return sendJson(res, 200, markObserved(db, sessionId));
        if (action === 'failed') return sendJson(res, 200, markFailed(db, sessionId));
        return sendJson(res, 200, cancelSession(db, sessionId));
      }

      const orderMatch = /^\/api\/v1\/orders\/([A-Za-z0-9_-]+)(?:\/(cancel|reconcile|observe|stream|sessions))?$/.exec(path);
      if (!orderMatch) throw new ValidationError('Not found', 'NOT_FOUND', 404);
      const orderId = orderMatch[1];
      const action = orderMatch[2] || '';

      if (!action) {
        if (method !== 'GET') {
          res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
          return res.end();
        }
        return sendJson(res, 200, getOrderForMerchant(db, merchant.id, orderId));
      }

      if (action === 'stream') {
        if (method !== 'GET') {
          res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
          return res.end();
        }
        // Resolve once up front so a bad id is an honest 404, not a 200 stream.
        const initial = getOrderForMerchant(db, merchant.id, orderId);
        return streamOrder(res, initial, () => getOrderForMerchant(db, merchant.id, orderId));
      }

      if (action === 'sessions') {
        const order = getOrderForMerchant(db, merchant.id, orderId);

        if (method === 'GET') {
          sweepSessions(db);
          return sendJson(res, 200, { sessions: listSessions(db, { orderId }) });
        }
        if (method !== 'POST') {
          res.writeHead(405, { Allow: 'GET, POST', 'Cache-Control': 'no-store' });
          return res.end();
        }

        const body = await readBody(req);
        const partNo = Number(body.partNo);
        const part = order.parts.find(p => p.partNo === partNo);
        if (!part) throw new ValidationError('Part not found', 'NOT_FOUND', 404);

        sweepSessions(db);
        return sendJson(res, 201, createSession(db, {
          orderId,
          partNo: part.partNo,
          accountVpa: part.accountVpa,
          amountPaise: part.amountPaise,
        }));
      }

      if (method !== 'POST') {
        res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        return res.end();
      }

      if (action === 'cancel') {
        return sendJson(res, 200, cancelOrder(db, merchant.id, orderId));
      }

      if (action === 'observe') {
        // Only a merchant who can read the order may alert on its parts.
        getOrderForMerchant(db, merchant.id, orderId);
        const body = await readBody(req);
        return sendJson(res, 200, claimPart(db, {
          orderId,
          partNo: body.partNo,
          utr: body.utr,
          txnRef: body.txnRef,
          approvalRef: body.approvalRef,
          claimedVia: body.via,
          source: 'merchant_observer',
        }));
      }

      // reconcile
      const body = await readBody(req);
      let entries = body.entries;
      let warnings, skipped;

      if (body.csv != null && String(body.csv).trim() !== '') {
        const csv = String(body.csv);
        if (Buffer.byteLength(csv, 'utf8') > MAX_CSV_BYTES) {
          throw new ValidationError('Statement file is larger than 256 KB', 'STATEMENT_TOO_LARGE');
        }
        const parsed = parseStatement(csv);
        entries = parsed.entries;
        warnings = parsed.warnings;
        skipped = parsed.skipped;
      }

      const reconciled = reconcileOrder(db, merchant.id, orderId, entries, {
        dryRun: body.dryRun === true, fromFile: warnings !== undefined,
      });
      return sendJson(res, 200, warnings === undefined ? reconciled : { ...reconciled, warnings, skipped });
    } catch (err) {
      const status = Number(err && err.statusCode) || 500;
      if (status >= 500) console.error('[gateway]', err);
      // The rest of an oversized upload was never read; do not reuse the socket.
      if (err && err.code === 'BODY_TOO_LARGE') res.setHeader('Connection', 'close');
      if (res.headersSent) {
        try { res.end(); } catch { /* already closed */ }
        return;
      }
      return sendJson(res, status, {
        error: status >= 500 ? 'Internal server error' : String(err && err.message || 'Request failed'),
        code: (err && err.code) || (status >= 500 ? 'INTERNAL' : 'INVALID'),
      });
    }
  };
}
