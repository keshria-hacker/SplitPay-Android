/* SplitPay Gateway — SQLite persistence.
 *
 * Uses Node's built-in `node:sqlite` (no native deps, no daemon), in WAL
 * mode with foreign keys on — the same operational model as YouPI-PG.
 * A single-file database makes the gateway trivially self-hostable.
 *
 * Status vocabulary (deliberately narrow):
 *   CREATED            order placed, nothing reported yet
 *   PARTIALLY_OBSERVED at least one part has an alert/claim
 *   OBSERVED           every part has an alert/claim — NOT settlement
 *   RECONCILED         every part matched an imported bank statement
 *   CANCELLED          merchant cancelled before completion
 *
 * A payer claim or notification alert is never proof of settlement;
 * only a statement-matched RECONCILED part is.
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const ORDER_STATUS = Object.freeze({
  CREATED: 'CREATED',
  PARTIALLY_OBSERVED: 'PARTIALLY_OBSERVED',
  OBSERVED: 'OBSERVED',
  RECONCILED: 'RECONCILED',
  CANCELLED: 'CANCELLED',
});

export const PART_STATUS = Object.freeze({
  PENDING: 'PENDING',
  OBSERVED: 'OBSERVED',
  RECONCILED: 'RECONCILED',
});

/**
 * Payment-session vocabulary (YouPI Phase 1).
 *
 * A session is the *slot* a UPI attempt occupies on one receiving account.
 * It is deliberately separate from a part's evidence: a session timing out
 * says nothing about whether money moved, and OBSERVED_SUCCESS is still an
 * alert, not settlement.
 */
export const SESSION_STATUS = Object.freeze({
  INITIATED: 'INITIATED',        // queued behind another session on the account
  ACTIVE: 'ACTIVE',              // holds the account's slot, 5-minute window
  PROCESSING: 'PROCESSING',      // payer says done, 30-second window
  OBSERVED_SUCCESS: 'OBSERVED_SUCCESS',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
});

