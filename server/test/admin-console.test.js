/* WS-2a — server-rendered admin console.
 *
 * Pins the security surface (token login, session cookie flags, CSRF refusal,
 * disabling without a token, escaping) and the workflow the plan promises:
 * enroll a merchant, add accounts, create an order, import a statement,
 * export a CSV — all without a terminal.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';

const ADMIN = 'test-admin-token';

async function startConsole(t, { adminToken = ADMIN } = {}) {
  const db = openDatabase(':memory:');
  const app = createGatewayApp({ db, adminToken, rateLimit: 10_000 });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch { /* already closed */ }
  });

  return { base };
}

async function get(base, path, cookie = '') {
  const res = await fetch(base + path, {
    redirect: 'manual',
    headers: cookie ? { Cookie: cookie } : {},
  });
  return {
    status: res.status,
    location: res.headers.get('location'),
    type: res.headers.get('content-type') || '',
    text: await res.text(),
  };
}

async function post(base, path, fields, cookie = '') {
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
}

const csrfOf = html => {
  const match = /<input type="hidden" name="csrf" value="([^"]+)">/.exec(html);
  assert.ok(match, 'the page must carry a CSRF field');
  return match[1];
};

async function signIn(base) {
  const res = await post(base, '/admin/login', { token: ADMIN });
  assert.equal(res.status, 303, res.text);
  const cookie = res.setCookie.split(';')[0];
  assert.match(cookie, /^sp_admin=[a-f0-9]{64}$/);

  const home = await get(base, '/admin', cookie);
  return { cookie, csrf: csrfOf(home.text), home };
}

// ─── login & session ──────────────────────────────────────────────

test('the console asks for the token and never renders a page without a session', async t => {
  const { base } = await startConsole(t);

  const login = await get(base, '/admin');
  assert.equal(login.status, 200);
  assert.match(login.text, /name="token"/);
  assert.doesNotMatch(login.text, /<table/, 'no data before sign-in');

  const orders = await get(base, '/admin/orders');
  assert.equal(orders.status, 200);
  assert.match(orders.text, /name="token"/, 'deep links fall back to the login form');

  const wrong = await post(base, '/admin/login', { token: 'not-the-token' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.setCookie, '');
});

test('a correct token mints a strict, HttpOnly session cookie', async t => {
  const { base } = await startConsole(t);
  const res = await post(base, '/admin/login', { token: ADMIN });

  assert.equal(res.status, 303);
  assert.equal(res.location, '/admin');
  assert.match(res.setCookie, /HttpOnly/);
  assert.match(res.setCookie, /SameSite=Strict/);
  assert.match(res.setCookie, /Path=\/admin/);
  assert.match(res.setCookie, /Max-Age=43200/);

  const { home } = await signIn(base);
  assert.match(home.text, /Today/);
});

test('without SPLITPAY_ADMIN_TOKEN the console refuses to load at all', async t => {
  const { base } = await startConsole(t, { adminToken: '' });

  const page = await get(base, '/admin');
  assert.equal(page.status, 503);
  assert.match(page.text, /Console disabled/);

  const attempt = await post(base, '/admin/login', { token: '' });
  assert.equal(attempt.status, 503);
});

test('signing out drops the session', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);

  const out = await post(base, '/admin/logout', { csrf }, cookie);
  assert.equal(out.status, 303);
  assert.match(out.setCookie, /Max-Age=0/);

  const after = await get(base, '/admin', cookie);
  assert.match(after.text, /name="token"/, 'the old cookie no longer opens the console');
});

// ─── CSRF ─────────────────────────────────────────────────────────

test('a mutating form without the session CSRF token is refused', async t => {
  const { base } = await startConsole(t);
  const { cookie } = await signIn(base);

  const res = await post(base, '/admin/accounts', {
    merchantId: 'abcdef123456',
    accounts: 'shop@bank',
  }, cookie);

  assert.equal(res.status, 403);
  assert.match(res.text, /expired/);
});

// ─── workflow ─────────────────────────────────────────────────────

