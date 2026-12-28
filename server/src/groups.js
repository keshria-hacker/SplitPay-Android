/* SplitPay Gateway — group bills (one bill, several people paying shares).
 *
 * A group bill is a merchant request that is split between named people.
 * Each participant's share becomes an ordinary order with its own token,
 * parts, payer page and statement evidence. That reuse is deliberate:
 *
 *   - every part stays at or below ₹1,999 (MDR-free);
 *   - each participant link can only read and claim its own share;
 *   - payment sessions, webhooks and reconciliation rules are unchanged;
 *   - the SplitPay app can scan a participant order QR with no new protocol.
 *
 * Group-level reconciliation matches one statement against the parts of all
 * participants. Equal amounts shared across participants stay ambiguous unless
 * a UTR (recorded on a claim) breaks the tie — the gateway never guesses.
 *
 * Nothing here settles money. Group status is derived from its child orders:
 * OBSERVED still means "an alert said so", RECONCILED means every part matched
 * a statement the merchant imported.
 */

import { MAX_STATEMENT_ROWS, prioritizeReferences } from './statement-parser.js';
import { cancelSessionsForOrder } from './sessions.js';
import { nowIso, ORDER_STATUS, PART_STATUS, transaction } from './db.js';
import { paiseToString, rupeesToPaise, assertTotalPaise, ValidationError } from './money.js';
import { assignAccounts, planParts } from './split.js';
import { randomToken } from './auth.js';
import { enqueueWebhook } from './webhooks.js';
import {
  ConflictError,
  MAX_RECONCILE_ENTRIES, referenceLookup, statementCandidates,
  NotFoundError,
  emitOrderEvent,
  getOrderById,
  recomputeOrderStatus,
} from './orders.js';

export const MAX_GROUP_PARTICIPANTS = 20;
const MAX_PARTICIPANT_NAME = 40;
const MAX_MERCHANT_GROUP_ID = 64;
const UTR_RE = /^\d{12}$/;

function cleanText(raw, max) {
  const s = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(s).slice(0, max).join('').trim();
}

function parseTotalPaise(input) {
  const paise = input.amountPaise != null
    ? Number(input.amountPaise)
    : rupeesToPaise(input.amountRupees);
  if (!Number.isInteger(paise) || paise % 100 !== 0) {
    throw new ValidationError('Group bill amounts must be whole rupees', 'WHOLE_RUPEES_REQUIRED');
  }
  assertTotalPaise(paise);
  return paise;
}

/**
 * Turn the requested participants into whole-rupee shares.
 *
 * Three modes, decided by what the caller supplies:
 *   - every participant has `shareRupees`/`sharePaise` → custom shares that
 *     must sum exactly to the total;
 *   - every participant has a positive integer `weight` → proportional split
 *     with leftover rupees given to the largest remainders;
 *   - otherwise → equal split, leftover rupees over the first participants.
 */
