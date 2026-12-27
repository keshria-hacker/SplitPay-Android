/* Daily close — date-ranged summaries and part-level CSV export.
 *
 * Dates are IST days. The test moves orders' created_at values into fixed
 * slots so the boundaries (IST midnight = 18:30 UTC) are deterministic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';
import {
  exportPartsCsv,
  istDay,
  mdrFeePaise,
  reportParts,
  reportSummary,
  resolveRange,
} from '../src/reports.js';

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
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* CSV or other text */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function enroll(base, { name = 'Sharma Traders', accounts = ['primary@bank', 'second@bank'] } = {}) {
  const res = await api(base, '/api/v1/merchants', {
    method: 'POST', headers: { 'X-Admin-Token': ADMIN }, body: { name },
  });
  assert.equal(res.status, 201, res.text);
  if (accounts.length) {
    const put = await api(base, '/api/v1/merchant/accounts', {
      method: 'PUT', key: res.json.apiKey, body: { accounts },
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
  }
  return res.json;
}

async function order(base, key, body) {
  const res = await api(base, '/api/v1/orders', { method: 'POST', key, body });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
}

// ─── pure helpers ──────────────────────────────────────────────────

test('MDR estimate matches the app rule: 0.4% above ₹2,000, rounded, capped at ₹300', () => {
  assert.equal(mdrFeePaise(0), 0);
  assert.equal(mdrFeePaise(150_000), 0);
  assert.equal(mdrFeePaise(200_000), 0, '₹2,000 is still under the threshold');
  assert.equal(mdrFeePaise(200_100), 800); // ₹2001 × 0.4% = ₹8.004
  assert.equal(mdrFeePaise(499_800), 1999); // ₹4998 × 0.4% = ₹19.992
  assert.equal(mdrFeePaise(750_000), 3000);
  assert.equal(mdrFeePaise(10_000_000), 30_000, 'capped at ₹300');
});

test('date ranges are inclusive IST calendar days with safe defaults', () => {
  const range = resolveRange({ from: '2026-12-27', to: '2026-12-27' });
  assert.equal(range.startIso, '2026-12-26T18:30:00.000Z');
  assert.equal(range.endIso, '2026-12-27T18:30:00.000Z');

  // 2026-12-27 00:10 UTC is already 05:40 IST on the same date.
  const now = Date.parse('2026-12-27T00:10:00.000Z');
  const today = resolveRange({ now });
  assert.equal(today.from, '2026-12-27');
  assert.equal(today.to, '2026-12-27');

  const onlyFrom = resolveRange({ from: '2026-12-20' });
  assert.equal(onlyFrom.from, '2026-12-20');
  assert.equal(onlyFrom.to, '2026-12-20');

  const onlyTo = resolveRange({ to: '2026-12-20' });
  assert.equal(onlyTo.from, '2026-12-20');
  assert.equal(onlyTo.to, '2026-12-20');

  assert.equal(istDay('2026-12-26T18:30:00.000Z'), '2026-12-27');
  assert.equal(istDay('2026-12-26T18:29:59.999Z'), '2026-12-26');

  assert.throws(() => resolveRange({ from: '2026-02-30' }), { code: 'INVALID_DATE_RANGE' });
  assert.throws(() => resolveRange({ from: '27-12-2026' }), { code: 'INVALID_DATE_RANGE' });
  assert.throws(() => resolveRange({ from: '2026-12-28', to: '2026-12-27' }), { code: 'INVALID_DATE_RANGE' });
  assert.throws(() => resolveRange({ from: '2025-01-01', to: '2026-12-31' }), { code: 'DATE_RANGE_TOO_LONG' });
});

// ─── API totals and CSV ────────────────────────────────────────────

test('the summary separates claimed, reported, reconciled and cancelled money', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const a = await order(base, apiKey, { amountRupees: '4998', note: 'Cement bags' });
  const b = await order(base, apiKey, { amountRupees: '1500', note: 'Small bill' });
  const c = await order(base, apiKey, { amountRupees: '2500', note: 'Will cancel' });
  const cancelled = await api(base, `/api/v1/orders/${c.id}/cancel`, { method: 'POST', key: apiKey });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));

  // A: claim all three parts, then reconcile only part 3.
  for (const partNo of [1, 2, 3]) {
    // Part 3 carries the UTR that breaks the equal-amount tie at reconciliation.
    const body = partNo === 3 ? { partNo, utr: '444455556666' } : { partNo };
    const claim = await api(base, `/api/v1/order/${a.token}/claim`, { method: 'POST', body });
    assert.equal(claim.status, 200, JSON.stringify(claim.json));
  }
  const rec = await api(base, `/api/v1/orders/${a.id}/reconcile`, {
    method: 'POST', key: apiKey,
    body: { entries: [{ amountRupees: '1666', utr: '444455556666' }] },
  });
  assert.equal(rec.status, 200, JSON.stringify(rec.json));
  assert.deepEqual(rec.json.reconciled, [3]);

  // Put A, B and C on 2026-12-27 IST (mid-morning).
  for (const id of [a.id, b.id, c.id]) {
    db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run('2026-12-27T05:00:00.000Z', id);
  }

  const res = await api(base, '/api/v1/summary?from=2026-12-27&to=2026-12-27', { key: apiKey });
  assert.equal(res.status, 200, res.text);
  const s = res.json;

  assert.equal(s.from, '2026-12-27');
  assert.equal(s.to, '2026-12-27');
  assert.equal(s.timezone, 'Asia/Kolkata');
  assert.equal(s.orders, 3);
  assert.equal(s.activeOrders, 2);
  assert.equal(s.cancelledOrders, 1);
  assert.equal(s.cancelledPaise, 250_000);
  assert.equal(s.cancelledAmount, '2500.00');
  assert.equal(s.totalPaise, 649_800);
  assert.equal(s.totalAmount, '6498.00');
  assert.equal(s.claimedPaise, 499_800);
  assert.equal(s.observedPaise, 499_800);
  assert.equal(s.reconciledPaise, 166_600);
  assert.equal(s.mdrSavedPaise, 1999);
  assert.equal(s.mdrSavedAmount, '19.99');
  assert.equal(s.parts, 4, 'cancelled order parts are not counted');
  assert.equal(s.partsClaimed, 3);
  assert.equal(s.partsObserved, 3);
  assert.equal(s.partsReconciled, 1);
  assert.equal(s.unmatchedParts, 1);
  assert.equal(s.unreconciledParts, 3);
  assert.deepEqual(s.byStatus, {
    CREATED: 1, PARTIALLY_OBSERVED: 0, OBSERVED: 1, RECONCILED: 0, CANCELLED: 1,
  });
  assert.equal(s.byMerchant.length, 1);
  assert.equal(s.byMerchant[0].merchantName, 'Sharma Traders');
  assert.equal(s.byMerchant[0].totalPaise, 649_800);
  assert.equal(s.byMerchant[0].reconciledPaise, 166_600);
  assert.equal(s.byMerchant[0].mdrSavedPaise, 1999);
  assert.equal(s.byMerchant[0].unmatchedParts, 1);

  // Another merchant sees nothing from this merchant's book.
  const other = await enroll(base, { name: 'Other Shop' });
  const otherSummary = await api(base, '/api/v1/summary?from=2026-12-27&to=2026-12-27', { key: other.apiKey });
  assert.equal(otherSummary.status, 200);
  assert.equal(otherSummary.json.orders, 0);
  assert.equal(otherSummary.json.totalPaise, 0);

  // Bad ranges are refused with a useful code, never 500.
  const reversed = await api(base, '/api/v1/summary?from=2026-12-28&to=2026-12-27', { key: apiKey });
  assert.equal(reversed.status, 400);
  assert.equal(reversed.json.code, 'INVALID_DATE_RANGE');
  const bad = await api(base, '/api/v1/summary?from=2026-13-01', { key: apiKey });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'INVALID_DATE_RANGE');
  const long = await api(base, '/api/v1/summary?from=2025-01-01&to=2026-12-31', { key: apiKey });
  assert.equal(long.status, 400);
  assert.equal(long.json.code, 'DATE_RANGE_TOO_LONG');

  const noKey = await api(base, '/api/v1/summary');
  assert.equal(noKey.status, 401);
  const wrongMethod = await api(base, '/api/v1/summary', { method: 'POST', key: apiKey });
  assert.equal(wrongMethod.status, 405);
});

