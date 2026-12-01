/* YouPI Phase 1 — payment sessions: the receiving-account slot queue.
 *
 * Two invariants are load-bearing and are checked at both levels:
 *   • one open session per receiving account (schema index + queue logic)
 *   • one session per order part
 * and two clocks, tested with an injected `nowMs` so nothing sleeps:
 *   • 5 minutes ACTIVE, then EXPIRED
 *   • 30 seconds PROCESSING, then FAILED
 * A closed session always hands the slot to the oldest queued one.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import {
  ACTIVE_WINDOW_MS,
  PROCESSING_WINDOW_MS,
  createSession,
  getSession,
  listSessions,
  markFailed,
  markObserved,
  markPaid,
  sweepSessions,
} from '../src/sessions.js';
import { openDatabase, SESSION_STATUS } from '../src/db.js';
import { createGatewayApp } from '../src/app.js';

const T0 = Date.UTC(2026, 9, 1, 10, 0, 0);
const iso = ms => new Date(ms).toISOString();

/** A database with one order (3 parts on two accounts) and nothing else. */
function fixture() {
  const db = openDatabase(':memory:');
  const stamp = iso(T0);
  db.prepare(`
    INSERT INTO merchants (id, name, api_key_hash, webhook_secret, webhook_url, created_at)
    VALUES ('m1', 'Sharma Traders', 'hash', 'secret', '', ?)
  `).run(stamp);
  db.prepare(`
    INSERT INTO orders (id, merchant_id, merchant_order_id, total_paise, note, token, status, created_at, updated_at)
    VALUES ('ord_1', 'm1', NULL, 300000, '', ?, 'CREATED', ?, ?)
  `).run('a'.repeat(32), stamp, stamp);

  const insertPart = db.prepare(`
    INSERT INTO parts (order_id, part_no, amount_paise, account_vpa, status)
    VALUES ('ord_1', ?, ?, ?, 'PENDING')
  `);
  insertPart.run(1, 100000, 'primary@bank');
  insertPart.run(2, 100000, 'second@bank');
  insertPart.run(3, 100000, 'primary@bank');
  return db;
}

function sessionFor(db, partNo, nowMs = T0) {
  const part = db.prepare('SELECT * FROM parts WHERE order_id = ? AND part_no = ?').get('ord_1', partNo);
  return createSession(db, {
    orderId: 'ord_1',
    partNo,
    accountVpa: part.account_vpa,
    amountPaise: part.amount_paise,
    nowMs,
  });
}

// ─── the slot queue ───────────────────────────────────────────────

test('one open session per receiving account, the rest queue behind it', () => {
  const db = fixture();

  const first = sessionFor(db, 1);
  assert.equal(first.status, SESSION_STATUS.ACTIVE);
  assert.equal(first.expiresAt, iso(T0 + ACTIVE_WINDOW_MS), 'the 5-minute clock starts now');
  assert.equal(first.amount, '1000.00');

  // Same account, so it waits — it may not hold a second slot.
  const queued = sessionFor(db, 3);
  assert.equal(queued.status, SESSION_STATUS.INITIATED);
  assert.equal(queued.expiresAt, null, 'a queued session has no clock yet');

  // A different account is free to be active immediately.
  const other = sessionFor(db, 2);
  assert.equal(other.status, SESSION_STATUS.ACTIVE);

  db.close();
});

test('the schema itself refuses two open sessions for one account', () => {
  const db = fixture();
  sessionFor(db, 1); // ACTIVE on primary@bank

  // Bypass the queue logic entirely: the partial unique index must still hold.
  assert.throws(() => {
    db.prepare(`
      INSERT INTO payment_sessions
        (id, order_id, part_no, account_vpa, amount_paise, status, created_at, updated_at)
      VALUES ('ses_direct', 'ord_1', 99, 'primary@bank', 100000, 'ACTIVE', ?, ?)
    `).run(iso(T0), iso(T0));
  }, /UNIQUE constraint failed/);

  db.close();
});

test('a part can only have one session', () => {
  const db = fixture();
  sessionFor(db, 1);

  assert.throws(() => sessionFor(db, 1), err => err.code === 'SESSION_EXISTS');

  db.close();
});

