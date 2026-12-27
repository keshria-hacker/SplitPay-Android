/* Group bills — one merchant bill, several people paying shares.
 *
 * Every share is an ordinary order underneath, so these tests pin both the
 * group-level arithmetic/aggregation and the invariants inherited from orders:
 * parts ≤ ₹1,999, participant links cannot see siblings, claims are alerts
 * only, and only a statement match reconciles.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';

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

async function createGroup(base, key, body) {
  const res = await api(base, '/api/v1/group-bills', { method: 'POST', key, body });
  assert.ok(res.status === 201 || res.status === 200, JSON.stringify(res.json));
  return res;
}

const tokenFromPath = path => String(path).split('/').pop();

// ─── schema upgrade ────────────────────────────────────────────────

test('an existing database without group_id is upgraded on open', t => {
  const dir = mkdtempSync(join(tmpdir(), 'splitpay-migrate-'));
  const file = join(dir, 'gateway.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const old = openDatabase(file);
  old.exec('DROP INDEX idx_orders_group; ALTER TABLE orders DROP COLUMN group_id;');
  old.close();

  const upgraded = openDatabase(file);
  try {
    const columns = upgraded.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
    assert.ok(columns.includes('group_id'), 'group_id was added to the old orders table');
    const indexes = upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(r => r.name);
    assert.ok(indexes.includes('idx_orders_group'));
    const tables = upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    assert.ok(tables.includes('group_bills'));
    assert.ok(tables.includes('group_participants'));
  } finally {
    upgraded.close();
  }
});

// ─── creation and share arithmetic ─────────────────────────────────

test('a group bill splits equitably into app-compatible participant orders', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const res = await createGroup(base, apiKey, {
    amountRupees: '1000',
    note: 'Dinner at Sharma',
    participants: ['Asha', 'Ravi', 'Meera'],
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const group = res.json;

  assert.equal(group.id.startsWith('grp_'), true);
  assert.equal(group.status, 'CREATED');
  assert.equal(group.amountPaise, 100_000);
  assert.equal(group.participantsCount, 3);
  assert.deepEqual(group.participants.map(p => p.sharePaise), [33_400, 33_300, 33_300]);
  assert.equal(group.participants.reduce((s, p) => s + p.sharePaise, 0), group.amountPaise);
  assert.match(group.participants[0].publicPath, /^\/o\/[a-f0-9]{32}$/);

  for (const p of group.participants) {
    assert.equal(p.partsCount, 1);
    assert.match(p.orderUri, /^upi:\/\/pay\?pa=primary@bank/);
    const order = await api(base, `/api/v1/orders/${p.orderId}`, { key: apiKey });
    assert.equal(order.status, 200);
    assert.equal(order.json.group.participantName, p.name);
    assert.equal(order.json.group.participantCount, 3);
    assert.equal(order.json.group.id, group.id);
    assert.equal(order.json.amountPaise, p.sharePaise);
    assert.ok(order.json.parts.every(part => part.amountPaise <= 199_900));
    assert.equal(order.json.parts.reduce((s, part) => s + part.amountPaise, 0), p.sharePaise);
  }
});

test('large shares are still split into MDR-free parts', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const res = await createGroup(base, apiKey, {
    amountRupees: '10000',
    participants: [{ name: 'Asha', weight: 7 }, { name: 'Ravi', weight: 3 }],
  });
  const group = res.json;
  assert.deepEqual(group.participants.map(p => p.sharePaise), [700_000, 300_000]);
  assert.equal(group.participants[0].partsCount, 4); // 1750 × 4
  assert.equal(group.participants[1].partsCount, 2); // 1500 × 2
  assert.equal(group.partsCount, 6);
  assert.ok(group.parts.every(p => p.amountPaise <= 199_900));
  assert.equal(group.parts.reduce((s, p) => s + p.amountPaise, 0), 1_000_000);
});

test('custom shares must be whole rupees and add up to the bill', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const ok = await createGroup(base, apiKey, {
    amountRupees: '1000',
    note: 'Custom',
    participants: [
      { name: 'Asha', shareRupees: '600' },
      { name: 'Ravi', shareRupees: '400' },
    ],
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.deepEqual(ok.json.participants.map(p => p.sharePaise), [60_000, 40_000]);

  const mismatch = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '1000', participants: [{ name: 'A', shareRupees: '700' }, { name: 'B', shareRupees: '200' }] },
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json.code, 'GROUP_SHARES_MISMATCH');

  const mixed = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '1000', participants: [{ name: 'A', shareRupees: '500' }, { name: 'B' }] },
  });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.json.code, 'INCOMPLETE_SHARES');

  const fractional = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '1000.50', participants: ['A', 'B'] },
  });
  assert.equal(fractional.status, 400);
  assert.equal(fractional.json.code, 'WHOLE_RUPEES_REQUIRED');
});

test('group bills enforce participant and amount bounds', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const one = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey, body: { amountRupees: '500', participants: ['Only'] },
  });
  assert.equal(one.status, 400);
  assert.equal(one.json.code, 'TOO_FEW_PARTICIPANTS');

  const many = Array.from({ length: 21 }, (_, i) => `Person ${i + 1}`);
  const tooMany = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey, body: { amountRupees: '5000', participants: many },
  });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.json.code, 'TOO_MANY_PARTICIPANTS');

  const tiny = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey, body: { amountRupees: '3', participants: ['A', 'B', 'C', 'D'] },
  });
  assert.equal(tiny.status, 400);
  assert.equal(tiny.json.code, 'GROUP_AMOUNT_TOO_SMALL');

  const big = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey, body: { amountRupees: '10001', participants: ['A', 'B'] },
  });
  assert.equal(big.status, 400);

  const badWeight = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '500', participants: [{ name: 'A', weight: 0 }, { name: 'B', weight: 1 }] },
  });
  assert.equal(badWeight.status, 400);
  assert.equal(badWeight.json.code, 'INVALID_WEIGHT');
});

test('merchantGroupId is idempotent and refuses changed terms', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const body = {
    amountRupees: '1000', merchantGroupId: 'TABLE-12',
    participants: [{ name: 'Asha', shareRupees: '600' }, { name: 'Ravi', shareRupees: '400' }],
  };
  const first = await createGroup(base, apiKey, body);
  assert.equal(first.status, 201);
  const second = await createGroup(base, apiKey, body);
  assert.equal(second.status, 200);
  assert.equal(second.json.id, first.json.id);

  const otherAmount = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey,
    body: { ...body, amountRupees: '1200', participants: [{ name: 'Asha', shareRupees: '800' }, { name: 'Ravi', shareRupees: '400' }] },
  });
  assert.equal(otherAmount.status, 409);
  assert.equal(otherAmount.json.code, 'GROUP_AMOUNT_MISMATCH');

  const otherPeople = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey,
    body: { ...body, participants: [{ name: 'Asha', shareRupees: '500' }, { name: 'Ravi', shareRupees: '500' }] },
  });
  assert.equal(otherPeople.status, 409);
  assert.equal(otherPeople.json.code, 'GROUP_PARTICIPANTS_MISMATCH');
});

// ─── visibility and evidence ───────────────────────────────────────

test('group bills and their participant links stay private to the right people', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);
  const other = await enroll(base, { name: 'Other Shop' });

  const created = await createGroup(base, apiKey, {
    amountRupees: '900', participants: [{ name: 'Asha', shareRupees: '500' }, { name: 'Ravi', shareRupees: '400' }],
  });
  const group = created.json;

  const list = await api(base, '/api/v1/group-bills', { key: apiKey });
  assert.equal(list.status, 200);
  assert.equal(list.json.groupBills.length, 1);

  const otherList = await api(base, '/api/v1/group-bills', { key: other.apiKey });
  assert.equal(otherList.json.groupBills.length, 0);
  const otherRead = await api(base, `/api/v1/group-bills/${group.id}`, { key: other.apiKey });
  assert.equal(otherRead.status, 404);
  const otherCancel = await api(base, `/api/v1/group-bills/${group.id}/cancel`, { method: 'POST', key: other.apiKey });
  assert.equal(otherCancel.status, 404);
  const anon = await api(base, `/api/v1/group-bills/${group.id}`);
  assert.equal(anon.status, 401);

  const asha = group.participants[0];
  const token = tokenFromPath(asha.publicPath);
  const publicView = await api(base, `/api/v1/order/${token}`);
  assert.equal(publicView.status, 200);
  assert.equal(publicView.json.group.participantName, 'Asha');
  assert.equal(publicView.json.group.participantPosition, 1);
  assert.equal(publicView.json.group.participantCount, 2);
  assert.equal(publicView.json.group.id, undefined, 'the group id is merchant-only');
  assert.doesNotMatch(JSON.stringify(publicView.json), /Ravi/, 'no sibling name leaks to a participant');

  const page = await fetch(base + asha.publicPath);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Share for <strong>Asha<\/strong>/);
  assert.match(html, /person 1 of 2/);
  assert.doesNotMatch(html, /Ravi/);
});

test('claims move the group only to observed, never to reconciled', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base, { webhookUrl: 'https://shop.example.com/hook' });
  const created = await createGroup(base, apiKey, {
    amountRupees: '1000', participants: ['Asha', 'Ravi', 'Meera'],
  });
  const group = created.json;

  const first = group.participants[0];
  const token = tokenFromPath(first.publicPath);
  const claim = await api(base, `/api/v1/order/${token}/claim`, {
    method: 'POST', body: { partNo: 1, via: 'payer_app' },
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));

  const partial = await api(base, `/api/v1/group-bills/${group.id}`, { key: apiKey });
  assert.equal(partial.json.status, 'PARTIALLY_OBSERVED');
  assert.equal(partial.json.participantsStarted, 1);
  assert.equal(partial.json.participantsReported, 1);
  assert.equal(partial.json.reconciledPaise, 0);

  for (const p of group.participants.slice(1)) {
    const res = await api(base, `/api/v1/order/${tokenFromPath(p.publicPath)}/claim`, {
      method: 'POST', body: { partNo: 1 },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  }

  const full = await api(base, `/api/v1/group-bills/${group.id}`, { key: apiKey });
  assert.equal(full.json.status, 'OBSERVED');
  assert.equal(full.json.participantsReported, 3);
  assert.equal(full.json.reconciledPaise, 0, 'alerts do not settle anything');
  assert.equal(full.json.observedPaise, 100_000);

  const events = db.prepare('SELECT event FROM webhook_deliveries ORDER BY created_at, rowid').all().map(r => r.event);
  assert.equal(events[0], 'group.created');
  assert.ok(events.includes('order.part_observed'));
  assert.ok(events.includes('group.created'));
});

// ─── cancellation ──────────────────────────────────────────────────

test('cancelling a group cancels every share and frees their slots', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base, { webhookUrl: 'https://shop.example.com/hook' });
  const created = await createGroup(base, apiKey, {
    amountRupees: '1200', participants: [{ name: 'Asha', shareRupees: '700' }, { name: 'Ravi', shareRupees: '500' }],
  });
  const group = created.json;
  const asha = group.participants[0];
  const ravi = group.participants[1];

  const directCancel = await api(base, `/api/v1/orders/${asha.orderId}/cancel`, {
    method: 'POST', key: apiKey,
  });
  assert.equal(directCancel.status, 409);
  assert.equal(directCancel.json.code, 'GROUP_BILL_ORDER');

  const session = await api(base, `/api/v1/orders/${asha.orderId}/sessions`, {
    method: 'POST', key: apiKey, body: { partNo: 1 },
  });
  assert.equal(session.status, 201, JSON.stringify(session.json));

  const cancel = await api(base, `/api/v1/group-bills/${group.id}/cancel`, { method: 'POST', key: apiKey });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.json));
  assert.equal(cancel.json.status, 'CANCELLED');

  for (const p of group.participants) {
    const order = await api(base, `/api/v1/orders/${p.orderId}`, { key: apiKey });
    assert.equal(order.json.status, 'CANCELLED');
    const claim = await api(base, `/api/v1/order/${tokenFromPath(p.publicPath)}/claim`, {
      method: 'POST', body: { partNo: 1 },
    });
    assert.equal(claim.status, 409);
    assert.equal(claim.json.code, 'ORDER_CANCELLED');
  }

  const closedSession = await api(base, `/api/v1/sessions/${session.json.id}`, { key: apiKey });
  assert.equal(closedSession.json.status, 'CANCELLED');

  const again = await api(base, `/api/v1/group-bills/${group.id}/cancel`, { method: 'POST', key: apiKey });
  assert.equal(again.status, 200);
  assert.equal(again.json.status, 'CANCELLED');

  const reconcile = await api(base, `/api/v1/group-bills/${group.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { entries: [{ amountRupees: '700' }] },
  });
  assert.equal(reconcile.status, 409);
  assert.equal(reconcile.json.code, 'ORDER_CANCELLED');

  const events = db.prepare("SELECT event FROM webhook_deliveries WHERE event = 'group.cancelled'").all();
  assert.equal(events.length, 1);
});

// ─── statement reconciliation across participants ──────────────────

test('one statement reconciles parts across all shares, with a safe dry run', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base, { webhookUrl: 'https://shop.example.com/hook' });
  const created = await createGroup(base, apiKey, {
    amountRupees: '1200',
    participants: [{ name: 'Asha', shareRupees: '700' }, { name: 'Ravi', shareRupees: '500' }],
  });
  const group = created.json;

  const preview = await api(base, `/api/v1/group-bills/${group.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { dryRun: true, entries: [{ amountRupees: '700', utr: '111122223333' }, { amountRupees: '500', utr: '444455556666' }] },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.dryRun, true);
  assert.equal(preview.json.matched.length, 2);
  assert.equal(preview.json.group.status, 'CREATED');
  assert.deepEqual(preview.json.matched.map(m => m.participantName), ['Asha', 'Ravi']);
  assert.deepEqual(preview.json.matched.map(m => m.orderId), [group.participants[0].orderId, group.participants[1].orderId]);
  assert.equal(preview.json.reconciled.length, 2);

  const untouched = await api(base, `/api/v1/group-bills/${group.id}`, { key: apiKey });
  assert.equal(untouched.json.status, 'CREATED');
  assert.equal(untouched.json.reconciledPaise, 0);

  const commit = await api(base, `/api/v1/group-bills/${group.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { csv: 'Date,Narration,Deposit Amt\n01/10/2026,UPI/111122223333/ASHA,700\n01/10/2026,UPI/444455556666/RAVI,500' },
  });
  assert.equal(commit.status, 200, JSON.stringify(commit.json));
  assert.equal(commit.json.group.status, 'RECONCILED');
  assert.equal(commit.json.group.reconciledPaise, 120_000);
  assert.equal(commit.json.group.participantsReconciled, 2);
  assert.equal(commit.json.reconciled.length, 2);

  for (const p of group.participants) {
    const order = await api(base, `/api/v1/orders/${p.orderId}`, { key: apiKey });
    assert.equal(order.json.status, 'RECONCILED');
  }

  const rows = db.prepare("SELECT payload FROM webhook_deliveries WHERE event = 'group.reconciled'").all();
  assert.equal(rows.length, 1);
  const payload = JSON.parse(rows[0].payload);
  assert.equal(payload.settlementState, 'RECONCILED');
  assert.equal(payload.groupId, group.id);
  assert.equal(payload.participants.length, 2);
  const childEvents = db.prepare("SELECT event FROM webhook_deliveries WHERE event = 'order.reconciled'").all();
  assert.equal(childEvents.length, 2);
});

test('equal shares stay ambiguous until a claimed UTR breaks the tie', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);
  const created = await createGroup(base, apiKey, {
    amountRupees: '1200', participants: ['Asha', 'Ravi'],
  });
  const group = created.json;
  assert.deepEqual(group.participants.map(p => p.sharePaise), [60_000, 60_000]);

  const ambiguous = await api(base, `/api/v1/group-bills/${group.id}/reconcile`, {
    method: 'POST', key: apiKey, body: { entries: [{ amountRupees: '600' }] },
  });
  assert.equal(ambiguous.status, 200, JSON.stringify(ambiguous.json));
  assert.equal(ambiguous.json.matched.length, 0);
  assert.equal(ambiguous.json.ambiguous.length, 1);
  assert.equal(ambiguous.json.ambiguous[0].candidates.length, 2);
  assert.equal(ambiguous.json.group.status, 'CREATED');

  const asha = group.participants[0];
  const claim = await api(base, `/api/v1/order/${tokenFromPath(asha.publicPath)}/claim`, {
    method: 'POST', body: { partNo: 1, utr: '999988887777' },
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));

  const resolved = await api(base, `/api/v1/group-bills/${group.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { entries: [{ amountRupees: '600', utr: '999988887777' }, { amountRupees: '600', utr: '111122223333' }] },
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.json));
  assert.equal(resolved.json.matched.length, 2);
  assert.equal(resolved.json.group.status, 'RECONCILED');
  assert.equal(resolved.json.matched[0].orderId, asha.orderId);
});

test('a UTR already on another part cannot reconcile a sibling part', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);
  const created = await createGroup(base, apiKey, {
    amountRupees: '1200',
    participants: [{ name: 'Asha', shareRupees: '700' }, { name: 'Ravi', shareRupees: '500' }],
  });
  const group = created.json;
  const asha = group.participants[0];
  const claim = await api(base, `/api/v1/order/${tokenFromPath(asha.publicPath)}/claim`, {
    method: 'POST', body: { partNo: 1, utr: '123412341234' },
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));

  const clash = await api(base, `/api/v1/group-bills/${group.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { entries: [{ amountRupees: '700', utr: '123412341234' }, { amountRupees: '500', utr: '123412341234' }] },
  });
  assert.equal(clash.status, 409);
  assert.equal(clash.json.code, 'REFERENCE_ALREADY_USED');

  const after = await api(base, `/api/v1/group-bills/${group.id}`, { key: apiKey });
  assert.equal(after.json.reconciledPaise, 0, 'the first match rolled back with the conflict');
});
