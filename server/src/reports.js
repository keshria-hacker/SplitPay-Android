/* SplitPay Gateway — daily close, summaries and CSV export (WS-6).
 *
 * A merchant closes a day by looking at orders created on that IST calendar
 * day: what was requested, what was merely claimed, what was seen by a device
 * and what was actually reconciled against a statement. Nothing here changes
 * evidence; it only reports it.
 *
 * All dates are IST (Asia/Kolkata), the market SplitPay serves. `created_at`
 * is stored as UTC ISO text, so the range is converted to UTC bounds and
 * compared lexicographically (all timestamps use the same ISO format).
 */

import { nowIso } from './db.js';
import { paiseToString, ValidationError } from './money.js';

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 366;

// Same estimate as the Android app's `mdrFeeFor()` in state.js: no MDR at or
// below ₹2,000, otherwise 0.4% rounded to the nearest paisa, capped at ₹300.
const MDR_RATE = 0.004;
const MDR_THRESHOLD_PAISE = 2000 * 100;
const MDR_CAP_PAISE = 300 * 100;

export function mdrFeePaise(totalPaise) {
  const total = Number(totalPaise) || 0;
  if (total <= MDR_THRESHOLD_PAISE) return 0;
  return Math.min(Math.round(total * MDR_RATE), MDR_CAP_PAISE);
}

/** YYYY-MM-DD → UTC midnight for that calendar date, or null if invalid. */
function parseDateOnly(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const d = new Date(utc);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { year, month, day, utc };
}

