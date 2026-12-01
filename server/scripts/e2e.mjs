/* SplitPay Gateway — live end-to-end check.
 *
 * Not a unit test: this spawns the real `src/index.js` with a real SQLite file,
 * a real webhook dispatcher and a real receiver, then walks the whole operator
 * journey — console login, enrollment, accounts, order, payer claims, merchant
 * alerts, SSE, statement preview/commit, signed webhooks and replay, CSV export
 * — followed by the edge cases that are easy to get wrong (cancelled orders,
 * duplicate UTRs, missing accounts).
 *
 *   cd server && npm run e2e
 *
 * Exits non-zero on the first failed expectation.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer as createProbe } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const ADMIN_TOKEN = 'e2e-admin-token-please-rotate';

// ─── little helpers ───────────────────────────────────────────────

const checks = [];

async function step(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: detail || '' });
    console.log(`✔ ${name}${detail ? ' — ' + detail : ''}`);
    return detail;
  } catch (err) {
    checks.push({ name, ok: false, detail: err.message });
    console.log(`✖ ${name} — ${err.message}`);
    throw err;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createProbe();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(url, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${url}`);
}

const form = async (base, path, fields, cookie = '') => {
  const res = await fetch(base + path, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });
  return {
    status: res.status,
    location: res.headers.get('location'),
    setCookie: res.headers.get('set-cookie') || '',
    text: await res.text(),
  };
};

const json = async (base, path, { method = 'GET', key, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'X-Merchant-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, json: data };
};

const csrfOf = html => {
  const m = /<input type="hidden" name="csrf" value="([^"]+)">/.exec(html);
  assert.ok(m, 'page carries a CSRF field');
  return m[1];
};

// ─── webhook receiver ─────────────────────────────────────────────

function startReceiver() {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      seen.push({
        raw,
        body: JSON.parse(raw),
        headers: {
          event: req.headers['x-splitpay-event'],
          deliveryId: req.headers['x-splitpay-delivery-id'],
          timestamp: req.headers['x-splitpay-timestamp'],
          signature: req.headers['x-splitpay-signature'],
          signatureV2: req.headers['x-splitpay-signature-v2'],
        },
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, seen, port: server.address().port });
    });
  });
}

// ─── the run ──────────────────────────────────────────────────────

const workDir = mkdtempSync(join(tmpdir(), 'splitpay-e2e-'));
const dbFile = join(workDir, 'gateway.sqlite');
const receiver = await startReceiver();
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

const gateway = spawn(process.execPath, ['src/index.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    SPLITPAY_ADMIN_TOKEN: ADMIN_TOKEN,
    SPLITPAY_DB_FILE: dbFile,
    SPLITPAY_WEBHOOK_INTERVAL_MS: '300',
    SPLITPAY_RATE_LIMIT: '5000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const logs = [];
gateway.stdout.on('data', d => logs.push(String(d)));
gateway.stderr.on('data', d => logs.push(String(d)));

let exitCode = 0;
try {
  await step('the gateway boots and answers /healthz', async () => {
    await waitFor(base + '/healthz');
    const res = await json(base, '/healthz');
    assert.equal(res.status, 200);
    assert.equal(res.json.service, 'splitpay-gateway');
  });

  await step('the root URL redirects to the console', async () => {
    const res = await fetch(base + '/', { redirect: 'manual' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/admin');
  });

  await step('the console rejects a wrong token and accepts the right one', async () => {
    const bad = await form(base, '/admin/login', { token: 'nope' });
    assert.equal(bad.status, 401);
    assert.equal(bad.setCookie, '');

    const good = await form(base, '/admin/login', { token: ADMIN_TOKEN });
    assert.equal(good.status, 303);
    assert.match(good.setCookie, /HttpOnly/);
    assert.match(good.setCookie, /SameSite=Strict/);
    return 'session cookie set';
  });

  const cookie = (await form(base, '/admin/login', { token: ADMIN_TOKEN })).setCookie.split(';')[0];
  const home = await fetch(base + '/admin', { headers: { Cookie: cookie } });
  const csrf = csrfOf(await home.text());

  let key = '';
  let merchantId = '';

  await step('a merchant is enrolled from the console and receives a key once', async () => {
    const created = await form(base, '/admin/merchants', {
      csrf,
      name: 'E2E Traders',
      webhookUrl: `http://127.0.0.1:${receiver.port}/hook`,
    }, cookie);
    assert.equal(created.status, 201);
    const found = /spk_[a-f0-9]{12}_[a-f0-9]{32}/.exec(created.text);
    assert.ok(found, 'API key shown');
    key = found[0];
    merchantId = /^spk_([a-f0-9]{12})_/.exec(key)[1];
    return 'key captured (redacted)';
  });

  await step('accounts are saved from the console', async () => {
    const res = await form(base, '/admin/accounts', {
      csrf, merchantId, accounts: 'primary@bank\nsecond@bank',
    }, cookie);
    assert.equal(res.status, 303);
    const profile = await json(base, '/api/v1/merchant', { key });
    assert.deepEqual(profile.json.accounts, ['primary@bank', 'second@bank']);
    return profile.json.accounts.join(', ');
  });

  let orderId = '';

  await step('an order is created from the console', async () => {
    const res = await form(base, '/admin/orders', {
      csrf, merchantId, amountRupees: '4998', note: 'E2E invoice', partCount: '3',
    }, cookie);
    assert.equal(res.status, 303, res.text.slice(0, 200));
    orderId = res.location.split('/').pop();
    assert.match(orderId, /^ord_[a-f0-9]{16}$/);

    const listed = await json(base, '/api/v1/orders', { key });
    assert.equal(listed.status, 200);
    assert.ok(listed.json.orders.some(o => o.id === orderId));
    return orderId;
  });

  const order = (await json(base, `/api/v1/orders/${orderId}`, { key })).json;
  const token = order.token;

  await step('the payer claim carries evidence and the merchant sees observed money', async () => {
    const claim = await json(base, `/api/v1/order/${token}/claim`, {
      method: 'POST',
      body: { partNo: 1, utr: '111111111111', txnRef: 'TXN-E2E-0001', via: 'payer_app' },
    });
    assert.equal(claim.status, 200, JSON.stringify(claim.json));
    assert.equal(claim.json.parts[0].evidenceLevel, 1);

    const seen = await json(base, `/api/v1/orders/${orderId}`, { key });
    assert.equal(seen.json.status, 'PARTIALLY_OBSERVED');
    assert.equal(seen.json.observedPaise, 166600);
    return `observed ₹${seen.json.observedAmount}`;
  });

  await step('a re-used UTR is rejected', async () => {
    const dup = await json(base, `/api/v1/order/${token}/claim`, {
      method: 'POST',
      body: { partNo: 2, utr: '111111111111' },
    });
    assert.equal(dup.status, 409, JSON.stringify(dup.json));
    assert.equal(dup.json.code, 'REFERENCE_ALREADY_USED');
  });

  await step('a merchant-device alert adds level-2 evidence', async () => {
    const alert = await json(base, `/api/v1/orders/${orderId}/observe`, {
      method: 'POST', key,
      body: { partNo: 2, utr: '222222222222', txnRef: 'TXN-E2E-0002' },
    });
    assert.equal(alert.status, 200, JSON.stringify(alert.json));
    assert.equal(alert.json.parts[1].evidenceLevel, 2);
  });

  await step('the SSE stream sends the current order state', async () => {
    const controller = new AbortController();
    const res = await fetch(base + `/api/v1/orders/${orderId}/stream`, {
      headers: { 'X-Merchant-Key': key },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const reader = res.body.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    controller.abort();
    assert.match(text, /event: order/);
    assert.match(text, new RegExp(orderId));
    return 'first frame received';
  });

  const statement = [
    'Date,Narration,Deposit Amt,Ref',
    '01/10/2026,"UPI/111111111111/E2E TRADERS, PART 1",1666,111111111111',
    '02/10/2026,UPI/222222222222/E2E TRADERS,1666,222222222222',
    '03/10/2026,UPI/333333333333/E2E TRADERS,1666,333333333333',
  ].join('\n');

  await step('the console previews a statement without writing', async () => {
    const preview = await form(base, '/admin/statements', {
      csrf, orderId, action: 'preview', statement,
    }, cookie);
    assert.equal(preview.status, 200, preview.text.slice(0, 300));
    // Two parts are taken by their UTR, which leaves the third unambiguous by
    // amount — the batch must reason about itself, not line by line.
    assert.match(preview.text, /3 will match/);

    const still = await json(base, `/api/v1/orders/${orderId}`, { key });
    assert.equal(still.json.parts[0].status, 'OBSERVED');
    return 'preview wrote nothing';
  });

  await step('the console commits the previewed statement', async () => {
    const commit = await form(base, '/admin/statements', {
      csrf, orderId, action: 'commit', statement,
    }, cookie);
    assert.equal(commit.status, 303, commit.text.slice(0, 200));
    assert.equal(commit.location, `/admin/orders/${orderId}?matched=3`);

    const done = await json(base, `/api/v1/orders/${orderId}`, { key });
    assert.equal(done.json.status, 'RECONCILED');
    assert.equal(done.json.partsReconciled, 3);
    assert.equal(done.json.reconciledPaise, 499800);
    return 'order RECONCILED';
  });

  await step('re-importing the same statement matches nothing', async () => {
    const preview = await form(base, '/admin/statements', {
      csrf, orderId, action: 'preview', statement,
    }, cookie);
    assert.equal(preview.status, 200);
    assert.match(preview.text, /0 will match/);
    return 'no double reconciliation';
  });

  await step('webhooks arrive signed, once per state change', async () => {
    const deadline = Date.now() + 8000;
    const want = ['order.created', 'order.part_observed', 'order.part_reconciled', 'order.reconciled'];
    while (Date.now() < deadline) {
      const events = new Set(receiver.seen.map(s => s.headers.event));
      if (want.every(e => events.has(e))) break;
      await new Promise(r => setTimeout(r, 100));
    }
    // The signing secret is shown only once, so this run verifies signature
    // shape and the stability of the delivery id rather than the HMAC itself;
    // webhook.test.js covers HMAC verification with a known secret.
    const events = new Set(receiver.seen.map(s => s.headers.event));
    for (const event of ['order.created', 'order.part_observed', 'order.part_reconciled', 'order.reconciled']) {
      assert.ok(events.has(event), `missing ${event} (saw ${[...events].join(', ')})`);
    }
    for (const delivery of receiver.seen) {
      assert.match(delivery.headers.signature, /^sha256=[a-f0-9]{64}$/);
      assert.match(delivery.headers.signatureV2, /^sha256=[a-f0-9]{64}$/);
      assert.notEqual(delivery.headers.signature, delivery.headers.signatureV2);
      assert.equal(delivery.body.deliveryId, delivery.headers.deliveryId);
    }
    return `${receiver.seen.length} deliveries`;
  });

  await step('the console lists deliveries and replays one', async () => {
    const page = await fetch(base + '/admin/webhooks', { headers: { Cookie: cookie } });
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /order\.created/);
    assert.match(html, /Delivered/);

    const id = /\/admin\/webhooks\/([a-f0-9-]{36})\/replay/.exec(html)[1];
    const before = receiver.seen.filter(s => s.headers.deliveryId === id).length;
    const replay = await form(base, `/admin/webhooks/${id}/replay`, { csrf }, cookie);
    assert.equal(replay.status, 303);

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (receiver.seen.filter(s => s.headers.deliveryId === id).length > before) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const after = receiver.seen.filter(s => s.headers.deliveryId === id).length;
    assert.ok(after > before, 'the replay was really delivered again');
    return `${id.slice(0, 8)} delivered ${after}×`;
  });

  await step('orders export as CSV', async () => {
    const res = await fetch(base + '/admin/export.csv', { headers: { Cookie: cookie } });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/csv/);
    assert.match(text, /"order_id","merchant"/);
    assert.match(text, new RegExp(orderId));
    assert.match(text, /"RECONCILED"/);
    return `${text.trim().split('\r\n').length - 1} row(s)`;
  });

  await step('a reconciled order cannot be cancelled', async () => {
    const res = await json(base, `/api/v1/orders/${orderId}/cancel`, { method: 'POST', key });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'ALREADY_RECONCILED');
  });

  let cancelledId = '';
  await step('a second order is created and cancelled', async () => {
    const res = await json(base, '/api/v1/orders', {
      method: 'POST', key,
      body: { amountRupees: '3000', partCount: '2', merchantOrderId: 'E2E-DEAD-1' },
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    cancelledId = res.json.id;

    const cancel = await json(base, `/api/v1/orders/${cancelledId}/cancel`, { method: 'POST', key });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.status, 'CANCELLED');
    return cancelledId;
  });

  await step('a cancelled order does NOT reconcile back to life', async () => {
    const res = await json(base, `/api/v1/orders/${cancelledId}/reconcile`, {
      method: 'POST', key, body: { entries: [{ amountRupees: '1500' }] },
    });
    assert.equal(res.status, 409, `expected 409, got ${res.status}: ${JSON.stringify(res.json)}`);
    const after = await json(base, `/api/v1/orders/${cancelledId}`, { key });
    assert.equal(after.json.status, 'CANCELLED');
    return 'refused';
  });

  await step('a cancelled order does NOT accept new payer claims', async () => {
    const view = await json(base, `/api/v1/order/${(await json(base, `/api/v1/orders/${cancelledId}`, { key })).json.token}`);
    const res = await json(base, `/api/v1/order/${view.json.token}/claim`, {
      method: 'POST', body: { partNo: 1, utr: '999999999999' },
    });
    assert.equal(res.status, 409, `expected 409, got ${res.status}: ${JSON.stringify(res.json)}`);
    return 'refused';
  });

  await step('a merchant with no accounts cannot create an order (console error, not a 500)', async () => {
    const enrolled = await form(base, '/admin/merchants', { csrf, name: 'No Accounts Ltd' }, cookie);
    const id = /<dt>Merchant ID<\/dt><dd class="mono">([a-f0-9]{12})<\/dd>/.exec(enrolled.text)[1];
    const res = await form(base, '/admin/orders', {
      csrf, merchantId: id, amountRupees: '500',
    }, cookie);
    assert.equal(res.status, 400, `expected 400, got ${res.status}`);
    assert.match(res.text, /Add at least one receiving UPI ID/);
    return 'clear message';
  });

  await step('the console refuses an unauthenticated export', async () => {
    const res = await fetch(base + '/admin/export.csv');
    const text = await res.text();
    assert.equal(res.status, 200, 'login page is still a 200');
    assert.match(text, /name="token"/);
    assert.doesNotMatch(text, /order_id/);
  });

  console.log(`\n${checks.filter(c => c.ok).length}/${checks.length} live checks passed.`);
} catch {
  exitCode = 1;
  console.log(`\nStopped after ${checks.filter(c => c.ok).length} passing check(s).`);
  if (logs.length) console.log('\n--- gateway log ---\n' + logs.join('').trim());
} finally {
  gateway.kill();
  receiver.server.close();
  try { rmSync(workDir, { recursive: true, force: true }); } catch { /* windows lock */ }
}

process.exit(exitCode);