function buildShares(totalPaise, rawParticipants) {
  if (!Array.isArray(rawParticipants)) {
    throw new ValidationError('participants must be an array', 'INVALID_PARTICIPANTS');
  }
  if (rawParticipants.length < 2) {
    throw new ValidationError('A group bill needs at least two participants', 'TOO_FEW_PARTICIPANTS');
  }
  if (rawParticipants.length > MAX_GROUP_PARTICIPANTS) {
    throw new ValidationError(
      `A group bill may have at most ${MAX_GROUP_PARTICIPANTS} participants`,
      'TOO_MANY_PARTICIPANTS',
    );
  }

  const people = rawParticipants.map((raw, index) => {
    if (raw == null || typeof raw === 'string') {
      return { name: cleanText(raw, MAX_PARTICIPANT_NAME) || `Guest ${index + 1}`, input: {} };
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValidationError(`Participant ${index + 1} must be a name or an object`, 'INVALID_PARTICIPANTS');
    }
    return {
      name: cleanText(raw.name, MAX_PARTICIPANT_NAME) || `Guest ${index + 1}`,
      input: raw,
    };
  });

  const totalRupees = totalPaise / 100;
  const n = people.length;
  const hasShare = p => p.input.sharePaise != null || p.input.shareRupees != null;
  const hasWeight = p => p.input.weight != null;
  const shareCount = people.filter(hasShare).length;
  const weightCount = people.filter(hasWeight).length;

  if (shareCount > 0 && (shareCount < n || weightCount > 0)) {
    throw new ValidationError(
      'Give every participant a shareRupees/sharePaise, and do not mix shares with weights',
      'INCOMPLETE_SHARES',
    );
  }
  if (weightCount > 0 && weightCount < n) {
    throw new ValidationError('Give every participant a weight or none', 'INCOMPLETE_WEIGHTS');
  }

  let rupeeShares;

  if (shareCount === n) {
    const sharesPaise = people.map((p, index) => {
      const value = p.input.sharePaise != null
        ? Number(p.input.sharePaise)
        : rupeesToPaise(p.input.shareRupees);
      if (!Number.isInteger(value) || value % 100 !== 0 || value <= 0) {
        throw new ValidationError(`Participant ${index + 1}'s share must be a positive whole-rupee amount`, 'INVALID_SHARE');
      }
      return value;
    });
    const sum = sharesPaise.reduce((s, v) => s + v, 0);
    if (sum !== totalPaise) {
      throw new ValidationError(
        `Participant shares add up to ₹${sum / 100}, not ₹${totalRupees}`,
        'GROUP_SHARES_MISMATCH',
      );
    }
    rupeeShares = sharesPaise.map(v => v / 100);
  } else if (weightCount === n) {
    if (totalRupees < n) {
      throw new ValidationError('Amount is too small to give every participant at least ₹1', 'GROUP_AMOUNT_TOO_SMALL');
    }
    const weights = people.map((p, index) => {
      const w = Number(p.input.weight);
      if (!Number.isInteger(w) || w < 1 || w > 10_000) {
        throw new ValidationError(`Participant ${index + 1}'s weight must be an integer from 1 to 10000`, 'INVALID_WEIGHT');
      }
      return w;
    });
    const sumWeights = weights.reduce((s, w) => s + w, 0);
    const base = weights.map(w => Math.floor((totalRupees * w) / sumWeights));
    const remainders = weights.map((w, i) => ({ i, rem: (totalRupees * w) % sumWeights }));
    let left = totalRupees - base.reduce((s, v) => s + v, 0);
    remainders.sort((a, b) => b.rem - a.rem || a.i - b.i);
    for (let k = 0; k < remainders.length && left > 0; k++) {
      base[remainders[k].i] += 1;
      left -= 1;
    }
    rupeeShares = base;
  } else {
    if (totalRupees < n) {
      throw new ValidationError('Amount is too small to give every participant at least ₹1', 'GROUP_AMOUNT_TOO_SMALL');
    }
    const base = Math.floor(totalRupees / n);
    const left = totalRupees - base * n;
    rupeeShares = people.map((_, i) => base + (i < left ? 1 : 0));
  }

  return people.map((p, i) => ({
    name: p.name,
    sharePaise: rupeeShares[i] * 100,
  }));
}

function loadGroup(db, { id, merchantId = null }) {
  const group = merchantId
    ? db.prepare('SELECT * FROM group_bills WHERE id = ? AND merchant_id = ?').get(id, merchantId)
    : db.prepare('SELECT * FROM group_bills WHERE id = ?').get(id);
  if (!group) throw new NotFoundError('Group bill not found');
  const merchant = db.prepare('SELECT * FROM merchants WHERE id = ?').get(group.merchant_id) || null;
  const rows = db.prepare(`
    SELECT position, name, share_paise, order_id
    FROM group_participants
    WHERE group_id = ?
    ORDER BY position ASC
  `).all(group.id).map(row => ({ ...row, order: getOrderById(db, row.order_id) }));
  return { group, merchant, rows };
}

