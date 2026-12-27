/* Console flows for group bills and the daily-close report. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';
import { istDay } from '../src/reports.js';

const ADMIN = 'test-admin-token';

async function startConsole(t) {
  const db = openDatabase(':memory:');
  const app = createGatewayApp({ db, adminToken: ADMIN, rateLimit: 10_000 });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch { /* already closed */ }
  });
  return { base, db };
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
    disposition: res.headers.get('content-disposition') || '',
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
    location: res.headers.get('location') || '',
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
  const home = await get(base, '/admin', cookie);
  return { cookie, csrf: csrfOf(home.text) };
}

async function merchantWithAccounts(base, cookie, csrf, name = 'Sharma Traders') {
  const enrolled = await post(base, '/admin/merchants', { csrf, name }, cookie);
  assert.equal(enrolled.status, 201, enrolled.text);
  const merchantId = /<dt>Merchant ID<\/dt><dd class="mono">([a-f0-9]{12})<\/dd>/.exec(enrolled.text)[1];
  const accounts = await post(base, '/admin/accounts', {
    csrf, merchantId, accounts: 'primary@bank\nsecond@bank',
  }, cookie);
  assert.equal(accounts.status, 303, accounts.text);
  return merchantId;
}

// ─── group bills in the console ────────────────────────────────────

test('a group bill is created, listed, opened and linked from each share', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  const merchantId = await merchantWithAccounts(base, cookie, csrf);

  const empty = await get(base, '/admin/groups', cookie);
  assert.equal(empty.status, 200);
  assert.match(empty.text, /New group bill/);
  assert.match(empty.text, /No group bills yet/);

  const created = await post(base, '/admin/groups', {
    csrf,
    merchantId,
    amountRupees: '1200',
    note: 'Dinner <b>today</b>',
    participants: 'Asha, 700\nRavi, 500',
  }, cookie);
  assert.equal(created.status, 303, created.text);
  assert.match(created.location, /^\/admin\/groups\/grp_[a-f0-9]{16}\?created=1$/);
  const groupId = created.location.split('/').pop().split('?')[0];

  const detail = await get(base, created.location, cookie);
  assert.equal(detail.status, 200, detail.text.slice(0, 300));
  assert.match(detail.text, /Group bill created/);
  assert.match(detail.text, /₹700\.00/);
  assert.match(detail.text, /₹500\.00/);
  assert.match(detail.text, /Dinner &lt;b&gt;today&lt;\/b&gt;/, 'note markup is escaped');
  assert.doesNotMatch(detail.text, /Dinner <b>today<\/b>/);
  assert.match(detail.text, /Asha/);
  assert.match(detail.text, /Ravi/);
  assert.match(detail.text, /Payer page/);
  assert.match(detail.text, /\/o\/[a-f0-9]{32}/);
  assert.match(detail.text, new RegExp(`/admin/statements\\?group=${groupId}`));
  assert.match(detail.text, /Cancel group bill/);

  const list = await get(base, '/admin/groups', cookie);
  assert.equal(list.status, 200);
  assert.match(list.text, new RegExp(groupId.slice(4).toUpperCase()));
  assert.match(list.text, /Sharma Traders/);
  assert.match(list.text, /₹1200\.00/);

  const orderId = /\/admin\/orders\/(ord_[a-f0-9]{16})/.exec(detail.text)[1];
  const share = await get(base, `/admin/orders/${orderId}`, cookie);
  assert.equal(share.status, 200);
  assert.match(share.text, /Share for <strong>(Asha|Ravi)<\/strong>/);
  assert.match(share.text, /Open group bill/);
  assert.match(share.text, new RegExp(`/admin/groups/${groupId}`));
  assert.doesNotMatch(share.text, /Cancel order/, 'a single share cannot be cancelled alone');
});