export function istDay(value) {
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return '';
  return new Date(t + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Inclusive IST date range. With only `from`, `to` defaults to `from`; with
 * only `to`, `from` defaults to `to`; with neither, both default to today.
 */
export function resolveRange({ from, to, now = Date.now() } = {}) {
  const today = new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
  const fromRaw = from != null && String(from).trim() ? String(from).trim() : '';
  const toRaw = to != null && String(to).trim() ? String(to).trim() : '';
  const fromStr = fromRaw || toRaw || today;
  const toStr = toRaw || fromRaw || today;

  const start = parseDateOnly(fromStr);
  const end = parseDateOnly(toStr);
  if (!start || !end) {
    throw new ValidationError('from and to must be calendar dates like 2026-12-27', 'INVALID_DATE_RANGE');
  }
  if (start.utc > end.utc) {
    throw new ValidationError('from must be on or before to', 'INVALID_DATE_RANGE');
  }
  const startMs = start.utc - IST_OFFSET_MS;
  const endMs = end.utc + DAY_MS - IST_OFFSET_MS;
  if ((endMs - startMs) / DAY_MS > MAX_RANGE_DAYS) {
    throw new ValidationError(`A report may cover at most ${MAX_RANGE_DAYS} days`, 'DATE_RANGE_TOO_LONG');
  }
  return {
    from: fromStr,
    to: toStr,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  };
}

function orderFilter(range, merchantId) {
  const clauses = ['o.created_at >= ?', 'o.created_at < ?'];
  const params = [range.startIso, range.endIso];
  if (merchantId) {
    clauses.push('o.merchant_id = ?');
    params.push(merchantId);
  }
  return { where: `WHERE ${clauses.join(' AND ')}`, params };
}

/**
 * Totals for orders created in the range. Cancelled orders are counted in
 * `orders`/`cancelledOrders` but excluded from money totals, MDR estimates and
 * part counts, so a cancelled request never looks like revenue.
 */
export function reportSummary(db, { from, to, merchantId = null, now = Date.now() } = {}) {
  const range = resolveRange({ from, to, now });
  const { where, params } = orderFilter(range, merchantId);

  const orderRows = db.prepare(`
    SELECT o.id, o.merchant_id, o.total_paise, o.status, o.created_at,
           m.name AS merchant_name
    FROM orders o
    JOIN merchants m ON m.id = o.merchant_id
    ${where}
    ORDER BY o.created_at ASC
  `).all(...params);

  const partRows = db.prepare(`
    SELECT p.order_id,
           COUNT(*) AS parts,
           COALESCE(SUM(CASE WHEN p.evidence_level >= 1 THEN 1 ELSE 0 END), 0) AS parts_claimed,
           COALESCE(SUM(CASE WHEN p.status IN ('OBSERVED', 'RECONCILED') THEN 1 ELSE 0 END), 0) AS parts_observed,
           COALESCE(SUM(CASE WHEN p.status = 'RECONCILED' THEN 1 ELSE 0 END), 0) AS parts_reconciled,
           COALESCE(SUM(CASE WHEN p.status = 'PENDING' THEN 1 ELSE 0 END), 0) AS parts_pending,
           COALESCE(SUM(CASE WHEN p.evidence_level >= 1 THEN p.amount_paise ELSE 0 END), 0) AS claimed_paise,
           COALESCE(SUM(CASE WHEN p.status IN ('OBSERVED', 'RECONCILED') THEN p.amount_paise ELSE 0 END), 0) AS observed_paise,
           COALESCE(SUM(CASE WHEN p.status = 'RECONCILED' THEN p.amount_paise ELSE 0 END), 0) AS reconciled_paise
    FROM parts p
    JOIN orders o ON o.id = p.order_id
    ${where}
    GROUP BY p.order_id
  `).all(...params);
  const partsByOrder = new Map(partRows.map(r => [r.order_id, r]));

  const byStatus = {
    CREATED: 0,
    PARTIALLY_OBSERVED: 0,
    OBSERVED: 0,
    RECONCILED: 0,
    CANCELLED: 0,
  };
  const merchants = new Map();

  let activeOrders = 0;
  let cancelledOrders = 0;
  let totalPaise = 0;
  let cancelledPaise = 0;
  let claimedPaise = 0;
  let observedPaise = 0;
  let reconciledPaise = 0;
  let mdrSavedPaise = 0;
  let parts = 0;
  let partsClaimed = 0;
  let partsObserved = 0;
  let partsReconciled = 0;
  let unmatchedParts = 0;

  for (const order of orderRows) {
    byStatus[order.status] = (byStatus[order.status] || 0) + 1;

    if (order.status === 'CANCELLED') {
      cancelledOrders += 1;
      cancelledPaise += order.total_paise;
      continue;
    }

    const p = partsByOrder.get(order.id) || {
      parts: 0, parts_claimed: 0, parts_observed: 0, parts_reconciled: 0, parts_pending: 0,
      claimed_paise: 0, observed_paise: 0, reconciled_paise: 0,
    };
    const fee = mdrFeePaise(order.total_paise);

    activeOrders += 1;
    totalPaise += order.total_paise;
    mdrSavedPaise += fee;
    claimedPaise += p.claimed_paise;
    observedPaise += p.observed_paise;
    reconciledPaise += p.reconciled_paise;
    parts += p.parts;
    partsClaimed += p.parts_claimed;
    partsObserved += p.parts_observed;
    partsReconciled += p.parts_reconciled;
    unmatchedParts += p.parts_pending;

    let m = merchants.get(order.merchant_id);
    if (!m) {
      m = {
        merchantId: order.merchant_id,
        merchantName: order.merchant_name || '',
        orders: 0,
        totalPaise: 0,
        claimedPaise: 0,
        observedPaise: 0,
        reconciledPaise: 0,
        mdrSavedPaise: 0,
        parts: 0,
        partsObserved: 0,
        partsReconciled: 0,
        unmatchedParts: 0,
      };
      merchants.set(order.merchant_id, m);
    }
    m.orders += 1;
    m.totalPaise += order.total_paise;
    m.claimedPaise += p.claimed_paise;
    m.observedPaise += p.observed_paise;
    m.reconciledPaise += p.reconciled_paise;
    m.mdrSavedPaise += fee;
    m.parts += p.parts;
    m.partsObserved += p.parts_observed;
    m.partsReconciled += p.parts_reconciled;
    m.unmatchedParts += p.parts_pending;
  }

  const byMerchant = [...merchants.values()]
    .sort((a, b) => b.totalPaise - a.totalPaise || String(a.merchantName).localeCompare(String(b.merchantName)))
    .map(m => ({
      ...m,
      totalAmount: paiseToString(m.totalPaise),
      claimedAmount: paiseToString(m.claimedPaise),
      observedAmount: paiseToString(m.observedPaise),
      reconciledAmount: paiseToString(m.reconciledPaise),
      mdrSavedAmount: paiseToString(m.mdrSavedPaise),
    }));

  return {
    from: range.from,
    to: range.to,
    timezone: 'Asia/Kolkata',
    generatedAt: nowIso(),
    merchantId: merchantId || null,
    orders: orderRows.length,
    activeOrders,
    cancelledOrders,
    cancelledPaise,
    cancelledAmount: paiseToString(cancelledPaise),
    totalPaise,
    totalAmount: paiseToString(totalPaise),
    claimedPaise,
    claimedAmount: paiseToString(claimedPaise),
    observedPaise,
    observedAmount: paiseToString(observedPaise),
    reconciledPaise,
    reconciledAmount: paiseToString(reconciledPaise),
    mdrSavedPaise,
    mdrSavedAmount: paiseToString(mdrSavedPaise),
    parts,
    partsClaimed,
    partsObserved,
    partsReconciled,
    unmatchedParts,
    unreconciledParts: parts - partsReconciled,
    byStatus,
    byMerchant,
  };
}

/** One row per part for orders created in the range, oldest first. */
export function reportParts(db, { from, to, merchantId = null, now = Date.now() } = {}) {
  const range = resolveRange({ from, to, now });
  const { where, params } = orderFilter(range, merchantId);
  return db.prepare(`
    SELECT p.order_id, p.part_no, p.amount_paise, p.account_vpa,
           p.status AS part_status, p.evidence_level, p.utr, p.txn_ref,
           p.claimed_via, p.claimed_at, p.reconciled_at,
           o.merchant_order_id, o.merchant_id, o.status AS order_status,
           o.created_at AS order_created_at, o.note, o.group_id,
           m.name AS merchant_name, gp.name AS participant_name
    FROM parts p
    JOIN orders o ON o.id = p.order_id
    JOIN merchants m ON m.id = o.merchant_id
    LEFT JOIN group_participants gp ON gp.order_id = o.id
    ${where}
    ORDER BY o.created_at ASC, p.order_id ASC, p.part_no ASC
  `).all(...params);
}

/** Quote a CSV cell and neutralise spreadsheet formulas. */
export function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

export const EXPORT_HEADER = [
  'date_ist', 'order_id', 'merchant_order_id', 'merchant_id', 'merchant',
  'group_id', 'participant_name', 'part_no', 'amount_inr', 'account_vpa',
  'part_status', 'order_status', 'evidence_level', 'utr', 'txn_ref',
  'claimed_via', 'claimed_at', 'reconciled_at', 'order_created_at', 'note',
];

/** Part-level CSV for accountants; safe to open in Excel/Numbers. */
export function exportPartsCsv(rows) {
  const lines = [EXPORT_HEADER.map(csvCell).join(',')];
  for (const row of rows) {
    lines.push([
      istDay(row.order_created_at),
      row.order_id,
      row.merchant_order_id || '',
      row.merchant_id,
      row.merchant_name || '',
      row.group_id || '',
      row.participant_name || '',
      row.part_no,
      paiseToString(row.amount_paise),
      row.account_vpa,
      row.part_status,
      row.order_status,
      row.evidence_level || 0,
      row.utr || '',
      row.txn_ref || '',
      row.claimed_via || '',
      row.claimed_at || '',
      row.reconciled_at || '',
      row.order_created_at,
      row.note || '',
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