// ─── the two clocks ───────────────────────────────────────────────

test('the 5-minute active window expires and hands the slot on', () => {
  const db = fixture();
  const active = sessionFor(db, 1);
  const queued = sessionFor(db, 3);

  const early = sweepSessions(db, T0 + ACTIVE_WINDOW_MS - 1);
  assert.equal(early.expired, 0, 'one millisecond early is still active');

  const late = sweepSessions(db, T0 + ACTIVE_WINDOW_MS);
  assert.equal(late.expired, 1);
  assert.equal(late.promoted.length, 1);

  assert.equal(getSession(db, active.id).status, SESSION_STATUS.EXPIRED);
  const promoted = getSession(db, queued.id);
  assert.equal(promoted.status, SESSION_STATUS.ACTIVE);
  assert.equal(promoted.activatedAt, iso(T0 + ACTIVE_WINDOW_MS), 'the next clock starts on promotion');
  assert.equal(promoted.expiresAt, iso(T0 + ACTIVE_WINDOW_MS * 2));

  db.close();
});

test('the 30-second processing window fails the session and frees the slot', () => {
  const db = fixture();
  const active = sessionFor(db, 1);
  const queued = sessionFor(db, 3);

  const processing = markPaid(db, active.id, { nowMs: T0 + 60_000 });
  assert.equal(processing.status, SESSION_STATUS.PROCESSING);
  assert.equal(
    processing.processingExpiresAt,
    iso(T0 + 60_000 + PROCESSING_WINDOW_MS),
    'the 30-second clock starts when the payer reports',
  );

  assert.equal(sweepSessions(db, T0 + 60_000 + PROCESSING_WINDOW_MS - 1).failed, 0);

  const late = sweepSessions(db, T0 + 60_000 + PROCESSING_WINDOW_MS);
  assert.equal(late.failed, 1);
  assert.equal(getSession(db, active.id).status, SESSION_STATUS.FAILED);
  assert.equal(getSession(db, queued.id).status, SESSION_STATUS.ACTIVE);

  db.close();
});

test('a queued session cannot be marked paid, and a late report is refused', () => {
  const db = fixture();
  sessionFor(db, 1);
  const queued = sessionFor(db, 3);

  assert.throws(
    () => markPaid(db, queued.id, { nowMs: T0 }),
    err => err.code === 'SESSION_NOT_ACTIVE',
  );

  const active = sessionFor(db, 2); // second@bank, immediately active
  assert.throws(
    () => markPaid(db, active.id, { nowMs: T0 + ACTIVE_WINDOW_MS + 1 }),
    err => err.code === 'SESSION_EXPIRED',
  );
  assert.equal(getSession(db, active.id).status, SESSION_STATUS.EXPIRED, 'the late report closes it');

  db.close();
});

test('an observation closes the session and promotes the queue', () => {
  const db = fixture();
  const active = sessionFor(db, 1);
  const queued = sessionFor(db, 3);

  assert.equal(markPaid(db, active.id, { nowMs: T0 }).status, SESSION_STATUS.PROCESSING);
  const observed = markObserved(db, active.id, { nowMs: T0 + 5_000 });

  assert.equal(observed.status, SESSION_STATUS.OBSERVED_SUCCESS);
  assert.ok(observed.closedAt);
  assert.equal(getSession(db, queued.id).status, SESSION_STATUS.ACTIVE, 'the freed slot is reused');

  db.close();
});

test('a failed attempt frees the slot and the queue is listed oldest-first', () => {
  const db = fixture();
  const first = sessionFor(db, 1);
  const second = sessionFor(db, 3);

  const failed = markFailed(db, first.id, { nowMs: T0 + 10_000 });
  assert.equal(failed.status, SESSION_STATUS.FAILED);

  const listed = listSessions(db, { orderId: 'ord_1' });
  assert.deepEqual(listed.map(s => s.id), [first.id, second.id]);
  assert.equal(listed[1].status, SESSION_STATUS.ACTIVE);

  db.close();
});