test('merchant, accounts and order can be set up from the console', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);

  const enrolled = await post(base, '/admin/merchants', {
    csrf,
    name: 'Sharma <Traders>',
    webhookUrl: '',
  }, cookie);

  assert.equal(enrolled.status, 201);
  assert.match(enrolled.text, /spk_[a-f0-9]{12}_[a-f0-9]{32}/, 'the key is shown once');
  assert.match(enrolled.text, /Sharma &lt;Traders&gt;/, 'merchant names are escaped');
  assert.doesNotMatch(enrolled.text, /<Traders>/, 'never as markup');

  const merchantId = /<dt>Merchant ID<\/dt><dd class="mono">([a-f0-9]{12})<\/dd>/.exec(enrolled.text);
  assert.ok(merchantId, 'the page shows the merchant id');
  const id = merchantId[1];

  const accounts = await post(base, '/admin/accounts', {
    csrf, merchantId: id, accounts: 'primary@bank\nsecond@bank\nprimary@bank',
  }, cookie);
  assert.equal(accounts.status, 303, accounts.text);

  const profile = await get(base, `/admin/accounts?merchant=${id}`, cookie);
  assert.match(profile.text, /primary@bank/);
  assert.match(profile.text, /second@bank/);

  const created = await post(base, '/admin/orders', {
    csrf, merchantId: id, amountRupees: '1500', note: 'Invoice 214', partCount: '1',
  }, cookie);

  assert.equal(created.status, 303, created.text);
  const location = created.location;
  assert.match(location, /^\/admin\/orders\/ord_[a-f0-9]{16}$/);

  const detail = await get(base, location, cookie);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /₹1500\.00/);
  assert.match(detail.text, /Invoice 214/);
  assert.match(detail.text, /Timeline/);

  const list = await get(base, '/admin/orders', cookie);
  assert.match(list.text, /Sharma &lt;Traders&gt;/);
  assert.match(list.text, new RegExp(location.slice('/admin/orders/'.length)));
});

test('a statement is previewed, then committed from the console', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);

  const enrolled = await post(base, '/admin/merchants', { csrf, name: 'Sharma Traders' }, cookie);
  const id = /<dt>Merchant ID<\/dt><dd class="mono">([a-f0-9]{12})<\/dd>/.exec(enrolled.text)[1];
  await post(base, '/admin/accounts', { csrf, merchantId: id, accounts: 'primary@bank' }, cookie);

  const created = await post(base, '/admin/orders', {
    csrf, merchantId: id, amountRupees: '1500', partCount: '1',
  }, cookie);
  const orderId = created.location.split('/').pop();

  const preview = await post(base, '/admin/statements', {
    csrf, orderId, action: 'preview',
    statement: 'Date,Narration,Deposit Amt\n01/10/2026,UPI/123456789012/PAYMENT,1500',
  }, cookie);

  assert.equal(preview.status, 200, preview.text);
  assert.match(preview.text, /1 will match/);
  assert.match(preview.text, /Will reconcile part 1/);
  assert.match(preview.text, /name="action" value="commit"/);

  const stillOpen = await get(base, `/admin/orders/${orderId}`, cookie);
  assert.match(stillOpen.text, /Waiting/, 'the preview wrote nothing');

  const commit = await post(base, '/admin/statements', {
    csrf, orderId, action: 'commit',
    statement: 'Date,Narration,Deposit Amt\n01/10/2026,UPI/123456789012/PAYMENT,1500',
  }, cookie);

  assert.equal(commit.status, 303, commit.text);
  assert.equal(commit.location, `/admin/orders/${orderId}?matched=1`);

  const after = await get(base, commit.location, cookie);
  assert.match(after.text, /Reconciled 1 part\(s\)/);
  assert.match(after.text, /123456789012/);
  assert.match(after.text, /reconciled against a statement/);
});

test('the console exports orders as CSV', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);

  const enrolled = await post(base, '/admin/merchants', { csrf, name: 'Sharma Traders' }, cookie);
  const id = /<dt>Merchant ID<\/dt><dd class="mono">([a-f0-9]{12})<\/dd>/.exec(enrolled.text)[1];
  await post(base, '/admin/accounts', { csrf, merchantId: id, accounts: 'primary@bank' }, cookie);
  await post(base, '/admin/orders', {
    csrf, merchantId: id, amountRupees: '1500', note: '=SUM(A1)',
  }, cookie);

  const exportRes = await get(base, '/admin/export.csv', cookie);
  assert.equal(exportRes.status, 200);
  assert.match(exportRes.type, /text\/csv/);
  assert.match(exportRes.text, /"created_at","order_id","merchant"/);
  assert.match(exportRes.text, /"Sharma Traders","1500\.00"/);
  assert.match(exportRes.text, /"'=SUM\(A1\)"/, 'a formula-like note is neutralised');

  const anon = await get(base, '/admin/export.csv');
  assert.match(anon.text, /name="token"/, 'the export needs a session too');
});

test('the stylesheet is served, but only the two known asset paths', async t => {
  const { base } = await startConsole(t);

  const css = await get(base, '/admin/static/admin.css');
  assert.equal(css.status, 200);
  assert.match(css.type, /text\/css/);

  const traversal = await get(base, '/admin/static/../src/admin.js');
  assert.ok(traversal.status === 404 || /name="token"/.test(traversal.text));
});