export function deriveGroupStatus(orders) {
  if (!orders.length) return ORDER_STATUS.CREATED;
  if (orders.every(o => o.status === ORDER_STATUS.CANCELLED)) return ORDER_STATUS.CANCELLED;
  if (orders.every(o => o.status === ORDER_STATUS.RECONCILED)) return ORDER_STATUS.RECONCILED;
  if (orders.every(o => o.status === ORDER_STATUS.OBSERVED || o.status === ORDER_STATUS.RECONCILED)) {
    return ORDER_STATUS.OBSERVED;
  }
  if (orders.some(o => o.status !== ORDER_STATUS.CREATED && o.status !== ORDER_STATUS.CANCELLED)) {
    return ORDER_STATUS.PARTIALLY_OBSERVED;
  }
  return ORDER_STATUS.CREATED;
}

export function serializeGroup(db, loaded) {
  const { group, merchant, rows } = loaded;
  const orders = rows.map(r => r.order);
  const status = deriveGroupStatus(orders);

  const participants = rows.map(r => {
    const o = r.order;
    const claimedPaise = o.parts.reduce(
      (sum, p) => sum + ((p.evidenceLevel || 0) >= 1 ? p.amountPaise : 0), 0,
    );
    return {
      position: r.position,
      name: r.name,
      sharePaise: r.share_paise,
      share: paiseToString(r.share_paise),
      orderId: o.id,
      status: o.status,
      orderStatus: o.status,
      partsCount: o.partsCount,
      partsObserved: o.partsObserved,
      partsReconciled: o.partsReconciled,
      claimedPaise,
      claimedAmount: paiseToString(claimedPaise),
      observedPaise: o.observedPaise,
      observedAmount: o.observedAmount,
      reconciledPaise: o.reconciledPaise,
      reconciledAmount: o.reconciledAmount,
      publicPath: o.publicPath,
      orderUri: o.orderUri,
    };
  });

  const parts = orders.flatMap(o => o.parts.map(p => ({
    participantPosition: o.group ? o.group.participantPosition : null,
    participantName: o.group ? o.group.participantName : '',
    orderId: o.id,
    partNo: p.partNo,
    amountPaise: p.amountPaise,
    amount: p.amount,
    accountVpa: p.accountVpa,
    status: p.status,
    evidenceLevel: p.evidenceLevel || 0,
    utr: p.utr || null,
    txnRef: p.txnRef || null,
    claimedAt: p.claimedAt || null,
    reconciledAt: p.reconciledAt || null,
  })));

  const sum = (list, fn) => list.reduce((s, item) => s + fn(item), 0);
  const claimedPaise = participants.reduce((s, p) => s + p.claimedPaise, 0);
  const observedPaise = orders.reduce((s, o) => s + o.observedPaise, 0);
  const reconciledPaise = orders.reduce((s, o) => s + o.reconciledPaise, 0);
  const updatedAt = orders.reduce(
    (latest, o) => (o.updatedAt && o.updatedAt > latest ? o.updatedAt : latest),
    group.created_at,
  );

  return {
    id: group.id,
    merchantGroupId: group.merchant_group_id || null,
    status,
    currency: 'INR',
    amountPaise: group.total_paise,
    amount: paiseToString(group.total_paise),
    note: group.note || '',
    merchant: {
      id: merchant ? merchant.id : group.merchant_id,
      name: merchant ? merchant.name : '',
    },
    participantsCount: participants.length,
    participantsStarted: orders.filter(o => o.partsObserved > 0).length,
    participantsReported: orders.filter(o => o.status === ORDER_STATUS.OBSERVED || o.status === ORDER_STATUS.RECONCILED).length,
    participantsReconciled: orders.filter(o => o.status === ORDER_STATUS.RECONCILED).length,
    partsCount: parts.length,
    partsObserved: sum(parts, p => (p.status !== PART_STATUS.PENDING ? 1 : 0)),
    partsReconciled: sum(parts, p => (p.status === PART_STATUS.RECONCILED ? 1 : 0)),
    claimedPaise,
    claimedAmount: paiseToString(claimedPaise),
    observedPaise,
    observedAmount: paiseToString(observedPaise),
    reconciledPaise,
    reconciledAmount: paiseToString(reconciledPaise),
    participants,
    parts,
    createdAt: group.created_at,
    updatedAt,
  };
}

