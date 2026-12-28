/* SplitPay Gateway — order lifecycle.
 *
 * An order is a merchant's request to collect one bill as several
 * MDR-free UPI parts. The SERVER owns the plan (amounts + account per
 * part) so the payer's app, the merchant's screen and the webhook all
 * describe the same transaction list.
 *
 * Lifecycle and trust boundaries:
 *
 *   CREATED ──claim/alert──▶ PARTIALLY_OBSERVED ──all parts──▶ OBSERVED
 *      │                                                        │
 *      └──────────────reconcile (statement)─────────────────────┴──▶ RECONCILED
 *
 * `OBSERVED` means "an alert said so" — a payer's tap or a phone's
 * notification. It is explicitly NOT settlement. Only a part matched
 * against an imported bank statement becomes RECONCILED, and only an
 * order with every part reconciled becomes RECONCILED.
 */

import { randomUUID } from 'node:crypto';
import { MAX_STATEMENT_ROWS, prioritizeReferences } from './statement-parser.js';
import { cancelSessionsForOrder } from './sessions.js';
import { nowIso, ORDER_STATUS, PART_STATUS, transaction } from './db.js';
import { paiseToString, rupeesToPaise, assertTotalPaise, ValidationError } from './money.js';
import { assignAccounts, planParts } from './split.js';
import { isUpiId, randomToken } from './auth.js';
import { enqueueWebhook } from './webhooks.js';

const MAX_MERCHANT_ORDER_ID = 64;
/**
 * A pasted batch is a convenience, not a bulk import: a bank export goes in
 * as CSV (see statement-parser.js, 1000 rows / 256 KB). Keeping the entry
 * path bounded means a caller cannot turn one request into unbounded work.
 */
export const MAX_RECONCILE_ENTRIES = 200;
const UTR_RE = /^\d{12}$/;
// A UPI app reference (txnId / approvalRef): 12–35 printable characters.
const TXN_REF_RE = /^[\x21-\x7E]{12,35}$/;
const CLAIMED_VIA = new Set(['payer_app', 'payer_web', 'merchant_device']);

/**
 * Evidence levels. Absent evidence is 0 and every level is additive: a
 * reconciled part stays at 3 even if a later claim re-reports it.
 */
const EVIDENCE = Object.freeze({
  NONE: 0,
  CLAIMED: 1,
  OBSERVED: 2,
  RECONCILED: 3,
});

export class ConflictError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ConflictError';
    this.code = code;
    this.statusCode = 409;
  }
}

export class NotFoundError extends Error {
  constructor(message = 'Not found') {
    super(message);
    this.name = 'NotFoundError';
    this.code = 'NOT_FOUND';
    this.statusCode = 404;
  }
}

// ─── helpers ──────────────────────────────────────────────────────

function getMerchant(db, id) {
  return db.prepare('SELECT * FROM merchants WHERE id = ?').get(id) || null;
}

function getAccounts(db, merchantId) {
  return db.prepare('SELECT * FROM accounts WHERE merchant_id = ? ORDER BY position ASC').all(merchantId);
}

function encVpa(vpa) {
  return encodeURIComponent(vpa).replace(/%40/g, '@');
}

function fitName(raw) {
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, 50).join('').trim();
}

/**
 * The QR any UPI app can pay, plus the SplitPay-only `spl` token.
 * Ordinary apps pay `pa` and ignore `spx`/`spl`.
 */
export function buildOrderUri({ merchantName, accounts, token }) {
  const q = ['pa=' + encVpa(accounts[0])];
  const name = fitName(merchantName);
  if (name) q.push('pn=' + encodeURIComponent(name));
  q.push('cu=INR');
  if (accounts.length > 1) q.push('spx=' + accounts.slice(1).map(encVpa).join('~'));
  q.push('spl=' + token);
  return 'upi://pay?' + q.join('&');
}

/**
 * One part on its own — the reason the split exists. The amount is prefilled
 * so a payer cannot send the whole bill into a single VPA and quietly pay MDR.
 * The note is capped because this link is also drawn as a QR code.
 */
