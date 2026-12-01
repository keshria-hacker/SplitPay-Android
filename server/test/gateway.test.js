import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';
import { signWebhook } from '../src/auth.js';
import { dispatchDueWebhooks } from '../src/webhooks.js';

const ADMIN = 'test-admin-token';

async function startGateway(t, { db = openDatabase(':memory:'), rateLimit = 10_000 } = {}) {
  const app = createGatewayApp({ db, adminToken: ADMIN, rateLimit });
  const server = createServer(app);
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
  const json = await res.json();
  return { status: res.status, json };
}

async function enroll(base, { name = 'Sharma Traders', accounts = ['primary@bank', 'second@bank'], webhookUrl } = {}) {
  const res = await api(base, '/api/v1/merchants', {
    method: 'POST',
    headers: { 'X-Admin-Token': ADMIN },
    body: { name, webhookUrl },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const { merchantId, apiKey, webhookSecret } = res.json;
  if (accounts.length) {
    const put = await api(base, '/api/v1/merchant/accounts', {
      method: 'PUT', key: apiKey, body: { accounts },
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
  }
  return { merchantId, apiKey, webhookSecret };
}

// ─── enrollment & auth ────────────────────────────────────────────

test('enrollment is admin-guarded and returns the key exactly once', async t => {
  const { base } = await startGateway(t);

  const denied = await api(base, '/api/v1/merchants', {
    method: 'POST', body: { name: 'Anon' }, headers: { 'X-Admin-Token': 'wrong' },
  });
  assert.equal(denied.status, 401);

  const { apiKey, merchantId } = await enroll(base);
  assert.match(apiKey, new RegExp(`^spk_${merchantId}_[a-f0-9]{32}$`));

  const noKey = await api(base, '/api/v1/merchant');
  assert.equal(noKey.status, 401);

  const profile = await api(base, '/api/v1/merchant', { key: apiKey });
  assert.equal(profile.status, 200);
  assert.deepEqual(profile.json.accounts, ['primary@bank', 'second@bank']);
});

test('accounts are validated, de-duplicated and capped at 12', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base, { accounts: [] });

  const bad = await api(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key: apiKey, body: { accounts: ['not-a-upi'] },
  });
  assert.equal(bad.status, 400);

  const many = Array.from({ length: 13 }, (_, i) => `shop${i}@bank`);
  const capped = await api(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key: apiKey, body: { accounts: many },
  });
  assert.equal(capped.status, 400);

  const ok = await api(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key: apiKey, body: { accounts: ['a@bank', 'A@bank', 'b@bank'] },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.accounts, ['a@bank', 'b@bank']);
});

// ─── orders ───────────────────────────────────────────────────────

test('order creation returns a complete, MDR-free plan and one QR link', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const created = await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '4998', note: 'Cement bags', merchantOrderId: 'INV-1' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const order = created.json;

  assert.equal(order.status, 'CREATED');
  assert.equal(order.total_paise ?? order.amountPaise, 499_800);
  assert.equal(order.parts.length, 3);
  assert.equal(order.parts.reduce((s, p) => s + p.amountPaise, 0), 499_800);
  assert.ok(order.parts.every(p => p.amountPaise <= 199_900));
  assert.match(order.orderUri, /^upi:\/\/pay\?pa=primary@bank/);
  assert.match(order.orderUri, /&spl=[a-f0-9]{32}$/);
  assert.match(order.orderUri, /&spx=second@bank/);
  assert.equal(order.token.length, 32);

  const idempotent = await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '4998', merchantOrderId: 'INV-1' },
  });
  assert.equal(idempotent.status, 200);
  assert.equal(idempotent.json.id, order.id);

  const mismatch = await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '5000', merchantOrderId: 'INV-1' },
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.code, 'ORDER_AMOUNT_MISMATCH');
});

test('orders can only be read by their merchant or through the token', async t => {
  const { base } = await startGateway(t);
  const a = await enroll(base, { name: 'A' });
  const b = await enroll(base, { name: 'B' });

  const created = await api(base, '/api/v1/orders', {
    method: 'POST', key: a.apiKey, body: { amountRupees: '2000' },
  });
  const order = created.json;

  const otherMerchant = await api(base, `/api/v1/orders/${order.id}`, { key: b.apiKey });
  assert.equal(otherMerchant.status, 404);

  const publicView = await api(base, `/api/v1/order/${order.token}`);
  assert.equal(publicView.status, 200);
  assert.equal(publicView.json.id, order.id);
  assert.equal(publicView.json.merchant.id, undefined);

  const wrong = await api(base, `/api/v1/order/${'0'.repeat(32)}`);
  assert.equal(wrong.status, 404);
});