function emitGroupWebhook(db, loaded, event) {
  if (!loaded.merchant || !loaded.merchant.webhook_url) return null;
  const anchor = db.prepare(`
    SELECT order_id FROM group_participants
    WHERE group_id = ?
    ORDER BY position ASC
    LIMIT 1
  `).get(loaded.group.id);
  if (!anchor) return null;
  const view = serializeGroup(db, loaded);
  return enqueueWebhook(db, {
    merchant: loaded.merchant,
    order: { id: anchor.order_id },
    event,
    payload: {
      groupId: view.id,
      merchantGroupId: view.merchantGroupId,
      status: view.status,
      amountPaise: view.amountPaise,
      amount: view.amount,
      currency: view.currency,
      note: view.note,
      participantsCount: view.participantsCount,
      participantsReported: view.participantsReported,
      participantsReconciled: view.participantsReconciled,
      claimedPaise: view.claimedPaise,
      observedPaise: view.observedPaise,
      reconciledPaise: view.reconciledPaise,
      participants: view.participants.map(p => ({
        position: p.position,
        name: p.name,
        sharePaise: p.sharePaise,
        share: p.share,
        orderId: p.orderId,
        status: p.status,
        partsObserved: p.partsObserved,
        partsReconciled: p.partsReconciled,
      })),
    },
  });
}