export function buildPartUri({ merchantName, account, amountPaise, note = '', partNo = 1, partsCount = 1 }) {
  const q = ['pa=' + encVpa(account)];
  const name = Array.from(fitName(merchantName)).slice(0, 24).join('').trim();
  if (name) q.push('pn=' + encodeURIComponent(name));
  if (Number.isInteger(amountPaise) && amountPaise > 0) {
    q.push('am=' + paiseToString(amountPaise));
  }
  q.push('cu=INR');
  const cleanNote = Array.from(fitName(note)).slice(0, 20).join('').trim();
  q.push('tn=' + encodeURIComponent(`${cleanNote ? cleanNote + ' · ' : ''}part ${partNo}/${partsCount}`));
  return 'upi://pay?' + q.join('&');
}

/** Clean and validate one UPI reference, or return null when absent. */
function cleanReference(value, field, code) {
  if (value == null) return null;
  const candidate = String(value).trim();
  if (!candidate) return null;
  if (!TXN_REF_RE.test(candidate)) {
    throw new ValidationError(`${field} must be 12–35 printable characters`, code);
  }
  return candidate;
}

function normalizeClaimedVia(claimedVia, source) {
  const fallback = source === 'merchant_observer' ? 'merchant_device' : 'payer_app';
  if (claimedVia == null || String(claimedVia).trim() === '') return fallback;
  const value = String(claimedVia).trim();
  if (!CLAIMED_VIA.has(value)) {
    throw new ValidationError('via must be payer_app, payer_web or merchant_device', 'INVALID_CLAIMED_VIA');
  }
  return value;
}

function recomputeStatus(db, orderId) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order) throw new NotFoundError('Order not found');
  if (order.status === ORDER_STATUS.CANCELLED) return order;

  const parts = db.prepare('SELECT status FROM parts WHERE order_id = ?').all(orderId);
  const reconciled = parts.filter(p => p.status === PART_STATUS.RECONCILED).length;
  const observed = parts.filter(p => p.status === PART_STATUS.OBSERVED || p.status === PART_STATUS.RECONCILED).length;

  let status;
  if (reconciled === parts.length) status = ORDER_STATUS.RECONCILED;
  else if (observed === parts.length) status = ORDER_STATUS.OBSERVED;
  else if (observed > 0) status = ORDER_STATUS.PARTIALLY_OBSERVED;
  else status = ORDER_STATUS.CREATED;

  if (status !== order.status) {
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), orderId);
  }
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
}

function loadOrder(db, { id = null, token = null }) {
  const order = id
    ? db.prepare('SELECT * FROM orders WHERE id = ?').get(id)
    : db.prepare('SELECT * FROM orders WHERE token = ?').get(token);
  if (!order) return null;
  const merchant = getMerchant(db, order.merchant_id);
  const parts = db.prepare('SELECT * FROM parts WHERE order_id = ? ORDER BY part_no ASC').all(order.id);
  const accounts = getAccounts(db, order.merchant_id).map(a => a.vpa);
  // A group share is an ordinary order plus a participant row. Loading the
  // row here lets every existing view show whose share it is without a join
  // at each call site.
  const group = db.prepare(`
    SELECT gb.id AS group_id, gp.position, gp.name AS participant_name,
      (SELECT COUNT(*) FROM group_participants WHERE group_id = gb.id) AS participant_count
    FROM group_participants gp
    JOIN group_bills gb ON gb.id = gp.group_id
    WHERE gp.order_id = ?
  `).get(order.id) || null;
  return { order, merchant, parts, accounts, group };
}

