/* SplitPay Gateway — payment sessions (YouPI Phase 1).
 *
 * YouPI's queue engine gives one receiving account exactly one open session
 * at a time and runs two clocks on it: 5 minutes while ACTIVE (the payer is
 * in their UPI app) and 30 seconds while PROCESSING (they say they have
 * paid, and we wait for an observation). This module is that slice, kept
 * separate from SplitPay's evidence model:
 *
 *   INITIATED ──slot free──▶ ACTIVE ──payer says done──▶ PROCESSING
 *       │                     │                            │
 *       │                     ├─ 5 min passes ─▶ EXPIRED   ├─ 30 s passes ─▶ FAILED
 *       └────── cancel ───────┴──────────────▶ CANCELLED   └─ observed ─────▶ OBSERVED_SUCCESS
 *
 * OBSERVED_SUCCESS is an alert, exactly like an order-level OBSERVED: it is
 * not settlement, and it never writes to `parts`. Statement reconciliation
 * remains the only thing that does.
 *
 * Every function takes `nowMs` so the timers are testable without waiting;
 * the routes pass Date.now().
 */

import { randomUUID } from 'node:crypto';
import { SESSION_STATUS, SESSION_TERMINAL, transaction } from './db.js';
import { paiseToString, ValidationError } from './money.js';
import { ConflictError, NotFoundError } from './orders.js';

export const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
export const PROCESSING_WINDOW_MS = 30 * 1000;

const OPEN_STATUSES = `('${SESSION_STATUS.ACTIVE}', '${SESSION_STATUS.PROCESSING}')`;
const MAX_LIST = 200;

function iso(ms) {
  return new Date(ms).toISOString();
}

function isTerminal(status) {
  return SESSION_TERMINAL.includes(status);
}

function view(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderId: row.order_id,
    partNo: row.part_no,
    accountVpa: row.account_vpa,
    amountPaise: row.amount_paise,
    amount: paiseToString(row.amount_paise),
    status: row.status,
    createdAt: row.created_at,
    activatedAt: row.activated_at,
    expiresAt: row.expires_at,
    processingExpiresAt: row.processing_expires_at,
    closedAt: row.closed_at,
  };
}

function row(db, id) {
  return db.prepare('SELECT * FROM payment_sessions WHERE id = ?').get(id) || null;
}

/** The session currently holding this account's slot, if any. */
function openSessionFor(db, accountVpa) {
  return db.prepare(`
    SELECT * FROM payment_sessions
    WHERE account_vpa = ? AND status IN ${OPEN_STATUSES}
    LIMIT 1
  `).get(accountVpa) || null;
}

/**
 * Give the account's slot to its oldest queued session, if the slot is free.
 * Returns the promoted row, or null when the slot is still busy / nothing waits.
 */
export function promoteNext(db, accountVpa, nowMs = Date.now()) {
  if (openSessionFor(db, accountVpa)) return null;

  const queued = db.prepare(`
    SELECT * FROM payment_sessions
    WHERE account_vpa = ? AND status = ?
    ORDER BY created_at ASC, rowid ASC
    LIMIT 1
  `).get(accountVpa, SESSION_STATUS.INITIATED);
  if (!queued) return null;

  db.prepare(`
    UPDATE payment_sessions
    SET status = ?, activated_at = ?, expires_at = ?, updated_at = ?
    WHERE id = ?
  `).run(SESSION_STATUS.ACTIVE, iso(nowMs), iso(nowMs + ACTIVE_WINDOW_MS), iso(nowMs), queued.id);

  return row(db, queued.id);
}

/**
 * Create the session for one part and take a slot if the account is free.
 * One session per part, one open session per account — both are schema
 * invariants, so a racing caller gets a 409 rather than a broken slot.
 */
