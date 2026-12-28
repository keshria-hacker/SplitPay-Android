/* WS-4 — bank statement import.
 *
 * The parser half checks a realistic HDFC/ICICI-shaped export: header aliases,
 * quoted narration, ₹/INR/commas, debit rows, and warnings instead of silent
 * drops. The API half checks that a dry run decides without writing, that the
 * CSV path reconciles exactly like the paste path, and that one UTR can never
 * reconcile two parts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';
import { parseStatement, prioritizeReferences, MAX_CSV_BYTES, MAX_STATEMENT_ROWS } from '../src/statement-parser.js';
import { MAX_RECONCILE_ENTRIES } from '../src/orders.js';

const ADMIN = 'test-admin-token';
const RUPEE = String.fromCodePoint(0x20B9);

// ─── parser ───────────────────────────────────────────────────────

test('a real HDFC-style CSV is read header-first, commas and all', () => {
  const csv = [
    'Date,Narration,Withdrawal Amt,Deposit Amt,Closing Balance',
    `01/10/2026,"UPI/123456789012/SHARMA, TRADERS",,${RUPEE}1,666.00,50000`,
    '02/10/2026,ATM WITHDRAWAL,"1,000.00",,49000',
    '03/10/2026,UPI/987654321098/RAMESH,,1,666,51666',
  ].join('\n');

  const { entries, warnings, skipped } = parseStatement(csv);

  assert.equal(warnings.length, 0);
  assert.equal(skipped, 1, 'the debit row is skipped, never reconciled');
  assert.deepEqual(entries.map(e => e.amountPaise), [166600, 166600]);
  assert.equal(entries[0].utr, '123456789012', 'UTR taken from the narration');
  assert.equal(entries[1].utr, '987654321098');
  assert.deepEqual(entries.map(e => e.line), [2, 4]);
});

test('a TSV with alias headers and INR prefixes parses too', () => {
  const tsv = [
    'Value Date\tDescription\tCredit',
    '01-10-2026\tUPI/123456789012/PAYMENT\tINR 2,000.50',
  ].join('\n');

  const { entries, warnings } = parseStatement(tsv);
  assert.equal(warnings.length, 0);
  assert.deepEqual(entries, [{ amountPaise: 200050, utr: '123456789012', line: 2 }]);
});

test('a header below a title block is still found', () => {
  const csv = [
    'Statement of account',
    'Account: XX1234',
    'Amount,Ref',
    '500,123456789012',
  ].join('\n');

  assert.deepEqual(parseStatement(csv).entries, [{ amountPaise: 50000, utr: '123456789012', line: 4 }]);
});

test('an unreadable row becomes a warning, not a silent drop', () => {
  const csv = [
    'Amount,Narration',
    '500,ok',
    'abc,broken',
    '-,zero marker',
  ].join('\n');

  const { entries, warnings } = parseStatement(csv);
  assert.equal(entries.length, 1);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].line, 3);
  assert.match(warnings[0].message, /not an amount/);
});

test('Cr/Dr suffixes and Indian grouping survive an unquoted export', () => {
  const csv = [
    'Date,Narration,Amount',
    '01/10/2026,UPI CREDIT,1,666.00 Cr',
    '02/10/2026,ATM WITHDRAWAL,1,000.00 Dr',
    '03/10/2026,UPI CREDIT,1,00,000.00',
  ].join('\n');

  const { entries, skipped, warnings } = parseStatement(csv);
  assert.deepEqual(entries.map(e => e.amountPaise), [166600, 10000000]);
  assert.equal(skipped, 1, 'a Dr line is a debit');
  assert.deepEqual(warnings, []);
});

test('a statement without an amount column is refused', () => {
  assert.throws(
    () => parseStatement('Date,Description\n01/10/2026,hello'),
    /No amount column found/,
  );
});

// ─── API ──────────────────────────────────────────────────────────

async function startGateway(t) {
  const db = openDatabase(':memory:');
  const app = createGatewayApp({ db, adminToken: ADMIN, rateLimit: 10_000 });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch { /* already closed */ }
  });

  return { base };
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

async function merchant(base) {
  const res = await api(base, '/api/v1/merchants', {
    method: 'POST',
    headers: { 'X-Admin-Token': ADMIN },
    body: { name: 'Sharma Traders' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  await api(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key: res.json.apiKey, body: { accounts: ['primary@bank'] },
  });
  return res.json.apiKey;
}

async function order(base, key, amountRupees, partCount) {
  const res = await api(base, '/api/v1/orders', {
    method: 'POST', key, body: { amountRupees, partCount },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
}

test('a dry run reports its decisions and writes nothing', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const created = await order(base, key, '1500', 1);

  const preview = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key, body: { entries: [{ amountRupees: '1500' }], dryRun: true },
  });

  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.dryRun, true);
  assert.equal(preview.json.matched.length, 1);
  assert.equal(preview.json.matched[0].partNo, 1);
  assert.equal(preview.json.reconciled.length, 1);

  const after = await api(base, `/api/v1/orders/${created.id}`, { key });
  assert.equal(after.json.status, 'CREATED', 'a preview must not mutate the order');
  assert.equal(after.json.parts[0].status, 'PENDING');
});

test('a CSV commits through the same matcher as a paste, then stops matching', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const created = await order(base, key, '1500', 1);

  const csv = 'Date,Narration,Deposit Amt\n01/10/2026,"UPI/123456789012/SHARMA, TRADERS",1500';
  const commit = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key, body: { csv },
  });

  assert.equal(commit.status, 200, JSON.stringify(commit.json));
  assert.deepEqual(commit.json.reconciled, [1]);
  assert.deepEqual(commit.json.warnings, []);
  assert.equal(commit.json.order.status, 'RECONCILED');
  assert.equal(commit.json.order.parts[0].utr, '123456789012');

  const again = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key, body: { csv },
  });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json.reconciled, [], 'an already-reconciled part is not matched twice');
  assert.equal(again.json.unmatched.length, 1);
});