test('payer claims move parts to OBSERVED and never to settlement', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base, { accounts: ['a@bank'] });

  const order = (await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey, body: { amountRupees: '4500' },
  })).json;

  assert.equal(order.parts.length, 3);

  const first = await api(base, `/api/v1/order/${order.token}/claim`, {
    method: 'POST',
    body: {
      partNo: 1,
      utr: '123456789012',
      txnRef: 'TXN987654321012',
      approvalRef: '111122223333',
    },
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.status, 'PARTIALLY_OBSERVED');
  assert.equal(first.json.parts[0].status, 'OBSERVED');
  assert.equal(first.json.parts[0].utr, '123456789012');
  // The UPI app's reference is stored as evidence, not as settlement.
  assert.equal(first.json.parts[0].txnRef, 'TXN987654321012');
  assert.equal(first.json.parts[0].approvalRef, '111122223333');
  assert.equal(first.json.parts[0].evidenceLevel, 1);
  assert.equal(first.json.parts[0].claimedVia, undefined, 'the payer view hides claim routing');

  const merchantView = await api(base, `/api/v1/orders/${order.id}`, { key: apiKey });
  assert.equal(merchantView.json.parts[0].claimedVia, 'payer_app');
  assert.equal(merchantView.json.parts[0].txnRef, 'TXN987654321012');

  const repeat = await api(base, `/api/v1/order/${order.token}/claim`, {
    method: 'POST', body: { partNo: 1, utr: '123456789012' },
  });
  assert.equal(repeat.json.partsObserved, 1);

  const reused = await api(base, `/api/v1/order/${order.token}/claim`, {
    method: 'POST', body: { partNo: 2, utr: '123456789012' },
  });
  assert.equal(reused.status, 409);
  assert.equal(reused.json.code, 'REFERENCE_ALREADY_USED');

  const invalidUtr = await api(base, `/api/v1/order/${order.token}/claim`, {
    method: 'POST', body: { partNo: 2, utr: '123' },
  });
  assert.equal(invalidUtr.status, 400);

  const invalidRef = await api(base, `/api/v1/order/${order.token}/claim`, {
    method: 'POST', body: { partNo: 2, txnRef: 'short' },
  });
  assert.equal(invalidRef.status, 400);
  assert.equal(invalidRef.json.code, 'INVALID_TXN_REF');

  await api(base, `/api/v1/order/${order.token}/claim`, { method: 'POST', body: { partNo: 2 } });
  const third = await api(base, `/api/v1/order/${order.token}/claim`, { method: 'POST', body: { partNo: 3 } });
  assert.equal(third.json.status, 'OBSERVED');
  assert.equal(third.json.reconciledPaise, 0);
});

test('reconciliation only matches unambiguous statement entries', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base, { accounts: ['a@bank'] });

  const order = (await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey, body: { amountRupees: '3000' },
  })).json;
  assert.equal(order.parts.length, 2);
  const [p1, p2] = order.parts;

  // Two equal parts: an amount-only entry is ambiguous and must be left alone.
  const ambiguous = await api(base, `/api/v1/orders/${order.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { entries: [{ amountPaise: p1.amountPaise }] },
  });
  assert.equal(ambiguous.status, 200);
  assert.equal(ambiguous.json.reconciled.length, 0);
  assert.equal(ambiguous.json.ambiguous.length, 1);
  assert.equal(ambiguous.json.order.partsReconciled, 0);

  // A UTR recorded on a claim breaks the tie.
  await api(base, `/api/v1/order/${order.token}/claim`, {
    method: 'POST', body: { partNo: 1, utr: '111111111111' },
  });
  const firstMatch = await api(base, `/api/v1/orders/${order.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { entries: [{ amountPaise: p1.amountPaise, utr: '111111111111' }] },
  });
  assert.deepEqual(firstMatch.json.reconciled, [1]);
  assert.equal(firstMatch.json.order.parts[0].status, 'RECONCILED');
  assert.equal(firstMatch.json.order.status, 'PARTIALLY_OBSERVED');

  // Statement entry also records a part that was never claimed.
  const secondMatch = await api(base, `/api/v1/orders/${order.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { entries: [{ amountPaise: p2.amountPaise, utr: '222222222222' }] },
  });
  assert.deepEqual(secondMatch.json.reconciled, [2]);
  assert.equal(secondMatch.json.order.status, 'RECONCILED');
  assert.equal(secondMatch.json.order.reconciledPaise, 300_000);

  // Once money is reconciled the order cannot be cancelled.
  const cancel = await api(base, `/api/v1/orders/${order.id}/cancel`, { method: 'POST', key: apiKey });
  assert.equal(cancel.status, 409);

  // A UTR already used on part 1 cannot be applied to part 2.
  const other = (await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey, body: { amountRupees: '5000' },
  })).json;
  const conflict = await api(base, `/api/v1/orders/${order.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { entries: [{ amountPaise: p1.amountPaise, utr: '111111111111' }] },
  });
  assert.equal(conflict.status, 200);           // nothing open matches → unmatched
  assert.equal(conflict.json.reconciled.length, 0);
  assert.ok(other.id);
  assert.ok(db);
});