export function createGroupBill(db, merchantId, input = {}) {
  const merchant = db.prepare('SELECT * FROM merchants WHERE id = ?').get(merchantId);
  if (!merchant) throw new NotFoundError('Merchant not found');
  const accounts = db.prepare('SELECT vpa FROM accounts WHERE merchant_id = ? ORDER BY position ASC')
    .all(merchantId).map(a => a.vpa);
  if (!accounts.length) {
    throw new ValidationError('Add at least one receiving UPI ID before creating group bills', 'NO_ACCOUNTS');
  }

  const totalPaise = parseTotalPaise(input);
  const shares = buildShares(totalPaise, input.participants);
  const note = cleanText(input.note, 100);
  const merchantGroupId = input.merchantGroupId != null && String(input.merchantGroupId).trim()
    ? String(input.merchantGroupId).trim().slice(0, MAX_MERCHANT_GROUP_ID)
    : null;

  if (merchantGroupId) {
    const existing = db.prepare('SELECT * FROM group_bills WHERE merchant_id = ? AND merchant_group_id = ?')
      .get(merchantId, merchantGroupId);
    if (existing) {
      if (existing.total_paise !== totalPaise) {
        throw new ConflictError('merchantGroupId already exists with a different amount', 'GROUP_AMOUNT_MISMATCH');
      }
      const loadedExisting = loadGroup(db, { id: existing.id, merchantId });
      const existingShares = loadedExisting.rows.map(r => ({ name: r.name, sharePaise: r.share_paise }));
      if (JSON.stringify(existingShares) !== JSON.stringify(shares)) {
        throw new ConflictError('merchantGroupId already exists with different participants', 'GROUP_PARTICIPANTS_MISMATCH');
      }
      return { group: serializeGroup(db, loadedExisting), created: false };
    }
  }

  // Validate every share's plan before writing any row.
  const plans = shares.map(share => {
    const parts = planParts(share.sharePaise);
    const assignment = assignAccounts(parts, accounts);
    return {
      ...share,
      orderId: 'ord_' + randomToken(8),
      token: randomToken(16),
      parts,
      assignment,
    };
  });

  const id = 'grp_' + randomToken(8);
  const createdAt = nowIso();

  transaction(db, () => {
    db.prepare(`
      INSERT INTO group_bills (id, merchant_id, merchant_group_id, total_paise, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, merchantId, merchantGroupId, totalPaise, note, createdAt);

    const insertOrder = db.prepare(`
      INSERT INTO orders
        (id, merchant_id, merchant_order_id, total_paise, note, token, status, group_id, created_at, updated_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertPart = db.prepare(`
      INSERT INTO parts (order_id, part_no, amount_paise, account_vpa, status)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertParticipant = db.prepare(`
      INSERT INTO group_participants (group_id, position, name, share_paise, order_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    plans.forEach((plan, index) => {
      insertOrder.run(
        plan.orderId, merchantId, plan.sharePaise, note, plan.token,
        ORDER_STATUS.CREATED, id, createdAt, createdAt,
      );
      plan.parts.forEach((part, partIndex) => {
        insertPart.run(
          plan.orderId, part.partNo, part.amountPaise, plan.assignment[partIndex],
          PART_STATUS.PENDING,
        );
      });
      insertParticipant.run(id, index + 1, plan.name, plan.sharePaise, plan.orderId, createdAt);
    });
  });

  const loaded = loadGroup(db, { id });
  emitGroupWebhook(db, loaded, 'group.created');
  return { group: serializeGroup(db, loaded), created: true };
}

export function listGroupBills(db, merchantId, { limit = 50 } = {}) {
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = db.prepare('SELECT id FROM group_bills WHERE merchant_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(merchantId, max);
  return rows.map(r => serializeGroup(db, loadGroup(db, { id: r.id })));
}

export function listAllGroupBills(db, { limit = 100, merchantId = null, status = null } = {}) {
  const max = Math.max(1, Math.min(300, Number(limit) || 100));
  const clauses = [];
  const params = [];
  if (merchantId) { clauses.push('merchant_id = ?'); params.push(merchantId); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT id FROM group_bills ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, status ? 300 : max);
  const groups = rows.map(r => serializeGroup(db, loadGroup(db, { id: r.id })));
  return (status ? groups.filter(g => g.status === status) : groups).slice(0, max);
}

export function getGroupBillForMerchant(db, merchantId, groupId) {
  return serializeGroup(db, loadGroup(db, { id: groupId, merchantId }));
}

export function getGroupBillById(db, groupId) {
  try {
    return serializeGroup(db, loadGroup(db, { id: groupId }));
  } catch (err) {
    if (err instanceof NotFoundError) return null;
    throw err;
  }
}

export function cancelGroupBill(db, merchantId, groupId) {
  const loaded = loadGroup(db, { id: groupId, merchantId });
  const orders = loaded.rows.map(r => r.order);
  if (orders.every(o => o.status === ORDER_STATUS.CANCELLED)) {
    return serializeGroup(db, loaded);
  }
  if (orders.some(o => o.parts.some(p => p.status === PART_STATUS.RECONCILED))) {
    throw new ConflictError('Parts are already reconciled against a statement', 'ALREADY_RECONCILED');
  }

  const changed = orders.filter(o => o.status !== ORDER_STATUS.CANCELLED).map(o => o.id);
  transaction(db, () => {
    const ts = nowIso();
    const update = db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?');
    for (const orderId of changed) {
      update.run(ORDER_STATUS.CANCELLED, ts, orderId);
      // Free every receiving-account slot this share was holding.
      cancelSessionsForOrder(db, orderId);
    }
  });

  for (const orderId of changed) emitOrderEvent(db, orderId, 'order.cancelled');
  const fresh = loadGroup(db, { id: groupId, merchantId });
  emitGroupWebhook(db, fresh, 'group.cancelled');
  return serializeGroup(db, fresh);
}

/**
 * Match one bank statement against every open part in a group bill.
 * Equal amounts across participants are ambiguous unless a UTR resolves them.
 */
export function reconcileGroupBill(db, merchantId, groupId, entries, { dryRun = false, fromFile = false } = {}) {
  const loaded = loadGroup(db, { id: groupId, merchantId });
  const orders = loaded.rows.map(r => r.order);
  if (orders.some(o => o.status === ORDER_STATUS.CANCELLED)) {
    throw new ConflictError('This group bill was cancelled', 'ORDER_CANCELLED');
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

  const oldStatus = new Map(orders.map(o => [o.id, o.status]));
  const oldGroupStatus = deriveGroupStatus(orders);
  const parts = db.prepare(`
    SELECT p.*, gp.position, gp.name AS participant_name
    FROM parts p
    JOIN group_participants gp ON gp.order_id = p.order_id
    WHERE gp.group_id = ?
    ORDER BY gp.position ASC, p.part_no ASC
  `).all(groupId).map(p => ({ ...p }));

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
        const candidates = open.map(p => ({
          orderId: p.order_id,
          partNo: p.part_no,
          participantName: p.participant_name,
        }));
        (open.length ? ambiguous : unmatched).push({ amountPaise, utr, candidates });
        continue;
      }

      if (utr) {
        const clash = parts.find(p =>
          (p.order_id !== match.order_id || p.part_no !== match.part_no) && p.utr === utr);
        if (clash) throw new ConflictError('That UTR is already recorded on another part', 'REFERENCE_ALREADY_USED');
      }

      if (usedElsewhere(match.order_id, utr || match.utr)) {
        unmatched.push({ amountPaise, utr, candidates: [], reason: 'REFERENCE_ALREADY_USED' });
        continue;
      }

      if (!dryRun) {
        db.prepare(`
          UPDATE parts
          SET status = 'RECONCILED', utr = COALESCE(?, utr), source = COALESCE(source, 'statement'),
              evidence_level = 3, claimed_at = COALESCE(claimed_at, ?), reconciled_at = ?
          WHERE order_id = ? AND part_no = ?
        `).run(utr, nowIso(), nowIso(), match.order_id, match.part_no);
      }

      match.status = PART_STATUS.RECONCILED;
      if (utr) match.utr = utr;
      matched.push({
        orderId: match.order_id,
        partNo: match.part_no,
        participantName: match.participant_name,
        amountPaise: match.amount_paise,
        utr,
      });
    }
  };

  if (dryRun) applyEntries();
  else transaction(db, applyEntries);

  const reconciled = matched.map(m => ({ orderId: m.orderId, partNo: m.partNo }));

  if (dryRun) {
    return {
      group: serializeGroup(db, loaded),
      dryRun: true,
      matched,
      reconciled,
      unmatched,
      ambiguous,
    };
  }

  const touchedOrders = [...new Set(matched.map(m => m.orderId))];
  for (const orderId of touchedOrders) recomputeOrderStatus(db, orderId);

  const fresh = loadGroup(db, { id: groupId, merchantId });
  const freshOrders = new Map(fresh.rows.map(r => [r.order.id, r.order]));

  for (const orderId of touchedOrders) {
    emitOrderEvent(db, orderId, 'order.part_reconciled');
    const updated = freshOrders.get(orderId);
    if (updated && updated.status === ORDER_STATUS.RECONCILED && oldStatus.get(orderId) !== ORDER_STATUS.RECONCILED) {
      emitOrderEvent(db, orderId, 'order.reconciled');
    }
  }

  const freshView = serializeGroup(db, fresh);
  if (freshView.status === ORDER_STATUS.RECONCILED && oldGroupStatus !== ORDER_STATUS.RECONCILED) {
    emitGroupWebhook(db, fresh, 'group.reconciled');
  }

  return {
    group: freshView,
    dryRun: false,
    matched,
    reconciled,
    unmatched,
    ambiguous,
  };
}