export function serializeOrder(db, { order, merchant, parts, accounts, group = null }, { publicView = false } = {}) {
  // Every receiving account goes into the QR, even one that received no part
  // (a tiny order can be smaller than the merchant's account list).
  const usedAccounts = [...new Set(parts.map(p => p.account_vpa))];
  const allAccounts = accounts && accounts.length ? accounts : usedAccounts;
  const payload = {
    id: order.id,
    token: order.token,
    merchantOrderId: order.merchant_order_id,
    status: order.status,
    currency: 'INR',
    amountPaise: order.total_paise,
    amount: paiseToString(order.total_paise),
    note: order.note,
    merchant: { name: merchant ? merchant.name : '' },
    primaryAccount: allAccounts[0] || '',
    accounts: allAccounts,
    orderUri: allAccounts.length ? buildOrderUri({ merchantName: merchant ? merchant.name : '', accounts: allAccounts, token: order.token }) : '',
    parts: parts.map(p => ({
      partNo: p.part_no,
      amountPaise: p.amount_paise,
      amount: paiseToString(p.amount_paise),
      accountVpa: p.account_vpa,
      status: p.status,
      utr: p.utr || null,
      txnRef: p.txn_ref || null,
      approvalRef: p.approval_ref || null,
      evidenceLevel: p.evidence_level || EVIDENCE.NONE,
      source: publicView ? undefined : p.source,
      claimedVia: publicView ? undefined : (p.claimed_via || null),
      claimedAt: p.claimed_at,
      reconciledAt: p.reconciled_at,
    })),
    observedPaise: parts
      .filter(p => p.status === PART_STATUS.OBSERVED || p.status === PART_STATUS.RECONCILED)
      .reduce((sum, p) => sum + p.amount_paise, 0),
    reconciledPaise: parts
      .filter(p => p.status === PART_STATUS.RECONCILED)
      .reduce((sum, p) => sum + p.amount_paise, 0),
    createdAt: order.created_at,
    updatedAt: order.updated_at,
  };
  payload.observedAmount = paiseToString(payload.observedPaise);
  payload.reconciledAmount = paiseToString(payload.reconciledPaise);
  payload.partsCount = payload.parts.length;
  payload.partsObserved = payload.parts.filter(p => p.status !== PART_STATUS.PENDING).length;
  payload.partsReconciled = payload.parts.filter(p => p.status === PART_STATUS.RECONCILED).length;
  if (group) {
    // Public view deliberately omits the group id and every other member's
    // identity: a participant link can only speak for its own share.
    payload.group = {
      ...(publicView ? {} : { id: group.group_id }),
      participantName: group.participant_name,
      participantPosition: group.position,
      participantCount: group.participant_count,
    };
  }
  if (!publicView) {
    payload.merchant.id = merchant ? merchant.id : null;
    // Relative so it works behind any host or proxied path. The payer page
    // needs no key, no cookie and no merchant account.
    payload.publicPath = '/o/' + order.token;
  }
  return payload;
}

function webhookPayload(db, loaded) {
  const view = serializeOrder(db, loaded, { publicView: true });
  return {
    orderId: view.id,
    ...(view.group ? {
      groupId: loaded.group.group_id,
      participantName: view.group.participantName,
      participantPosition: view.group.participantPosition,
    } : {}),
    merchantOrderId: view.merchantOrderId,
    status: view.status,
    amountPaise: view.amountPaise,
    amount: view.amount,
    currency: view.currency,
    note: view.note,
    parts: view.parts,
    partsObserved: view.partsObserved,
    partsReconciled: view.partsReconciled,
    observedPaise: view.observedPaise,
    reconciledPaise: view.reconciledPaise,
  };
}

function emit(db, loaded, event) {
  enqueueWebhook(db, {
    merchant: loaded.merchant,
    order: loaded.order,
    event,
    payload: webhookPayload(db, loaded),
  });
}

/** Queue a webhook for an order after a change, using its fresh state. */
export function emitOrderEvent(db, orderId, event) {
  const loaded = loadOrder(db, { id: orderId });
  if (!loaded) return null;
  emit(db, loaded, event);
  return serializeOrder(db, loaded);
}

/** Recompute an order's aggregate status after its parts changed. */
export function recomputeOrderStatus(db, orderId) {
  return recomputeStatus(db, orderId);
}

// ─── merchant provisioning ────────────────────────────────────────

