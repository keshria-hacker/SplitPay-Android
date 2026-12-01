/* SplitPay Gateway — split planning.
 *
 * These two functions are the server-side twin of the Android app's
 * split.js (`equalSplit` + `defaultAssign`), so a merchant-created order
 * and an app-side plan can never disagree:
 *
 *   planParts()     equal parts in PAISE, every part ≤ ₹1,999
 *   assignAccounts() largest parts first, each onto the account that has
 *                   received the least so far (ties → earliest account)
 *
 * Both are pure and integer-only: no floating point, no rounding drift.
 */

import { MAX_PART_PAISE, ValidationError } from './money.js';

/**
 * Split an order into the minimum number of equal rupee parts, spreading
 * leftover rupees over the FIRST parts (₹100/3 → 34, 33, 33) — exactly the
 * Android app's `evenSplit`. Amounts are whole rupees because that is the
 * whole of the app's plan model; paise are attached only at the edge.
 *
 * @param {number} totalPaise  must be a whole-rupee amount
 * @param {{maxPartPaise?: number, partCount?: number}} [opts]
 * @returns {{partNo:number, amountPaise:number}[]}
 */
export function planParts(totalPaise, opts = {}) {
  const maxPartPaise = opts.maxPartPaise || MAX_PART_PAISE;
  if (!Number.isInteger(totalPaise) || totalPaise < 1) {
    throw new ValidationError('Order amount must be a positive integer in paise', 'INVALID_AMOUNT');
  }
  if (totalPaise % 100 !== 0) {
    throw new ValidationError('SplitPay orders must be whole rupees', 'WHOLE_RUPEES_REQUIRED');
  }

  const totalRupees = totalPaise / 100;
  const maxPartRupees = maxPartPaise / 100;
  const min = Math.max(1, Math.ceil(totalRupees / maxPartRupees));
  let n = min;
  if (opts.partCount != null) {
    const wanted = Math.floor(Number(opts.partCount));
    if (!Number.isFinite(wanted) || wanted < min) {
      throw new ValidationError(`At least ${min} part(s) are required for this amount`, 'TOO_FEW_PARTS');
    }
    // An unnecessary split adds real bank transactions; keep it bounded.
    if (wanted > Math.min(200, totalRupees)) {
      throw new ValidationError('Too many parts for this amount', 'TOO_MANY_PARTS');
    }
    n = wanted;
  }

  const base = Math.floor(totalRupees / n);
  let leftover = totalRupees - base * n;
  const parts = [];
  for (let i = 0; i < n; i++) {
    const amountRupees = base + (leftover > 0 ? 1 : 0);
    if (leftover > 0) leftover--;
    if (amountRupees > maxPartRupees) {
      // Defensive: cannot happen with n >= ceil(total/maxPart), but a bad
      // partCount or a future maxPart change must never emit an MDR-fee part.
      throw new ValidationError('Split plan produced a part above the MDR-free limit', 'PART_TOO_LARGE');
    }
    parts.push({ partNo: i + 1, amountPaise: amountRupees * 100 });
  }
  return parts;
}

/**
 * Balanced part → account assignment.
 * @param {{amountPaise:number}[]} parts
 * @param {string[]} accounts primary first
 * @returns {string[]} account VPA per part
 */
export function assignAccounts(parts, accounts) {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new ValidationError('Merchant has no receiving account', 'NO_ACCOUNTS');
  }
  const totals = new Array(accounts.length).fill(0);
  const assignment = new Array(parts.length).fill(accounts[0]);

  // Biggest parts first so the greedy balance is not left with a large tail.
  const order = parts
    .map((p, i) => [p.amountPaise, i])
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]);

  for (const [amount, i] of order) {
    let best = 0;
    for (let k = 1; k < accounts.length; k++) {
      if (totals[k] < totals[best]) best = k;
    }
    assignment[i] = accounts[best];
    totals[best] += amount;
  }
  return assignment;
}