test('IST midnight boundaries include and exclude the right orders', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const before = await order(base, apiKey, { amountRupees: '1000', note: 'before' });
  const inside = await order(base, apiKey, { amountRupees: '1000', note: 'inside' });
  const after = await order(base, apiKey, { amountRupees: '1000', note: 'after' });

  // 23:59:59.999 IST on the 26th, 00:00 IST on the 27th, 00:00 IST on the 28th.
  db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run('2026-12-26T18:29:59.999Z', before.id);
  db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run('2026-12-26T18:30:00.000Z', inside.id);
  db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run('2026-12-27T18:30:00.000Z', after.id);

  const day27 = await api(base, '/api/v1/summary?from=2026-12-27&to=2026-12-27', { key: apiKey });
  assert.equal(day27.json.orders, 1);
  assert.equal(day27.json.totalPaise, 100_000);

  const day26 = await api(base, '/api/v1/summary?from=2026-12-26&to=2026-12-26', { key: apiKey });
  assert.equal(day26.json.orders, 1);
  const day28 = await api(base, '/api/v1/summary?from=2026-12-28&to=2026-12-28', { key: apiKey });
  assert.equal(day28.json.orders, 1);

  const both = await api(base, '/api/v1/summary?from=2026-12-26&to=2026-12-28', { key: apiKey });
  assert.equal(both.json.orders, 3);
  assert.equal(both.json.totalPaise, 300_000);
});