/** Store a merchant; the plaintext API key is returned to the caller once. */
export function insertMerchant(db, { id, name, apiKeyHash, webhookSecret, webhookUrl = '' }) {
  db.prepare(`
    INSERT INTO merchants (id, name, api_key_hash, webhook_secret, webhook_url, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, name, apiKeyHash, webhookSecret, webhookUrl, nowIso());
}

export function getMerchantById(db, id) {
  return getMerchant(db, id);
}

export function merchantProfile(db, merchantId) {
  const merchant = getMerchant(db, merchantId);
  if (!merchant) throw new NotFoundError('Merchant not found');
  return {
    id: merchant.id,
    name: merchant.name,
    webhookUrl: merchant.webhook_url || '',
    accounts: getAccounts(db, merchantId).map(a => a.vpa),
    createdAt: merchant.created_at,
  };
}

export function setMerchantAccounts(db, merchantId, accounts) {
  if (!getMerchant(db, merchantId)) throw new NotFoundError('Merchant not found');
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new ValidationError('At least one receiving UPI ID is required', 'NO_ACCOUNTS');
  }
  const cleaned = [];
  const seen = new Set();
  for (const raw of accounts) {
    const vpa = String(raw ?? '').trim();
    if (!isUpiId(vpa)) throw new ValidationError(`"${vpa}" is not a valid UPI ID`, 'INVALID_UPI');
    const key = vpa.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(vpa);
    if (cleaned.length > 12) throw new ValidationError('A merchant may have at most 12 receiving accounts', 'TOO_MANY_ACCOUNTS');
  }
  transaction(db, () => {
    db.prepare('DELETE FROM accounts WHERE merchant_id = ?').run(merchantId);
    const insert = db.prepare('INSERT INTO accounts (id, merchant_id, vpa, position, created_at) VALUES (?, ?, ?, ?, ?)');
    cleaned.forEach((vpa, i) => insert.run(randomUUID(), merchantId, vpa, i, nowIso()));
  });
  return merchantProfile(db, merchantId);
}

/**
 * Save the delivery URL and, when asked, mint a new signing secret. A rotated
 * secret is returned in `webhookSecret` on this response only — the old one
 * stops signing immediately, so a receiver still checking the old secret will
 * see signatures fail until it is updated.
 */
export function setMerchantWebhook(db, merchantId, { url, rotateSecret } = {}) {
  if (!getMerchant(db, merchantId)) throw new NotFoundError('Merchant not found');
  const value = url == null ? null : String(url).trim();
  if (value != null && value && !/^https?:\/\//i.test(value)) {
    throw new ValidationError('webhookUrl must be an http(s) URL', 'INVALID_WEBHOOK_URL');
  }
  transaction(db, () => {
    if (value != null) {
      db.prepare('UPDATE merchants SET webhook_url = ? WHERE id = ?').run(value.slice(0, 500), merchantId);
    }
    if (rotateSecret === true) {
      db.prepare('UPDATE merchants SET webhook_secret = ? WHERE id = ?').run(randomToken(24), merchantId);
    }
  });
  const profile = merchantProfile(db, merchantId);
  if (rotateSecret !== true) return profile;
  return { ...profile, webhookSecret: getMerchant(db, merchantId).webhook_secret };
}

// ─── orders ───────────────────────────────────────────────────────

export function createOrder(db, merchantId, input = {}) {
  const merchant = getMerchant(db, merchantId);
  if (!merchant) throw new NotFoundError('Merchant not found');
  const accounts = getAccounts(db, merchantId).map(a => a.vpa);
  if (!accounts.length) throw new ValidationError('Add at least one receiving UPI ID before creating orders', 'NO_ACCOUNTS');

  let amountPaise = input.amountPaise != null
    ? Number(input.amountPaise)
    : rupeesToPaise(input.amountRupees);
  assertTotalPaise(amountPaise);

  const merchantOrderId = input.merchantOrderId != null && String(input.merchantOrderId).trim()
    ? String(input.merchantOrderId).trim().slice(0, MAX_MERCHANT_ORDER_ID)
    : null;

  if (merchantOrderId) {
    const existing = db.prepare('SELECT * FROM orders WHERE merchant_id = ? AND merchant_order_id = ?')
      .get(merchantId, merchantOrderId);
    if (existing) {
      if (existing.total_paise !== amountPaise) {
        throw new ConflictError('merchantOrderId already exists with a different amount', 'ORDER_AMOUNT_MISMATCH');
      }
      const loaded = loadOrder(db, { id: existing.id });
      return { order: serializeOrder(db, loaded), created: false };
    }
  }

  const parts = planParts(amountPaise, { partCount: input.partCount });
  const assignment = assignAccounts(parts, accounts);
  const note = String(input.note ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 100);
  const id = 'ord_' + randomToken(8);
  const token = randomToken(16);
  const createdAt = nowIso();

  transaction(db, () => {
    db.prepare(`
      INSERT INTO orders (id, merchant_id, merchant_order_id, total_paise, note, token, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, merchantId, merchantOrderId, amountPaise, note, token, ORDER_STATUS.CREATED, createdAt, createdAt);

    const insertPart = db.prepare(`
      INSERT INTO parts (order_id, part_no, amount_paise, account_vpa, status)
      VALUES (?, ?, ?, ?, ?)
    `);
    parts.forEach((p, i) => insertPart.run(id, p.partNo, p.amountPaise, assignment[i], PART_STATUS.PENDING));
  });

  const loaded = loadOrder(db, { id });
  emit(db, loaded, 'order.created');
  return { order: serializeOrder(db, loaded), created: true };
}