test('the console previews and commits one statement for a whole group bill', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  const merchantId = await merchantWithAccounts(base, cookie, csrf);

  const created = await post(base, '/admin/groups', {
    csrf, merchantId, amountRupees: '1200', note: 'Dinner',
    participants: 'Asha, 700\nRavi, 500',
  }, cookie);
  const groupId = created.location.split('/').pop().split('?')[0];

  const form = await get(base, `/admin/statements?group=${groupId}`, cookie);
  assert.equal(form.status, 200);
  assert.match(form.text, /group bill/);
  assert.match(form.text, /name="groupId"/);
  assert.match(form.text, /₹1200\.00/);
  assert.match(form.text, /2 people/);

  const statement = '700 111122223333\n500 444455556666';
  const preview = await post(base, '/admin/statements', {
    csrf, groupId, action: 'preview', statement,
  }, cookie);
  assert.equal(preview.status, 200, preview.text.slice(0, 500));
  assert.match(preview.text, /2 will match/);
  assert.match(preview.text, /Will reconcile Asha · part 1/);
  assert.match(preview.text, /Will reconcile Ravi · part 1/);
  assert.match(preview.text, /Commit 2 matches/);
  assert.match(preview.text, /name="groupId"/);
  assert.match(preview.text, /name="action" value="commit"/);

  // Preview wrote nothing.
  const stillOpen = await get(base, `/admin/groups/${groupId}`, cookie);
  assert.match(stillOpen.text, /Waiting/);

  const commit = await post(base, '/admin/statements', {
    csrf, groupId, action: 'commit', statement,
  }, cookie);
  assert.equal(commit.status, 303, commit.text);
  assert.equal(commit.location, `/admin/groups/${groupId}?matched=2`);

  const done = await get(base, commit.location, cookie);
  assert.equal(done.status, 200);
  assert.match(done.text, /Reconciled 2 part\(s\)\./);
  assert.match(done.text, /111122223333/);
  assert.match(done.text, /444455556666/);
  assert.doesNotMatch(done.text, /Cancel group bill/, 'a reconciled group cannot be cancelled');
});

test('an ambiguous group statement names every candidate and commits nothing', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  const merchantId = await merchantWithAccounts(base, cookie, csrf);

  const created = await post(base, '/admin/groups', {
    csrf, merchantId, amountRupees: '1200', note: 'Equal',
    participants: 'Asha\nRavi',
  }, cookie);
  const groupId = created.location.split('/').pop().split('?')[0];

  const preview = await post(base, '/admin/statements', {
    csrf, groupId, action: 'preview', statement: 'Amount\n600',
  }, cookie);
  assert.equal(preview.status, 200, preview.text.slice(0, 300));
  assert.match(preview.text, /1 ambiguous/);
  assert.match(preview.text, /Ambiguous — Asha · part 1 .* Ravi · part 1 .* all match/);
  assert.match(preview.text, /Commit 0 matches/);
});

test('the console cancels a group bill and closes every share', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  const merchantId = await merchantWithAccounts(base, cookie, csrf);

  const created = await post(base, '/admin/groups', {
    csrf, merchantId, amountRupees: '1000', note: 'Cancel me', participants: 'Asha\nRavi',
  }, cookie);
  assert.equal(created.status, 303, created.text);
  const groupId = created.location.split('/').pop().split('?')[0];

  const detail = await get(base, `/admin/groups/${groupId}`, cookie);
  const orderIds = [...detail.text.matchAll(/\/admin\/orders\/(ord_[a-f0-9]{16})/g)].map(m => m[1]);
  assert.equal(new Set(orderIds).size, 2);

  const cancel = await post(base, `/admin/groups/${groupId}/cancel`, { csrf }, cookie);
  assert.equal(cancel.status, 303, cancel.text);
  assert.equal(cancel.location, `/admin/groups/${groupId}`);

  const cancelled = await get(base, `/admin/groups/${groupId}`, cookie);
  assert.match(cancelled.text, /Cancelled/);
  assert.match(cancelled.text, /closed/);
  assert.doesNotMatch(cancelled.text, /Cancel group bill/);

  for (const orderId of new Set(orderIds)) {
    const share = await get(base, `/admin/orders/${orderId}`, cookie);
    assert.match(share.text, /Cancelled/);
  }
});

