/* SplitPay Gateway — signed webhook outbox.
 *
 * Deliveries are persisted first and sent from an outbox, so a process
 * restart cannot silently lose a merchant notification. Each attempt
 * re-sends the ORIGINAL body byte-for-byte; `X-SplitPay-Delivery-Id`
 * and `X-SplitPay-Timestamp` therefore keep describing the first
 * signing, which is what merchants should deduplicate on.
 */

import { randomUUID } from 'node:crypto';
import { nowIso } from './db.js';
import { signWebhook } from './auth.js';

const BACKOFF_SCHEDULE_MS = [0, 2_000, 10_000, 60_000, 5 * 60_000, 30 * 60_000, 60 * 60_000];

/** Persist a delivery row for `order` + `event`. No-op when no URL is set. */
export function enqueueWebhook(db, { merchant, order, event, payload }) {
  if (!merchant || !merchant.webhook_url) return null;
  const deliveryId = randomUUID();
  const body = JSON.stringify({
    event,
    settlementState: event === 'order.reconciled' || event === 'group.reconciled' ? 'RECONCILED' : 'NOT_RECONCILED',
    ...payload,
    deliveryId,
    timestamp: Date.now(),
  });
  db.prepare(`
    INSERT INTO webhook_deliveries
      (id, order_id, event, payload, status, attempts, next_attempt_at, created_at)
    VALUES (?, ?, ?, ?, 'PENDING', 0, ?, ?)
  `).run(deliveryId, order.id, event, body, nowIso(), nowIso());
  return deliveryId;
}

function nextAttemptAt(attempts) {
  const delay = BACKOFF_SCHEDULE_MS[Math.min(attempts, BACKOFF_SCHEDULE_MS.length - 1)];
  return new Date(Date.now() + delay).toISOString();
}

/**
 * Attempt every due delivery once.
 * @returns {Promise<{attempted:number, delivered:number, failed:number}>}
 */
export async function dispatchDueWebhooks(db, { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  const due = db.prepare(`
    SELECT d.id, d.payload, d.attempts, m.webhook_url, m.webhook_secret
    FROM webhook_deliveries d
    JOIN orders o ON o.id = d.order_id
    JOIN merchants m ON m.id = o.merchant_id
    WHERE d.status = 'PENDING' AND d.next_attempt_at <= ?
    ORDER BY d.next_attempt_at ASC
    LIMIT 20
  `).all(nowIso());

  let delivered = 0;
  let failed = 0;

  for (const row of due) {
    const body = row.payload;
    const parsed = JSON.parse(body);
    const headers = {
      'Content-Type': 'application/json',
      'X-SplitPay-Event': parsed.event,
      'X-SplitPay-Delivery-Id': parsed.deliveryId,
      'X-SplitPay-Timestamp': String(parsed.timestamp),
      'X-SplitPay-Signature': signWebhook(row.webhook_secret, body, null),
      'X-SplitPay-Signature-V2': signWebhook(row.webhook_secret, body, parsed.timestamp),
    };

    let error = '';
    let ok = false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(row.webhook_url, {
          method: 'POST', headers, body, signal: controller.signal,
        });
        ok = res.ok;
        if (!ok) error = `HTTP ${res.status}`;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      error = err && err.message ? err.message : 'request failed';
    }

    const attempts = row.attempts + 1;
    if (ok) {
      delivered++;
      db.prepare(`
        UPDATE webhook_deliveries
        SET status='DELIVERED', attempts=?, delivered_at=?, last_error=NULL
        WHERE id=?
      `).run(attempts, nowIso(), row.id);
    } else {
      failed++;
      // Give up after the backoff schedule is exhausted (~2 hours).
      const giveUp = attempts >= BACKOFF_SCHEDULE_MS.length + 6;
      db.prepare(`
        UPDATE webhook_deliveries
        SET status=?, attempts=?, next_attempt_at=?, last_error=?
        WHERE id=?
      `).run(giveUp ? 'FAILED' : 'PENDING', attempts, nextAttemptAt(attempts), String(error).slice(0, 500), row.id);
    }
  }

  return { attempted: due.length, delivered, failed };
}

/** Background dispatcher. Returns a stop() function. */
export function startWebhookDispatcher(db, { intervalMs = 5_000, fetchImpl } = {}) {
  let stopped = false;
  let timer = null;

  const tick = async () => {
    if (stopped) return;
    try {
      await dispatchDueWebhooks(db, { fetchImpl });
    } catch (err) {
      console.error('[webhooks] dispatch error:', err.message);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
    if (timer.unref) timer.unref();
  };

  timer = setTimeout(tick, 0);
  if (timer.unref) timer.unref();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