test('part-level CSV export has one row per part, IST dates and injection guards', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const a = await order(base, apiKey, { amountRupees: '4998', note: 'Cement', merchantOrderId: 'INV-1' });
  const b = await order(base, apiKey, { amountRupees: '1500', note: '=SUM(A1)' });
  const c = await order(base, apiKey, { amountRupees: '2500', note: 'cancelled' });
  await api(base, `/api/v1/orders/${c.id}/cancel`, { method: 'POST', key: apiKey });
  await api(base, `/api/v1/order/${a.token}/claim`, {
    method: 'POST', body: { partNo: 1, utr: '111122223333' },
  });

  const group = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '1200', participants: [{ name: 'Asha', shareRupees: '700' }, { name: 'Ravi', shareRupees: '500' }] },
  });
  assert.equal(group.status, 201, JSON.stringify(group.json));

  const ids = [a.id, b.id, c.id, ...group.json.participants.map(p => p.orderId)];
  for (const id of ids) {
    db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run('2026-12-27T05:00:00.000Z', id);
  }

  const res = await api(base, '/api/v1/export.csv?from=2026-12-27&to=2026-12-27', { key: apiKey });
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /splitpay-parts-2026-12-27-to-2026-12-27\.csv/);
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const lines = res.text.trim().split(/\r?\n/);
  assert.match(lines[0], /^"date_ist","order_id","merchant_order_id"/);
  assert.match(lines[0], /"group_id","participant_name","part_no"/);
  // A: 3 parts, B: 1, C: 2, group: 2 people × 1 part = 8 rows + header.
  assert.equal(lines.length, 1 + 8);
  assert.match(res.text, /"2026-12-27","ord_[a-f0-9]+","INV-1","[a-f0-9]{12}","Sharma Traders","","","1","1666\.00","(primary|second)@bank","OBSERVED","PARTIALLY_OBSERVED","1","111122223333"/);
  assert.match(res.text, /"'=SUM\(A1\)"/, 'formula-like note is neutralised');
  assert.match(res.text, /"Asha","1","700\.00"/);
  assert.match(res.text, /"Ravi","1","500\.00"/);
  assert.match(res.text, /grp_[a-f0-9]{16}/, 'group id is carried on participant rows');

  const other = await enroll(base, { name: 'Other Shop' });
  const otherCsv = await api(base, '/api/v1/export.csv?from=2026-12-27&to=2026-12-27', { key: other.apiKey });
  assert.equal(otherCsv.status, 200);
  assert.equal(otherCsv.text.trim().split(/\r?\n/).length, 1, 'only the header: other merchant rows are private');

  const bad = await api(base, '/api/v1/export.csv?from=nope', { key: apiKey });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'INVALID_DATE_RANGE');
  const noKey = await api(base, '/api/v1/export.csv');
  assert.equal(noKey.status, 401);
});

test('summary counts group bills through their participant orders', async t => {
  const { base, db } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const created = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: apiKey,
    body: { amountRupees: '1200', note: 'Dinner', participants: [{ name: 'Asha', shareRupees: '700' }, { name: 'Ravi', shareRupees: '500' }] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const group = created.json;
  const asha = group.participants[0];
  await api(base, `/api/v1/order/${asha.publicPath.split('/').pop()}/claim`, {
    method: 'POST', body: { partNo: 1 },
  });
  for (const p of group.participants) {
    db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run('2026-12-27T05:00:00.000Z', p.orderId);
  }

  const s = await api(base, '/api/v1/summary?from=2026-12-27&to=2026-12-27', { key: apiKey });
  assert.equal(s.status, 200, s.text);
  assert.equal(s.json.orders, 2);
  assert.equal(s.json.totalPaise, 120_000);
  assert.equal(s.json.claimedPaise, 70_000);
  assert.equal(s.json.observedPaise, 70_000);
  assert.equal(s.json.reconciledPaise, 0);
  assert.equal(s.json.parts, 2);
  assert.equal(s.json.partsObserved, 1);
  assert.equal(s.json.unmatchedParts, 1);

  const direct = reportSummary(db, { from: '2026-12-27', to: '2026-12-27', merchantId: s.json.merchantId });
  assert.equal(direct.totalPaise, 120_000);
  const parts = reportParts(db, { from: '2026-12-27', to: '2026-12-27', merchantId: s.json.merchantId });
  assert.deepEqual(parts.map(p => p.participant_name).sort(), ['Asha', 'Ravi']);
  assert.match(exportPartsCsv(parts), /"Dinner"/);
});
