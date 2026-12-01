import test from 'node:test';
import assert from 'node:assert/strict';
import { planParts, assignAccounts } from '../src/split.js';
import { MAX_PART_PAISE, MAX_TOTAL_PAISE, assertTotalPaise, paiseToString, rupeesToPaise } from '../src/money.js';

test('planParts keeps every part at or below ₹1,999 and sums exactly', () => {
  for (let rupees = 1; rupees <= 10_000; rupees += 7) {
    const total = rupees * 100;
    const parts = planParts(total);
    assert.equal(parts.reduce((s, p) => s + p.amountPaise, 0), total, `sum for ₹${rupees}`);
    assert.ok(parts.every(p => p.amountPaise >= 1 && p.amountPaise <= MAX_PART_PAISE), `limit for ₹${rupees}`);
    assert.equal(parts.length, Math.max(1, Math.ceil(total / MAX_PART_PAISE)));
    assert.deepEqual(parts.map(p => p.partNo), parts.map((_, i) => i + 1));
  }
});

test('orders split into whole rupees only, like the app', () => {
  assert.throws(() => planParts(499_850), /whole rupees/);
  const parts = planParts(10_000, { partCount: 3 });
  assert.deepEqual(parts.map(p => p.amountPaise), [3400, 3300, 3300]);
});

test('amounts outside the app cap are refused', () => {
  assert.throws(() => planParts(0), /positive integer/);
  assert.throws(() => assertTotalPaise(MAX_TOTAL_PAISE + 1), /exceeds/);
  assert.throws(() => assertTotalPaise(0), /at least/);
  assert.equal(assertTotalPaise(MAX_TOTAL_PAISE), MAX_TOTAL_PAISE);
});

test('planParts supports an explicit part count within the feasible band', () => {
  const parts = planParts(600_000, { partCount: 4 });
  assert.equal(parts.length, 4);
  assert.equal(parts.reduce((s, p) => s + p.amountPaise, 0), 600_000);
  assert.throws(() => planParts(600_000, { partCount: 2 }), /At least 4 part/);
});

test('assignAccounts balances totals instead of filling the first account', () => {
  const parts = planParts(499_800);              // ₹4,998 → 3 parts
  const accounts = ['a@bank', 'b@bank', 'c@bank'];
  const assignment = assignAccounts(parts, accounts);
  assert.equal(assignment.length, parts.length);

  const totals = Object.fromEntries(accounts.map(a => [a, 0]));
  assignment.forEach((vpa, i) => { totals[vpa] += parts[i].amountPaise; });
  const values = Object.values(totals);
  assert.ok(Math.max(...values) - Math.min(...values) <= MAX_PART_PAISE);
});

test('assignAccounts round-robins equal parts', () => {
  const parts = planParts(300_000, { partCount: 3 });  // ₹3,000 → 3 × ₹1,000
  const assignment = assignAccounts(parts, ['a@bank', 'b@bank', 'c@bank']);
  assert.equal(new Set(assignment).size, 3);
});

test('rupees parse and format without floating point drift', () => {
  assert.equal(rupeesToPaise('4998.50'), 499_850);
  assert.equal(rupeesToPaise(1999.99), 199_999);
  assert.equal(paiseToString(499_850), '4998.50');
  assert.equal(paiseToString(100), '1.00');
  assert.equal(paiseToString(1), '0.01');
});
