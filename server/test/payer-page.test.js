/* The payer-facing page at /o/:token — the only HTML a payer ever sees.
 *
 * The JSON API at /api/v1/order/:token is covered by gateway.test.js; this
 * file covers the rendered surface that a phone browser actually opens:
 *   • the plan is shown, with a claim form and security headers
 *   • a same-origin report redirects and records evidence (payer_web)
 *   • a cross-site or unknown-link post is refused, never half-applied
 *   • the receipt appears only once every part is reported, and the JSON
 *     mirror (?format=json) agrees with the page
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';

const ADMIN = 'payer-page-admin-token';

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

async function enrolledMerchant(base) {
  const res = await json(base, '/api/v1/merchants', {
    method: 'POST', headers: { 'X-Admin-Token': ADMIN }, body: { name: 'Sharma Traders' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const key = res.json.apiKey;
  await json(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key, body: { accounts: ['primary@bank'] },
  });
  return key;
}

async function createOrder(base, key, amountRupees, partCount) {
  const res = await json(base, '/api/v1/orders', {
    method: 'POST', key, body: { amountRupees, partCount },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
}

/** POST the page's own form, exactly as a browser would. */
async function submitClaim(base, token, fields, { origin } = {}) {
  const body = new URLSearchParams(fields).toString();
  const res = await fetch(`${base}/o/${token}/claim`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(origin ? { Origin: origin } : {}),
    },
    body,
  });
  return { status: res.status, location: res.headers.get('location'), text: await res.text() };
}

test('the payer page renders the plan and a claim form, and refuses to be framed', async t => {
  const { base } = await startGateway(t);
  const key = await enrolledMerchant(base);
  const order = await createOrder(base, key, '3000', 2);

  const res = await fetch(`${base}/o/${order.token}`);
  const html = await res.text();

  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY', 'a payer page must not be framed');
  assert.match(res.headers.get('x-robots-tag') || '', /noindex/);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'/);

  // The server's plan, at the server's amounts.
  assert.match(html, /Part 1/);
  assert.match(html, /Part 2/);
  assert.match(html, /₹1,500\.00/);

  // The claim form posts back to this order, with the three documented fields.
  assert.ok(html.includes(`action="/o/${order.token}/claim"`), 'claim form posts to the order');
  assert.match(html, /name="partNo"/);
  assert.match(html, /name="utr"/);
  assert.match(html, /name="txnRef"/);

  // No receipt yet: nothing has been reported.
  assert.equal(html.includes('id="receipt"'), false, 'a receipt before any report would be a lie');
});

test('a same-origin report redirects back and records payer_web evidence', async t => {
  const { base } = await startGateway(t);
  const key = await enrolledMerchant(base);
  const order = await createOrder(base, key, '1500', 1);

  const posted = await submitClaim(base, order.token, {
    partNo: '1', utr: '123456789012', txnRef: 'TXN123456789012',
  }, { origin: base });

  assert.equal(posted.status, 303);
  assert.equal(posted.location, `/o/${order.token}?claimed=1`);

  const view = await json(base, `/api/v1/order/${order.token}`);
  assert.equal(view.json.parts[0].status, 'OBSERVED');
  assert.equal(view.json.parts[0].utr, '123456789012');
  assert.equal(view.json.parts[0].txnRef, 'TXN123456789012');
  assert.equal(view.json.parts[0].evidenceLevel, 1);

  const merchantView = await json(base, `/api/v1/orders/${order.id}`, { key });
  assert.equal(merchantView.json.parts[0].claimedVia, 'payer_web', 'the page labels its own channel');
});

test('a malformed UTR comes back as an error on the page, not a silent drop', async t => {
  const { base } = await startGateway(t);
  const key = await enrolledMerchant(base);
  const order = await createOrder(base, key, '1500', 1);

  const posted = await submitClaim(base, order.token, { partNo: '1', utr: '123' });
  assert.equal(posted.status, 303);
  assert.equal(posted.location, `/o/${order.token}?err=INVALID_UTR`);

  const view = await json(base, `/api/v1/order/${order.token}`);
  assert.equal(view.json.parts[0].status, 'PENDING', 'a rejected report writes nothing');
});