test('bad group forms come back as clear 400s, never stack traces', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  const merchantId = await merchantWithAccounts(base, cookie, csrf);

  const mismatch = await post(base, '/admin/groups', {
    csrf, merchantId, amountRupees: '1000', participants: 'Asha, 700\nRavi, 200',
  }, cookie);
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.text, /add up to ₹900, not ₹1000/);
  assert.doesNotMatch(mismatch.text, /Something went wrong on the server/);

  const badShare = await post(base, '/admin/groups', {
    csrf, merchantId, amountRupees: '1000', participants: 'Asha, seven\nRavi, 300',
  }, cookie);
  assert.equal(badShare.status, 400);
  assert.match(badShare.text, /whole rupees/);

  const one = await post(base, '/admin/groups', {
    csrf, merchantId, amountRupees: '1000', participants: 'Only Me, 1000',
  }, cookie);
  assert.equal(one.status, 400);
  assert.match(one.text, /at least two participants/);

  const unknown = await get(base, '/admin/groups/grp_0000000000000000', cookie);
  assert.equal(unknown.status, 404);
  assert.match(unknown.text, /Group bill not found/);

  const missingStatementGroup = await post(base, '/admin/statements', {
    csrf, groupId: 'grp_0000000000000000', action: 'preview', statement: '600',
  }, cookie);
  assert.equal(missingStatementGroup.status, 404);
  assert.match(missingStatementGroup.text, /does not exist/);
});

// ─── daily close in the console ────────────────────────────────────

test('the console daily-close page summarises the day and offers a part-level CSV', async t => {
  const { base } = await startConsole(t);
  const { cookie, csrf } = await signIn(base);
  const merchantId = await merchantWithAccounts(base, cookie, csrf);

  const created = await post(base, '/admin/orders', {
    csrf, merchantId, amountRupees: '2500', note: 'Cement', partCount: '2',
  }, cookie);
  assert.equal(created.status, 303, created.text);
  const orderId = created.location.split('/').pop();

  const today = istDay(new Date().toISOString());
  const page = await get(base, `/admin/reports?from=${today}&to=${today}`, cookie);
  assert.equal(page.status, 200, page.text.slice(0, 300));
  assert.match(page.text, /Daily close/);
  assert.match(page.text, /By merchant/);
  assert.match(page.text, /₹2500\.00/);
  assert.match(page.text, /Sharma Traders/);
  assert.match(page.text, /Needs attention/);
  assert.match(page.text, /\$?2 unreconciled parts/);
  assert.match(page.text, /Download part-level CSV/);
  assert.match(page.text, new RegExp(`/admin/reports\\.csv\\?from=${today}&amp;to=${today}|/admin/reports\\.csv\\?from=${today}&to=${today}`));

  const csv = await get(base, `/admin/reports.csv?from=${today}&to=${today}`, cookie);
  assert.equal(csv.status, 200, csv.text.slice(0, 200));
  assert.match(csv.type, /text\/csv/);
  assert.match(csv.disposition, new RegExp(`splitpay-close-${today}-to-${today}\\.csv`));
  const lines = csv.text.trim().split(/\r?\n/);
  assert.match(lines[0], /^"date_ist","order_id"/);
  assert.equal(lines.length, 3, 'two parts for the ₹2,500 order');
  assert.match(csv.text, new RegExp(orderId));
  assert.match(csv.text, /"1250\.00"/);
  assert.match(csv.text, /"PENDING","CREATED","0"/);

  // Bad dates are explained on the page instead of crashing.
  const bad = await get(base, '/admin/reports?from=2026-02-30&to=2026-03-01', cookie);
  assert.equal(bad.status, 200);
  assert.match(bad.text, /calendar dates/);
  const badCsv = await get(base, '/admin/reports.csv?from=2026-02-30', cookie);
  assert.equal(badCsv.status, 400);
  assert.match(badCsv.text, /calendar dates/);

  const anon = await get(base, '/admin/reports');
  assert.match(anon.text, /name="token"/, 'reports need the admin session');
});

test('the dashboard links to group bills and the daily close', async t => {
  const { base } = await startConsole(t);
  const { cookie } = await signIn(base);
  const home = await get(base, '/admin', cookie);
  assert.match(home.text, /href="\/admin\/groups"/);
  assert.match(home.text, /href="\/admin\/reports"/);
  assert.match(home.text, /Daily close/);
});
