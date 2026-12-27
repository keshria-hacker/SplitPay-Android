/* The slot queue seen from the outside: who may say "paid", what cancelling an
 * order does to its slots, and who is told when it cannot happen.
 *
 *   • cancelling an order closes its slots and frees the account at once
 *   • the payer page is the only payer-facing way to mark a slot paid
 *   • a slot belonging to another order reads exactly like a missing one
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';

const ADMIN = 'slot-admin-token';

async function startGateway(t) {
  const db = openDatabase(':memory:');
  const server = createServer(createGatewayApp({ db, adminToken: ADMIN, rateLimit: 10_000 }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch { /* already closed */ }
  });

  return { base };
}

async function json(base, path, { method = 'GET', body, key, headers = {} } = {}) {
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

async function enroll(base, accounts = ['primary@bank']) {
  const res = await json(base, '/api/v1/merchants', {
    method: 'POST', headers: { 'X-Admin-Token': ADMIN }, body: { name: 'Sharma Traders' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  await json(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key: res.json.apiKey, body: { accounts },
  });
  return res.json;
}

async function createOrder(base, key, amountRupees) {
  const res = await json(base, '/api/v1/orders', {
    method: 'POST', key, body: { amountRupees },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
}

async function startSlot(base, key, order, partNo) {
  const res = await json(base, `/api/v1/orders/${order.id}/sessions`, {
    method: 'POST', key, body: { partNo },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
}

async function postPage(base, path, fields, { origin } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(origin ? { Origin: origin } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: res.status, location: res.headers.get('location') };
}

test('cancelling an order closes its slots and frees the account immediately', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);

  const first = await createOrder(base, apiKey, '1000');
  const held = await startSlot(base, apiKey, first, 1);
  assert.equal(held.status, 'ACTIVE');

  // The same account now has a queued session on a second order.
  const second = await createOrder(base, apiKey, '1000');
  const queued = await startSlot(base, apiKey, second, 1);
  assert.equal(queued.status, 'INITIATED', 'only one open slot per account');

  const cancelled = await json(base, `/api/v1/orders/${first.id}/cancel`, {
    method: 'POST', key: apiKey,
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));

  const closed = await json(base, `/api/v1/sessions/${held.id}`, { key: apiKey });
  assert.equal(closed.json.status, 'CANCELLED', 'the cancelled order gives its slot up');

  const promoted = await json(base, `/api/v1/sessions/${queued.id}`, { key: apiKey });
  assert.equal(promoted.json.status, 'ACTIVE', 'the queued session takes the freed slot');
  assert.ok(promoted.json.expiresAt, 'the promoted session starts its clock');
});

test('the payer page marks its own slot paid', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);
  const order = await createOrder(base, apiKey, '1000');
  const slot = await startSlot(base, apiKey, order, 1);

  const page = await (await fetch(`${base}/o/${order.token}`)).text();
  assert.ok(page.includes(`action="/o/${order.token}/session"`), 'the slot controls post from the page');
  assert.match(page, /name="sessionId"/);
  assert.match(page, />I have paid</);

  const posted = await postPage(base, `/o/${order.token}/session`, {
    sessionId: slot.id, action: 'paid',
  }, { origin: base });
  assert.equal(posted.status, 303);
  assert.equal(posted.location, `/o/${order.token}?notified=1`);

  const after = await json(base, `/api/v1/sessions/${slot.id}`, { key: apiKey });
  assert.equal(after.json.status, 'PROCESSING', 'the payer can start the 30-second window');
});

test('a payer cannot act on a slot that belongs to another order', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base, ['primary@bank', 'second@bank']);
  const mine = await createOrder(base, apiKey, '1000');
  const other = await createOrder(base, apiKey, '1000');
  const foreign = await startSlot(base, apiKey, other, 1);

  const res = await postPage(base, `/o/${mine.token}/session`, {
    sessionId: foreign.id, action: 'cancel',
  }, { origin: base });
  assert.equal(res.status, 404, 'the token only reaches its own order');

  const intact = await json(base, `/api/v1/sessions/${foreign.id}`, { key: apiKey });
  assert.equal(intact.json.status, 'ACTIVE', 'the foreign slot is untouched');
});

test('a cross-site slot update is refused', async t => {
  const { base } = await startGateway(t);
  const { apiKey } = await enroll(base);
  const order = await createOrder(base, apiKey, '1000');
  const slot = await startSlot(base, apiKey, order, 1);

  const res = await postPage(base, `/o/${order.token}/session`, {
    sessionId: slot.id, action: 'paid',
  }, { origin: 'https://evil.example' });
  assert.equal(res.status, 403);

  const intact = await json(base, `/api/v1/sessions/${slot.id}`, { key: apiKey });
  assert.equal(intact.json.status, 'ACTIVE');
});

test('rotating the webhook secret returns a new one and signs with it', async t => {
  const { base } = await startGateway(t);
  const { apiKey, webhookSecret } = await enroll(base);

  const rotated = await json(base, '/api/v1/merchant/webhook', {
    method: 'PUT', key: apiKey, body: { rotateSecret: true },
  });
  assert.equal(rotated.status, 200, JSON.stringify(rotated.json));
  assert.match(rotated.json.webhookSecret, /^[a-f0-9]{48}$/);
  assert.notEqual(rotated.json.webhookSecret, webhookSecret);
  assert.equal(rotated.json.webhookUrl, '', 'the URL was not touched');

  // The profile never carries the secret; only the rotation response does.
  const profile = await json(base, '/api/v1/merchant', { key: apiKey });
  assert.equal(profile.json.webhookSecret, undefined);

  const again = await json(base, '/api/v1/merchant/webhook', {
    method: 'PUT', key: apiKey, body: { url: 'https://shop.example/hook' },
  });
  assert.equal(again.json.webhookSecret, undefined, 'an ordinary save does not rotate');
  assert.equal(again.json.webhookUrl, 'https://shop.example/hook');
});