// ─── HTTP surface ─────────────────────────────────────────────────

const ADMIN = 'sessions-admin-token';

async function startGateway(t) {
  const db = openDatabase(':memory:');
  const server = createServer(createGatewayApp({ db, adminToken: ADMIN, rateLimit: 10_000 }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch { /* already closed */ }
  });

  return { base, db };
}

async function api(base, path, { method = 'GET', body, key, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'X-Merchant-Key': key } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

async function merchant(base, name = 'Sharma Traders') {
  const res = await api(base, '/api/v1/merchants', {
    method: 'POST', headers: { 'X-Admin-Token': ADMIN }, body: { name },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  await api(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key: res.json.apiKey, body: { accounts: ['primary@bank', 'second@bank'] },
  });
  return res.json.apiKey;
}

test('sessions are queued per part over HTTP and stay private to their merchant', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const outsider = await merchant(base, 'Other Shop');

  const order = (await api(base, '/api/v1/orders', {
    method: 'POST', key, body: { amountRupees: '3000', partCount: 3 },
  })).json;

  // Equal parts round-robin across two accounts: part 1 and part 3 share one.
  const sameAccount = [order.parts[0], order.parts[2]];
  assert.equal(sameAccount[0].accountVpa, sameAccount[1].accountVpa);

  const admitted = await api(base, `/api/v1/orders/${order.id}/sessions`, {
    method: 'POST', key, body: { partNo: sameAccount[0].partNo },
  });
  assert.equal(admitted.status, 201, JSON.stringify(admitted.json));
  assert.equal(admitted.json.status, 'ACTIVE');
  assert.equal(admitted.json.amountPaise, sameAccount[0].amountPaise);

  const queued = await api(base, `/api/v1/orders/${order.id}/sessions`, {
    method: 'POST', key, body: { partNo: sameAccount[1].partNo },
  });
  assert.equal(queued.status, 201);
  assert.equal(queued.json.status, 'INITIATED');

  const list = await api(base, `/api/v1/orders/${order.id}/sessions`, { key });
  assert.equal(list.status, 200);
  assert.equal(list.json.sessions.length, 2);

  // A queued session may not claim the account's slot.
  const tooEarly = await api(base, `/api/v1/sessions/${queued.json.id}/paid`, { method: 'POST', key });
  assert.equal(tooEarly.status, 409, JSON.stringify(tooEarly.json));
  assert.equal(tooEarly.json.code, 'SESSION_NOT_ACTIVE');

  const paid = await api(base, `/api/v1/sessions/${admitted.json.id}/paid`, { method: 'POST', key });
  assert.equal(paid.status, 200);
  assert.equal(paid.json.status, 'PROCESSING');

  const observed = await api(base, `/api/v1/sessions/${admitted.json.id}/observed`, { method: 'POST', key });
  assert.equal(observed.status, 200);
  assert.equal(observed.json.status, 'OBSERVED_SUCCESS');

  const promoted = await api(base, `/api/v1/sessions/${queued.json.id}`, { key });
  assert.equal(promoted.json.status, 'ACTIVE', 'the slot moved to the queued session');

  // Another merchant cannot see or steer this session.
  const stolen = await api(base, `/api/v1/sessions/${queued.json.id}`, { key: outsider });
  assert.equal(stolen.status, 404);
  const steer = await api(base, `/api/v1/sessions/${queued.json.id}/cancel`, { method: 'POST', key: outsider });
  assert.equal(steer.status, 404);
});

test('sessions need a merchant key and a real part', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const order = (await api(base, '/api/v1/orders', {
    method: 'POST', key, body: { amountRupees: '3000', partCount: 3 },
  })).json;

  const anonymous = await api(base, `/api/v1/orders/${order.id}/sessions`, {
    method: 'POST', body: { partNo: 1 },
  });
  assert.equal(anonymous.status, 401);

  const missing = await api(base, `/api/v1/orders/${order.id}/sessions`, {
    method: 'POST', key, body: { partNo: 99 },
  });
  assert.equal(missing.status, 404, JSON.stringify(missing.json));
});