export const SESSION_TERMINAL = Object.freeze(
  ['OBSERVED_SUCCESS', 'FAILED', 'EXPIRED', 'CANCELLED'],
);

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS merchants (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  api_key_hash   TEXT NOT NULL,
  webhook_secret TEXT NOT NULL,
  webhook_url    TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  vpa         TEXT NOT NULL,
  position    INTEGER NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_vpa
  ON accounts(merchant_id, lower(vpa));

CREATE TABLE IF NOT EXISTS orders (
  id                TEXT PRIMARY KEY,
  merchant_id       TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  merchant_order_id TEXT,
  total_paise       INTEGER NOT NULL,
  note              TEXT NOT NULL DEFAULT '',
  token             TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL,
  group_id          TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_merchant_ref
  ON orders(merchant_id, merchant_order_id)
  WHERE merchant_order_id IS NOT NULL;

/* A group bill is one merchant request that several people pay in shares.
   Every share becomes an ordinary order (with its own token, parts and public
   payer page), so the existing evidence, session and reconciliation rules
   apply unchanged to each participant. */
CREATE TABLE IF NOT EXISTS group_bills (
  id                TEXT PRIMARY KEY,
  merchant_id       TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  merchant_group_id TEXT,
  total_paise       INTEGER NOT NULL,
  note              TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_group_bills_merchant_ref
  ON group_bills(merchant_id, merchant_group_id)
  WHERE merchant_group_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS parts (
  order_id      TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  part_no       INTEGER NOT NULL,
  amount_paise  INTEGER NOT NULL,
  account_vpa   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'PENDING',
  utr            TEXT,
  source         TEXT,
  claimed_via    TEXT,
  txn_ref        TEXT,
  approval_ref   TEXT,
  evidence_level INTEGER NOT NULL DEFAULT 0,
  claimed_at     TEXT,
  reconciled_at  TEXT,
  PRIMARY KEY (order_id, part_no)
);

CREATE TABLE IF NOT EXISTS group_participants (
  group_id   TEXT NOT NULL REFERENCES group_bills(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  name       TEXT NOT NULL,
  share_paise INTEGER NOT NULL,
  order_id   TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (group_id, position)
);

CREATE INDEX IF NOT EXISTS idx_group_participants_order
  ON group_participants(order_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL,
  event           TEXT NOT NULL,
  payload         TEXT NOT NULL,
  status          TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  delivered_at    TEXT,
  last_error      TEXT
);

CREATE INDEX IF NOT EXISTS idx_webhook_due
  ON webhook_deliveries(status, next_attempt_at);

/* YouPI Phase 1 — one payment session per part, one slot per account.
   The partial unique index is the invariant, not a comment: even a direct
   INSERT cannot give one receiving account two open sessions. */
CREATE TABLE IF NOT EXISTS payment_sessions (
  id                    TEXT PRIMARY KEY,
  order_id              TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  part_no               INTEGER NOT NULL,
  account_vpa           TEXT NOT NULL,
  amount_paise          INTEGER NOT NULL,
  status                TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  activated_at          TEXT,
  expires_at            TEXT,
  processing_expires_at TEXT,
  closed_at             TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_slot_per_account
  ON payment_sessions(account_vpa)
  WHERE status IN ('ACTIVE', 'PROCESSING');

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_session_per_part
  ON payment_sessions(order_id, part_no);

CREATE INDEX IF NOT EXISTS idx_sessions_account
  ON payment_sessions(account_vpa, status, created_at);
`;

/**
 * Columns added after parts shipped. `CREATE TABLE IF NOT EXISTS` leaves an
 * existing database untouched, so they are added explicitly.
 */
const PART_COLUMNS = [
  ['claimed_via', 'TEXT'],
  ['txn_ref', 'TEXT'],
  ['approval_ref', 'TEXT'],
  ['evidence_level', 'INTEGER NOT NULL DEFAULT 0'],
];

function migrate(db) {
  // Group bills arrived after the first orders shipped. Add the link column
  // to an existing database before any query or index refers to it.
  const orderColumns = new Set(db.prepare('PRAGMA table_info(orders)').all().map(c => c.name));
  if (!orderColumns.has('group_id')) {
    db.exec('ALTER TABLE orders ADD COLUMN group_id TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_group ON orders(group_id)');

  const have = new Set(db.prepare('PRAGMA table_info(parts)').all().map(c => c.name));
  const added = [];
  for (const [name, decl] of PART_COLUMNS) {
    if (have.has(name)) continue;
    db.exec(`ALTER TABLE parts ADD COLUMN ${name} ${decl}`);
    added.push(name);
  }

  // One-time backfill: a part already reported before these columns existed
  // is not L0. Its old `source` still tells us who reported it.
  if (added.includes('evidence_level')) {
    db.exec(`
      UPDATE parts SET evidence_level = 3 WHERE status = 'RECONCILED';
      UPDATE parts SET evidence_level = 2
        WHERE status = 'OBSERVED' AND source = 'merchant_observer';
      UPDATE parts SET evidence_level = 1 WHERE status = 'OBSERVED' AND evidence_level = 0;
    `);
  }
  if (added.includes('claimed_via')) {
    db.exec(`
      UPDATE parts SET claimed_via = 'merchant_device'
        WHERE claimed_via IS NULL AND source = 'merchant_observer';
      UPDATE parts SET claimed_via = 'payer_app'
        WHERE claimed_via IS NULL AND status IN ('OBSERVED', 'RECONCILED') AND source = 'payer';
    `);
  }
}

/**
 * Open (and migrate) the gateway database.
 * @param {string} file  path, or ":memory:" for tests
 */
export function openDatabase(file = 'data/splitpay_gateway.sqlite') {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Run `fn` inside an IMMEDIATE transaction, rolling back on any throw. */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

export const nowIso = () => new Date().toISOString();