export function createSession(db, {
  orderId,
  partNo,
  accountVpa,
  amountPaise,
  nowMs = Date.now(),
} = {}) {
  if (!orderId) throw new ValidationError('orderId is required', 'INVALID_ORDER');
  const part = Number(partNo);
  if (!Number.isInteger(part) || part < 1) {
    throw new ValidationError('partNo must be a positive integer', 'INVALID_PART');
  }
  if (!accountVpa) throw new ValidationError('accountVpa is required', 'INVALID_ACCOUNT');
  const amount = Number(amountPaise);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new ValidationError('amountPaise must be a positive integer', 'INVALID_AMOUNT');
  }

  const id = 'ses_' + randomUUID();
  try {
    transaction(db, () => {
      db.prepare(`
        INSERT INTO payment_sessions
          (id, order_id, part_no, account_vpa, amount_paise, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, orderId, part, accountVpa, amount, SESSION_STATUS.INITIATED, iso(nowMs), iso(nowMs));
      promoteNext(db, accountVpa, nowMs);
    });
  } catch (err) {
    if (/UNIQUE constraint failed/.test(String(err && err.message))) {
      throw new ConflictError('A session already exists for this part', 'SESSION_EXISTS');
    }
    throw err;
  }

  return view(row(db, id));
}

export function getSession(db, id) {
  const found = row(db, id);
  if (!found) throw new NotFoundError('Session not found');
  return view(found);
}

export function listSessions(db, { orderId = null, accountVpa = null, limit = 100 } = {}) {
  const clauses = [];
  const params = [];
  if (orderId) { clauses.push('order_id = ?'); params.push(orderId); }
  if (accountVpa) { clauses.push('account_vpa = ?'); params.push(accountVpa); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const capped = Math.max(1, Math.min(MAX_LIST, Number(limit) || 100));
  return db.prepare(`
    SELECT * FROM payment_sessions ${where}
    ORDER BY created_at ASC, rowid ASC
    LIMIT ?
  `).all(...params, capped).map(view);
}

/**
 * The payer says they have paid: ACTIVE → PROCESSING and start the 30-second
 * window. An expired ACTIVE session is closed rather than revived.
 */
export function markPaid(db, id, { nowMs = Date.now() } = {}) {
  const current = row(db, id);
  if (!current) throw new NotFoundError('Session not found');

  if (current.status === SESSION_STATUS.PROCESSING) return view(current);
  if (current.status === SESSION_STATUS.INITIATED) {
    throw new ConflictError(
      'This session is still queued behind another one on the account',
      'SESSION_NOT_ACTIVE',
    );
  }
  if (isTerminal(current.status)) {
    throw new ConflictError(`This session is already ${current.status}`, 'SESSION_CLOSED');
  }
  if (current.expires_at && current.expires_at <= iso(nowMs)) {
    closeAndPromote(db, current, SESSION_STATUS.EXPIRED, nowMs);
    throw new ConflictError(
      'This session expired before the payment was reported',
      'SESSION_EXPIRED',
    );
  }

  db.prepare(`
    UPDATE payment_sessions
    SET status = ?, processing_expires_at = ?, updated_at = ?
    WHERE id = ?
  `).run(SESSION_STATUS.PROCESSING, iso(nowMs + PROCESSING_WINDOW_MS), iso(nowMs), id);

  return view(row(db, id));
}

/** An observation (notification / merchant device) confirms the attempt. */
export function markObserved(db, id, { nowMs = Date.now() } = {}) {
  const current = row(db, id);
  if (!current) throw new NotFoundError('Session not found');
  if (current.status === SESSION_STATUS.OBSERVED_SUCCESS) return view(current);
  if (isTerminal(current.status)) {
    throw new ConflictError(`This session is already ${current.status}`, 'SESSION_CLOSED');
  }

  const closed = closeAndPromote(db, current, SESSION_STATUS.OBSERVED_SUCCESS, nowMs);
  return view(closed);
}

export function markFailed(db, id, { nowMs = Date.now() } = {}) {
  const current = row(db, id);
  if (!current) throw new NotFoundError('Session not found');
  if (current.status === SESSION_STATUS.FAILED) return view(current);
  if (isTerminal(current.status)) {
    throw new ConflictError(`This session is already ${current.status}`, 'SESSION_CLOSED');
  }

  return view(closeAndPromote(db, current, SESSION_STATUS.FAILED, nowMs));
}

export function cancelSession(db, id, { nowMs = Date.now() } = {}) {
  const current = row(db, id);
  if (!current) throw new NotFoundError('Session not found');
  if (current.status === SESSION_STATUS.CANCELLED) return view(current);
  if (isTerminal(current.status)) {
    throw new ConflictError(`This session is already ${current.status}`, 'SESSION_CLOSED');
  }

  return view(closeAndPromote(db, current, SESSION_STATUS.CANCELLED, nowMs));
}

function closeAndPromote(db, current, status, nowMs) {
  transaction(db, () => {
    db.prepare(`
      UPDATE payment_sessions
      SET status = ?, closed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(status, iso(nowMs), iso(nowMs), current.id);
    promoteNext(db, current.account_vpa, nowMs);
  });
  return row(db, current.id);
}

/**
 * Close every open session on an order (called when the order is cancelled),
 * then hand each freed account to its next queued session. Runs inside the
 * caller's transaction; returns the number of sessions closed.
 */
export function cancelSessionsForOrder(db, orderId, nowMs = Date.now()) {
  const stamp = iso(nowMs);
  const open = db.prepare(`
    SELECT id, account_vpa FROM payment_sessions
    WHERE order_id = ? AND status NOT IN (${SESSION_TERMINAL.map(s => `'${s}'`).join(', ')})
  `).all(orderId);
  for (const session of open) {
    db.prepare('UPDATE payment_sessions SET status = ?, closed_at = ?, updated_at = ? WHERE id = ?')
      .run(SESSION_STATUS.CANCELLED, stamp, stamp, session.id);
  }
  for (const account of new Set(open.map(session => session.account_vpa))) {
    promoteNext(db, account, nowMs);
  }
  return open.length;
}

/**
 * Close every session whose clock has run out and hand each freed slot to the
 * next queued session. Called at the top of each session route, so the timers
 * need no daemon; an interval in index.js keeps them honest when nobody asks.
 */
export function sweepSessions(db, nowMs = Date.now()) {
  const stamp = iso(nowMs);
  const expired = db.prepare(`
    SELECT * FROM payment_sessions
    WHERE status = ? AND expires_at IS NOT NULL AND expires_at <= ?
  `).all(SESSION_STATUS.ACTIVE, stamp);

  const failed = db.prepare(`
    SELECT * FROM payment_sessions
    WHERE status = ? AND processing_expires_at IS NOT NULL AND processing_expires_at <= ?
  `).all(SESSION_STATUS.PROCESSING, stamp);

  if (!expired.length && !failed.length) {
    return { expired: 0, failed: 0, promoted: [] };
  }

  const promoted = [];
  transaction(db, () => {
    for (const session of expired) {
      db.prepare('UPDATE payment_sessions SET status = ?, closed_at = ?, updated_at = ? WHERE id = ?')
        .run(SESSION_STATUS.EXPIRED, stamp, stamp, session.id);
    }
    for (const session of failed) {
      db.prepare('UPDATE payment_sessions SET status = ?, closed_at = ?, updated_at = ? WHERE id = ?')
        .run(SESSION_STATUS.FAILED, stamp, stamp, session.id);
    }
    const accounts = new Set([...expired, ...failed].map(s => s.account_vpa));
    for (const account of accounts) {
      const next = promoteNext(db, account, nowMs);
      if (next) promoted.push(view(next));
    }
  });

  return { expired: expired.length, failed: failed.length, promoted };
}