async function enrollAndOrder(base, cookie, csrf, { name = 'Sharma Traders', webhookUrl = '', amount = '1500' } = {}) {
  const enrolled = await post(base, '/admin/merchants', { csrf, name, webhookUrl }, cookie);
  const id = /<dt>Merchant ID<\/dt><dd class="mono">([a-f0-9]{12})<\/dd>/.exec(enrolled.text)[1];
  await post(base, '/admin/accounts', { csrf, merchantId: id, accounts: 'primary@bank' }, cookie);
  const created = await post(base, '/admin/orders', {
    csrf, merchantId: id, amountRupees: amount, partCount: '1',
  }, cookie);
  assert.equal(created.status, 303, created.text);
  return { merchantId: id, orderId: created.location.split('/').pop() };
}

test('a pasted "amount UTR" line works as well as a CSV', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  const { orderId } = await enrollAndOrder(base, cookie, csrf);

  const preview = await post(base, '/admin/statements', {
    csrf, orderId, action: 'preview', statement: '1500 123456789012',
  }, cookie);

  assert.equal(preview.status, 200, preview.text);
  assert.match(preview.text, /1 will match/);
  assert.match(preview.text, /123456789012/);
});

test('an ambiguous preview names every candidate part', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);

  const enrolled = await post(base, '/admin/merchants', { csrf, name: 'Sharma Traders' }, cookie);
  const id = /<dt>Merchant ID<\/dt><dd class="mono">([a-f0-9]{12})<\/dd>/.exec(enrolled.text)[1];
  await post(base, '/admin/accounts', { csrf, merchantId: id, accounts: 'primary@bank' }, cookie);
  const order = await post(base, '/admin/orders', {
    csrf, merchantId: id, amountRupees: '4998', partCount: '3',
  }, cookie);
  const orderId = order.location.split('/').pop();

  const preview = await post(base, '/admin/statements', {
    csrf, orderId, action: 'preview', statement: 'Amount\n1666',
  }, cookie);

  assert.equal(preview.status, 200, preview.text.slice(0, 200));
  assert.match(preview.text, /Ambiguous — parts 1, 2, 3 all match/);
  assert.match(preview.text, /Commit 0 matches/);
});

test('an unreadable statement is refused with a useful message', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  const { orderId } = await enrollAndOrder(base, cookie, csrf);

  const res = await post(base, '/admin/statements', {
    csrf, orderId, action: 'preview', statement: 'Date,Description\n01/10/2026,hello',
  }, cookie);

  assert.equal(res.status, 400);
  assert.match(res.text, /No amount column found/);
});

test('a delivery URL can be set after enrollment, then deliveries can be replayed', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  // Enrolled without a webhook URL: the console must be able to add one later.
  const { merchantId } = await enrollAndOrder(base, cookie, csrf);

  const badUrl = await post(base, '/admin/webhooks', {
    csrf, merchantId, url: 'not-a-url',
  }, cookie);
  assert.equal(badUrl.status, 400);
  assert.match(badUrl.text, /http\(s\) URL/);

  const saved = await post(base, '/admin/webhooks', {
    csrf, merchantId, url: 'https://shop.example.com/hook',
  }, cookie);
  assert.equal(saved.status, 303);

  // The first order predates the URL; the next state change queues a delivery.
  const created = await post(base, '/admin/orders', {
    csrf, merchantId, amountRupees: '700',
  }, cookie);
  assert.equal(created.status, 303, created.text);

  const page = await get(base, '/admin/webhooks', cookie);
  assert.match(page.text, /https:\/\/shop\.example\.com\/hook/);
  assert.equal(page.status, 200);
  assert.match(page.text, /order\.created/);
  assert.match(page.text, /Queued/);
  assert.doesNotMatch(page.text, /Not reported/, 'parts vocabulary must not leak into the outbox');

  const deliveryId = /\/admin\/webhooks\/([a-f0-9-]{36})\/replay/.exec(page.text);
  assert.ok(deliveryId, 'each row offers a replay');

  const replay = await post(base, `/admin/webhooks/${deliveryId[1]}/replay`, { csrf }, cookie);
  assert.equal(replay.status, 303);
});

test('unknown ids are a 404, never a 500', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);

  const order = await get(base, '/admin/orders/ord_0000000000000000', cookie);
  assert.equal(order.status, 404);

  const create = await post(base, '/admin/orders', {
    csrf, merchantId: '000000000000', amountRupees: '500',
  }, cookie);
  assert.equal(create.status, 404);
  assert.doesNotMatch(create.text, /Something went wrong on the server/);
});

test('the root URL points at the console', async t => {
  const { base } = await startConsole(t);
  const res = await get(base, '/');
  assert.equal(res.status, 303);
  assert.equal(res.location, '/admin');
});