test('the UTR field carries a real 12-digit pattern, not a double-escaped one', async t => {
  const { base } = await startGateway(t);
  const key = await enrolledMerchant(base);
  const order = await createOrder(base, key, '1500', 1);

  const html = await (await fetch(`${base}/o/${order.token}`)).text();
  const wanted = 'pattern="' + String.fromCharCode(92) + 'd{12}"';
  const doubled = 'pattern="' + String.fromCharCode(92, 92) + 'd{12}"';
  assert.ok(html.includes(wanted), 'the input pattern must be a single-backslash \\d{12}');
  assert.equal(html.includes(doubled), false, 'no double-escaped pattern reaches the browser');
});

test('a cross-site post is refused and changes nothing', async t => {
  const { base } = await startGateway(t);
  const key = await enrolledMerchant(base);
  const order = await createOrder(base, key, '1500', 1);

  const posted = await submitClaim(base, order.token, { partNo: '1' }, {
    origin: 'https://attacker.example',
  });
  assert.equal(posted.status, 403);
  assert.match(posted.text, /Blocked/);

  const view = await json(base, `/api/v1/order/${order.token}`);
  assert.equal(view.json.parts[0].status, 'PENDING');
});

test('an unknown link is a 404 page, never a stack trace', async t => {
  const { base } = await startGateway(t);

  const res = await fetch(`${base}/o/${'0'.repeat(32)}`);
  const html = await res.text();

  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.match(html, /not valid/i);
  assert.equal(html.includes('Error:'), false, 'an internal message must not reach a payer');
});

test('the receipt appears only once every part is reported, and JSON agrees', async t => {
  const { base } = await startGateway(t);
  const key = await enrolledMerchant(base);
  const order = await createOrder(base, key, '3000', 2);

  const before = await json(base, `/o/${order.token}?format=json`);
  assert.equal(before.status, 200);
  assert.equal(before.json.receipt, null, 'no receipt before the plan is fully reported');
  assert.equal(before.json.merchant.id, undefined, 'the payer view hides merchant identity');

  for (const partNo of ['1', '2']) {
    const posted = await submitClaim(base, order.token, { partNo, utr: `12345678901${partNo}` });
    assert.equal(posted.status, 303, JSON.stringify(posted.location));
  }

  const after = await json(base, `/o/${order.token}?format=json`);
  assert.equal(after.json.status, 'OBSERVED');
  assert.equal(after.json.receipt.available, true);
  assert.equal(after.json.receipt.settled, false, 'reported is not settled');
  assert.equal(after.json.receipt.parts.length, 2);
  assert.equal(after.json.receipt.reportedPaise, 300_000);

  const html = await (await fetch(`${base}/o/${order.token}`)).text();
  assert.ok(html.includes('id="receipt"'), 'the page shows the receipt once every part is reported');
  assert.match(html, /Reported by the payer/);
  assert.match(html, /₹3,000\.00/);
});

test('the receipt stylesheet is served with its own content type, and nothing else is', async t => {
  const { base } = await startGateway(t);

  const css = await fetch(`${base}/o/static/receipt.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') || '', /text\/css/);
  assert.ok((await css.text()).length > 0);

  const unknown = await fetch(`${base}/o/static/../src/db.js`);
  assert.equal(unknown.status, 404, 'the static path is a fixed allowlist, not a directory');
});

test('a rate-limited report answers 429 with Retry-After for the hour window', async t => {
  const { base } = await startGateway(t);
  const key = await enrolledMerchant(base);
  const order = await createOrder(base, key, '500', 1);

  let last;
  for (let i = 0; i < 10; i++) {
    last = await submitClaim(base, order.token, { partNo: '1' });
    assert.notEqual(last.status, 429, `claim ${i + 1} should still be allowed`);
  }
  const limited = await fetch(`${base}/o/${order.token}/claim`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ partNo: '1' }).toString(),
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '3600', 'an hourly window says an hour');
  assert.match(await limited.text(), /Too many reports/);
});