export function listOrders(db, merchantId, { limit = 50 } = {}) {
  const rows = db.prepare('SELECT id FROM orders WHERE merchant_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(merchantId, Math.max(1, Math.min(200, Number(limit) || 50)));
  return rows.map(r => serializeOrder(db, loadOrder(db, { id: r.id })));
}

/** Every merchant's orders, for the admin console. */
export function listAllOrders(db, { limit = 200, merchantId = null, status = null } = {}) {
  const clauses = [];
  const params = [];
  if (merchantId) { clauses.push('merchant_id = ?'); params.push(merchantId); }
  if (status) { clauses.push('status = ?'); params.push(status); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT id FROM orders ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, Math.max(1, Math.min(500, Number(limit) || 200)));
  return rows.map(r => serializeOrder(db, loadOrder(db, { id: r.id })));
}

/** One order regardless of merchant, for the admin console. */
export function getOrderById(db, orderId) {
  const loaded = loadOrder(db, { id: orderId });
  return loaded ? serializeOrder(db, loaded) : null;
}

/** All merchants with their receiving accounts, oldest first. */
export function listMerchants(db) {
  return db.prepare('SELECT * FROM merchants ORDER BY created_at ASC').all().map(m => ({
    id: m.id,
    name: m.name,
    webhookUrl: m.webhook_url,
    createdAt: m.created_at,
    accounts: getAccounts(db, m.id).map(a => a.vpa),
  }));
}

export function getOrderForMerchant(db, merchantId, orderId) {
  const loaded = loadOrder(db, { id: orderId });
  if (!loaded || loaded.order.merchant_id !== merchantId) throw new NotFoundError('Order not found');
  return serializeOrder(db, loaded);
}

export function getPublicOrder(db, token) {
  const loaded = loadOrder(db, { token });
  if (!loaded) throw new NotFoundError('Order not found');
  return serializeOrder(db, loaded, { publicView: true });
}

/**
 * Record an alert/claim for one part. Never settlement.
 * @param {object} o
 * @param {'payer'|'merchant_observer'} o.source
 */
export function claimPart(db, {
  orderId = null,
  token = null,
  partNo,
  utr = null,
  txnRef = null,
  approvalRef = null,
  claimedVia = null,
  source = 'payer',
}) {
  const loaded = orderId ? loadOrder(db, { id: orderId }) : loadOrder(db, { token });
  if (!loaded) throw new NotFoundError('Order not found');
  if (loaded.order.status === ORDER_STATUS.CANCELLED) {
    throw new ConflictError('This order was cancelled', 'ORDER_CANCELLED');
  }

  const part = loaded.parts.find(p => p.part_no === Number(partNo));
  if (!part) throw new NotFoundError('Part not found');

  let cleanUtr = null;
  if (utr != null && String(utr).trim()) {
    const candidate = String(utr).trim();
    if (!UTR_RE.test(candidate)) throw new ValidationError('UTR must be exactly 12 digits', 'INVALID_UTR');
    cleanUtr = candidate;
  }

  const publicView = !!token && !orderId;
  const cleanTxnRef = cleanReference(txnRef, 'txnRef', 'INVALID_TXN_REF');
  const cleanApprovalRef = cleanReference(approvalRef, 'approvalRef', 'INVALID_APPROVAL_REF');
  const via = normalizeClaimedVia(claimedVia, source);
  // The merchant's own device saw a credit; a payer only says they paid.
  const evidenceLevel = source === 'merchant_observer' ? EVIDENCE.OBSERVED : EVIDENCE.CLAIMED;

  if (part.status === PART_STATUS.RECONCILED) {
    return serializeOrder(db, loadOrder(db, { id: loaded.order.id }), { publicView });
  }

  // A repeated alert must not fan out a second webhook. Re-record only when
  // the claim adds information (a UTR or reference arriving later) or raises
  // the evidence level (the merchant's own device confirming a payer claim).
  const addsNothing =
    (!cleanUtr || part.utr === cleanUtr) &&
    (!cleanTxnRef || part.txn_ref === cleanTxnRef) &&
    (!cleanApprovalRef || part.approval_ref === cleanApprovalRef);
  if (part.status === PART_STATUS.OBSERVED && addsNothing &&
      evidenceLevel <= (part.evidence_level || EVIDENCE.NONE)) {
    return serializeOrder(db, loaded, { publicView });
  }

  if (cleanUtr) {
    const clash = loaded.parts.find(p => p.part_no !== part.part_no && p.utr === cleanUtr);
    if (clash) throw new ConflictError('That UTR is already recorded on another part', 'REFERENCE_ALREADY_USED');
  }

  transaction(db, () => {
    db.prepare(`
      UPDATE parts
      SET status = ?,
          utr = COALESCE(?, utr),
          txn_ref = COALESCE(?, txn_ref),
          approval_ref = COALESCE(?, approval_ref),
          source = CASE WHEN source = 'merchant_observer' OR ? = 'merchant_observer'
                        THEN 'merchant_observer' ELSE COALESCE(source, ?) END,
          claimed_via = CASE WHEN claimed_via = 'merchant_device' OR ? = 'merchant_device'
                             THEN 'merchant_device' ELSE COALESCE(claimed_via, ?) END,
          evidence_level = MAX(COALESCE(evidence_level, 0), ?),
          claimed_at = COALESCE(claimed_at, ?)
      WHERE order_id = ? AND part_no = ?
    `).run(
      PART_STATUS.OBSERVED, cleanUtr, cleanTxnRef, cleanApprovalRef,
      source, source, via, via, evidenceLevel, nowIso(),
      loaded.order.id, part.part_no,
    );
    recomputeStatus(db, loaded.order.id);
  });

  const updated = loadOrder(db, { id: loaded.order.id });
  emit(db, updated, 'order.part_observed');
  if (updated.order.status === ORDER_STATUS.OBSERVED) emit(db, updated, 'order.observed');
  return serializeOrder(db, updated, { publicView });
}

/** One reference belongs to one reconciled part across the merchant's orders and group shares. */
export function referenceLookup(db, merchantId) {
  const query = db.prepare(`
    SELECT 1 FROM parts p JOIN orders o ON o.id = p.order_id
    WHERE o.merchant_id = ? AND p.order_id <> ? AND p.status = 'RECONCILED' AND p.utr = ? LIMIT 1
  `);
  return (orderId, reference) => reference && query.get(merchantId, orderId, reference);
}

export function statementCandidates(parts, entry, amountPaise, utr) {
  const open = parts.filter(p =>
    p.status !== PART_STATUS.RECONCILED && p.amount_paise === amountPaise &&
    (!p.utr || !utr || p.utr === utr) &&
    (!entry.accountVpa || p.account_vpa.toLowerCase() === String(entry.accountVpa).trim().toLowerCase()));
  const exact = utr ? open.filter(p => p.utr === utr) : [];
  const match = exact.length === 1 ? exact[0] :
    (open.length === 1 && !entry.repeatedAmount ? open[0] : null);
  return { open, match };
}

/**
 * Match imported statement entries against parts. An entry reconciles a
 * part only when exactly one open part matches its amount (a UTR match
 * breaks ties). Ambiguous entries are left untouched for a human.
 *
 * With `dryRun` nothing is written and the caller gets the same decisions
 * the real pass would make, so the app can preview before committing.
 *
 * @param {{utr?:string, amountPaise?:number, amountRupees?:string|number, accountVpa?:string}[]} entries
 * @param {{dryRun?:boolean}} [options]
 */
export function reconcileOrder(db, merchantId, orderId, entries, { dryRun = false, fromFile = false } = {}) {
  const loaded = loadOrder(db, { id: orderId });
  if (!loaded || loaded.order.merchant_id !== merchantId) throw new NotFoundError('Order not found');
  // Money for a cancelled order must not be matched back to life: the parts
  // would show RECONCILED while the order stayed CANCELLED, which is worse
  // than either state on its own.
  if (loaded.order.status === ORDER_STATUS.CANCELLED) {
    throw new ConflictError('This order was cancelled', 'ORDER_CANCELLED');
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ValidationError('entries must be a non-empty array', 'INVALID_ENTRIES');
  }
  if (entries.length > (fromFile ? MAX_STATEMENT_ROWS : MAX_RECONCILE_ENTRIES)) {
    throw new ValidationError(
      `A paste may carry at most ${MAX_RECONCILE_ENTRIES} entries; import a CSV for a full statement`,
      'TOO_MANY_ENTRIES',
    );
  }

  // Work on a copy so a dry run and the real pass make identical decisions:
  // a part taken by entry 1 must not be a candidate for entry 2.
  const parts = loaded.parts.map(p => ({ ...p }));
  const reconciledParts = [];
  const matched = [];
  const unmatched = [];
  const ambiguous = [];

  if (fromFile) entries = prioritizeReferences(entries, parts);
  const usedElsewhere = referenceLookup(db, merchantId);
  const applyEntries = () => {
    for (const entry of entries) {
      const amountPaise = entry && entry.amountPaise != null
        ? Number(entry.amountPaise)
        : entry && entry.amountRupees != null
          ? rupeesToPaise(entry.amountRupees)
          : NaN;
      const utr = entry && entry.utr != null && String(entry.utr).trim()
        ? String(entry.utr).trim()
        : null;
      if (utr && !UTR_RE.test(utr)) throw new ValidationError('UTR must be exactly 12 digits', 'INVALID_UTR');
      if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
        throw new ValidationError('Each statement entry needs amountPaise or amountRupees', 'INVALID_ENTRIES');
      }

      const { open, match } = statementCandidates(parts, entry, amountPaise, utr);
      if (!match) {
        (open.length ? ambiguous : unmatched).push({ amountPaise, utr, candidates: open.map(p => p.part_no) });
        continue;
      }
      const reference = utr || match.utr;
      if (usedElsewhere(orderId, reference)) {
        unmatched.push({ amountPaise, utr, candidates: [], reason: 'REFERENCE_ALREADY_USED' });
        continue;
      }
      if (utr) {
        const clash = parts.find(p => p.part_no !== match.part_no && p.utr === utr);
        if (clash) throw new ConflictError('That UTR is already recorded on another part', 'REFERENCE_ALREADY_USED');
      }

      if (!dryRun) {
        db.prepare(`
          UPDATE parts
          SET status = 'RECONCILED', utr = COALESCE(?, utr), source = COALESCE(source, 'statement'),
              evidence_level = ?, claimed_at = COALESCE(claimed_at, ?), reconciled_at = ?
          WHERE order_id = ? AND part_no = ?
        `).run(utr, EVIDENCE.RECONCILED, nowIso(), nowIso(), orderId, match.part_no);
      }

      // The copy drives the next entry's matching in both modes.
      match.status = PART_STATUS.RECONCILED;
      if (utr) match.utr = utr;
      reconciledParts.push(match.part_no);
      matched.push({ partNo: match.part_no, amountPaise: match.amount_paise, utr });
    }

    if (!dryRun) recomputeStatus(db, orderId);
  };

  if (dryRun) applyEntries();
  else transaction(db, applyEntries);

  const updated = dryRun ? loaded : loadOrder(db, { id: orderId });
  if (!dryRun && reconciledParts.length) {
    emit(db, updated, 'order.part_reconciled');
    if (updated.order.status === ORDER_STATUS.RECONCILED) emit(db, updated, 'order.reconciled');
  }

  return {
    order: serializeOrder(db, updated),
    dryRun,
    matched,
    reconciled: reconciledParts,
    unmatched,
    ambiguous,
  };
}

export function cancelOrder(db, merchantId, orderId) {
  const loaded = loadOrder(db, { id: orderId });
  if (!loaded || loaded.order.merchant_id !== merchantId) throw new NotFoundError('Order not found');
  if (loaded.order.group_id) {
    // Cancelling one share would leave the group half-paid and half-cancelled.
    // The whole group must be cancelled (or none of it).
    throw new ConflictError('This order is a share of a group bill; cancel the group bill instead', 'GROUP_BILL_ORDER');
  }
  if (loaded.order.status === ORDER_STATUS.CANCELLED) {
    return serializeOrder(db, loaded);
  }
  if (loaded.parts.some(p => p.status === PART_STATUS.RECONCILED)) {
    throw new ConflictError('Parts are already reconciled against a statement', 'ALREADY_RECONCILED');
  }
  // Closing the order must free every slot it was holding, or those accounts
  // stay blocked until each session's own clock runs out.
  transaction(db, () => {
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?')
      .run(ORDER_STATUS.CANCELLED, nowIso(), orderId);
    cancelSessionsForOrder(db, orderId);
  });
  const updated = loadOrder(db, { id: orderId });
  emit(db, updated, 'order.cancelled');
  return serializeOrder(db, updated);
}