test('equal-amount parts are ambiguous and left alone', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const created = await order(base, key, '4998', 3);

  const preview = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key, body: { csv: 'Amount\n1666', dryRun: true },
  });

  assert.equal(preview.json.ambiguous.length, 1);
  assert.deepEqual(preview.json.ambiguous[0].candidates, [1, 2, 3]);
  assert.deepEqual(preview.json.matched, []);
});

test('one UTR cannot reconcile two parts', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const created = await order(base, key, '3001', 2);
  const [first, second] = created.parts.map(p => p.amount);
  assert.notEqual(first, second, 'the fixture needs two different amounts');

  const csv = `Amount,Ref\n${first},123456789012\n${second},123456789012`;
  const res = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key, body: { csv },
  });

  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.code, 'REFERENCE_ALREADY_USED');
});

test('a cancelled order refuses reconciliation and keeps its parts', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const created = await order(base, key, '1500', 1);

  const cancel = await api(base, `/api/v1/orders/${created.id}/cancel`, { method: 'POST', key });
  assert.equal(cancel.status, 200);

  const res = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key, body: { entries: [{ amountRupees: '1500' }] },
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.code, 'ORDER_CANCELLED');

  const after = await api(base, `/api/v1/orders/${created.id}`, { key });
  assert.equal(after.json.status, 'CANCELLED');
  assert.equal(after.json.parts[0].status, 'PENDING', 'nothing was reconciled');
});

test('a paste with more entries than the documented cap is refused', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const created = await order(base, key, '1500', 1);

  const entries = Array.from({ length: MAX_RECONCILE_ENTRIES + 1 }, () => ({ amountRupees: '1500' }));
  const res = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key, body: { entries },
  });

  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.equal(res.json.code, 'TOO_MANY_ENTRIES');

  // The cap is a boundary, not a blanket refusal: exactly the limit is accepted.
  const atLimit = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key,
    body: { entries: entries.slice(0, MAX_RECONCILE_ENTRIES), dryRun: true },
  });
  assert.equal(atLimit.status, 200, JSON.stringify(atLimit.json));
  assert.equal(atLimit.json.dryRun, true);
  assert.equal(atLimit.json.unmatched.length, MAX_RECONCILE_ENTRIES - 1);
});

test('a statement with more credit rows than the documented cap is refused', () => {
  const rows = Array.from({ length: MAX_STATEMENT_ROWS + 1 }, () => '1,123456789012');
  const csv = ['Amount,Ref', ...rows].join('\n');

  assert.throws(
    () => parseStatement(csv),
    /at most 1000 credit rows/,
  );
});

test('a statement larger than 256 KB is refused', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const created = await order(base, key, '1500', 1);

  const csv = 'Amount,Narration\n1500,' + 'x'.repeat(MAX_CSV_BYTES + 1);
  const res = await api(base, `/api/v1/orders/${created.id}/reconcile`, {
    method: 'POST', key, body: { csv },
  });

  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.equal(res.json.code, 'STATEMENT_TOO_LARGE');
});

test('positive debit rows, unclear directions and shifted columns cannot pass as credits', () => {
  const split = parseStatement('Debit Amount,Credit Amount,Ref\n600,,123456789012\n,800,123456789013');
  assert.deepEqual(split.entries.map(e => e.amountPaise), [80000]);
  const typed = parseStatement('Amount,Dr/Cr,Ref\n500,DR,123456789012\n800,Cr,123456789013\n300,?,\n100,Cr');
  assert.equal(typed.skipped, 1);
  assert.equal(typed.warnings.length, 2);
  assert.deepEqual(typed.entries.map(e => e.amountPaise), [80000]);
  assert.throws(() => parseStatement('Debit Amount,UTR\n100,123456789012'), /No amount column/);
});

test('a merchant cannot match the same UTR across two different orders', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const a = await order(base, key, '500', 1);
  const b = await order(base, key, '500', 1);
  const match = id => api(base, '/api/v1/orders/' + id + '/reconcile', {
    method: 'POST', key, body: { csv: 'Amount,UTR\n500,123456789012' },
  });
  assert.equal((await match(a.id)).json.matched.length, 1);
  const second = await match(b.id);
  assert.equal(second.json.unmatched[0].reason, 'REFERENCE_ALREADY_USED');
  assert.equal(second.json.order.parts[0].status, 'PENDING');
});

test('a 201-credit file is accepted but competing credits need a matching reported UTR', async t => {
  const { base } = await startGateway(t);
  const key = await merchant(base);
  const bill = await order(base, key, '500', 1);
  const csv = ['Amount,UTR', '500,123456789012', '500,123456789013', ...Array(199).fill('300,')].join('\n');
  const result = await api(base, '/api/v1/orders/' + bill.id + '/reconcile', {
    method: 'POST', key, body: { csv },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.matched.length, 0);
  assert.equal(result.json.ambiguous.length, 2);
  assert.equal(result.json.unmatched.length, 199);
});

test('a known UTR is reserved before assessing the remaining equal credits', () => {
  const rows = parseStatement('Amount,Ref\n500,123456789012\n500,123456789013').entries;
  const ordered = prioritizeReferences(rows, [{ amountPaise: 50000, utr: '123456789013' }]);
  assert.deepEqual(ordered.map(e => e.line), [3, 2]);
  assert.equal(ordered.some(e => e.repeatedAmount), false);
  assert.equal(prioritizeReferences(rows, []).every(e => e.repeatedAmount), true);
});