test('repeated payer claims are silent and the payer view hides merchant identity', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base, {
    accounts: ['a@bank'], webhookUrl: 'https://merchant.example/hook',
  });

  const order = (await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey, body: { amountRupees: '4200' },
  })).json;

  const first = await api(base, `/api/v1/order/${order.token}/claim`, {
    method: 'POST', body: { partNo: 1, utr: '123456789012' },
  });
  assert.equal(first.json.merchant.id, undefined);

  const before = db.prepare('SELECT COUNT(*) AS n FROM webhook_deliveries').get().n;
  const repeat = await api(base, `/api/v1/order/${order.token}/claim`, {
    method: 'POST', body: { partNo: 1, utr: '123456789012' },
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.json.partsObserved, 1);
  const after = db.prepare('SELECT COUNT(*) AS n FROM webhook_deliveries').get().n;
  assert.equal(after, before, 'a repeated claim must not emit another webhook');
});

test('merchant device alerts are recorded with their own source', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base, { accounts: ['a@bank'] });

  const order = (await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey, body: { amountRupees: '2500' },
  })).json;
  const observed = await api(base, `/api/v1/orders/${order.id}/observe`, {
    method: 'POST', key: apiKey, body: { partNo: 1, utr: '999999999999' },
  });
  assert.equal(observed.status, 200);
  assert.equal(observed.json.parts[0].source, 'merchant_observer');
  assert.equal(observed.json.parts[0].evidenceLevel, 2);
  assert.equal(observed.json.parts[0].claimedVia, 'merchant_device');
});

// ─── webhooks ─────────────────────────────────────────────────────

test('webhook deliveries are signed, retried, and deduplicable', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey, webhookSecret } = await enroll(base, {
    accounts: ['a@bank'], webhookUrl: 'https://merchant.example/hook',
  });

  const order = (await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey, body: { amountRupees: '2000' },
  })).json;

  const rows = db.prepare('SELECT * FROM webhook_deliveries ORDER BY created_at').all();
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].payload).event, 'order.created');
  assert.equal(rows[0].status, 'PENDING');

  const calls = [];
  const failingFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: false, status: 503 };
  };

  const first = await dispatchDueWebhooks(db, { fetchImpl: failingFetch });
  assert.equal(first.attempted, 1);
  assert.equal(first.failed, 1);

  const afterFirst = db.prepare('SELECT * FROM webhook_deliveries').get();
  assert.equal(afterFirst.status, 'PENDING');
  assert.equal(afterFirst.attempts, 1);

  const body = afterFirst.payload;
  const parsed = JSON.parse(body);
  assert.equal(calls[0].init.headers['X-SplitPay-Signature'], signWebhook(webhookSecret, body, null));
  assert.equal(calls[0].init.headers['X-SplitPay-Signature-V2'], signWebhook(webhookSecret, body, parsed.timestamp));
  assert.equal(calls[0].init.headers['X-SplitPay-Delivery-Id'], parsed.deliveryId);
  assert.equal(parsed.settlementState, 'NOT_RECONCILED');

  // Make it due immediately, then succeed.
  db.prepare('UPDATE webhook_deliveries SET next_attempt_at = ?').run(new Date(0).toISOString());
  const succeeded = await dispatchDueWebhooks(db, { fetchImpl: async () => ({ ok: true, status: 200 }) });
  assert.equal(succeeded.delivered, 1);
  const afterSecond = db.prepare('SELECT * FROM webhook_deliveries').get();
  assert.equal(afterSecond.status, 'DELIVERED');
  assert.ok(afterSecond.delivered_at);
  assert.equal(order.status, 'CREATED');
});

test('a claim emits order.part_observed and a full set emits order.observed', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base, {
    accounts: ['a@bank'], webhookUrl: 'https://merchant.example/hook',
  });

  const order = (await api(base, '/api/v1/orders', {
    method: 'POST', key: apiKey, body: { amountRupees: '4200' },
  })).json;

  for (const part of order.parts) {
    await api(base, `/api/v1/order/${order.token}/claim`, { method: 'POST', body: { partNo: part.partNo } });
  }

  const events = db.prepare('SELECT payload FROM webhook_deliveries ORDER BY created_at').all()
    .map(r => JSON.parse(r.payload).event);
  assert.equal(events[0], 'order.created');
  assert.ok(events.includes('order.part_observed'));
  assert.equal(events.filter(e => e === 'order.part_observed').length, order.parts.length);
  assert.ok(events.includes('order.observed'));
});
