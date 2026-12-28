/* Contract test for the app's on-device order host (js/local.js).
 *
 * The point of local hosting is that nothing is fetched: the QR carries
 * the merchant's plan, the order book is localStorage, and the slots are
 * timed by the app. This test loads the real bundled modules in a VM and
 * checks exactly that, including the failure modes:
 *   • a tampered plan is rejected, not half-applied
 *   • one open slot per account, queued part promoted on close
 *   • an alert marks a part REPORTED, never RECONCILED
 *   • equal amounts stay ambiguous unless a UTR resolves them
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, '..', '..', 'app', 'src', 'main', 'assets', 'js');

function makeStore() {
  const data = new Map();
  return {
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: k => { data.delete(k); },
    clear: () => data.clear(),
  };
}

function loadHost(store = makeStore()) {
  const context = vm.createContext({
    console,
    localStorage: store,
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    TextEncoder,
    TextDecoder,
    Uint8Array,
    encodeURIComponent,
    decodeURIComponent,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    Object,
    Array,
    String,
    Set,
    Map,
    Promise,
  });
  for (const file of ['validator.js', 'state.js', 'upiqr.js', 'split.js', 'local.js']) {
    vm.runInContext(readFileSync(join(jsDir, file), 'utf8'), context, { filename: file });
  }
  return vm.runInContext('({ LocalHost, UpiQr })', context);
}

const MERCHANT = { name: 'Sharma Traders', accounts: ['primary@bank', 'second@bank'] };

function newOrder(api, amountRupees = 4500) {
  return api.LocalHost.create({ amountRupees, note: 'Cement bags', merchant: MERCHANT });
}

test('a phone-hosted order QR is a normal UPI link with its plan inside', () => {
  const api = loadHost();
  const order = newOrder(api);

  assert.equal(order.parts.length, 3);
  assert.deepEqual(order.parts.map(p => p.amountPaise), [150000, 150000, 150000]);

  const parsed = api.UpiQr.parse(order.orderUri);
  assert.ok(parsed, 'the app parser rejected its own hosted-order QR');
  assert.equal(parsed.pa, 'primary@bank');
  assert.equal(parsed.multi, true);
  assert.equal(parsed.orderToken, '', 'a hosted order is not a gateway token');
  assert.ok(parsed.localOrder, 'the plan did not survive the QR');
  assert.equal(parsed.localOrder.id, order.id);
  assert.equal(parsed.localOrder.amountPaise, 450000);
  assert.equal(parsed.localOrder.note, 'Cement bags');
  // The VM gives arrays another realm's prototype; compare the values.
  assert.equal(
    JSON.stringify(parsed.localOrder.parts.map(p => [p.amountPaise, p.accountVpa])),
    JSON.stringify(order.parts.map(p => [p.amountPaise, p.accountVpa])),
  );
});

test('a plan whose total no longer matches its parts is rejected whole', () => {
  const api = loadHost();
  const order = newOrder(api);

  const uri = order.orderUri;
  const raw = uri.split('spq=')[1];
  const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
  const plan = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  plan.a += 100;                                 // ₹1 invented by an attacker
  const tampered = Buffer.from(JSON.stringify(plan), 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const parsed = api.UpiQr.parse(uri.replace(raw, tampered));
  assert.ok(parsed, 'the link itself must still be usable');
  assert.equal(parsed.localOrder, null);
  assert.equal(parsed.orderToken, '');
});

test('one open slot per account, and the queued part starts when it closes', () => {
  const api = loadHost();
  const order = newOrder(api);

  const primary = order.parts.filter(p => p.accountVpa === 'primary@bank').map(p => p.partNo);
  assert.deepEqual(primary, [1, 3]);

  const first = api.LocalHost.startSession(order.id, 1).session;
  const queued = api.LocalHost.startSession(order.id, 3).session;
  assert.equal(first.status, 'ACTIVE');
  assert.equal(queued.status, 'INITIATED');

  api.LocalHost.observe(order.id, 1, '412345678901');
  const after = api.LocalHost.sessions(order.id).sessions;
  assert.equal(after.find(s => s.partNo === 1).status, 'OBSERVED_SUCCESS');
  assert.equal(after.find(s => s.partNo === 3).status, 'ACTIVE');
});

test('a bank alert marks a part reported, never reconciled', () => {
  const api = loadHost();
  const order = newOrder(api);

  api.LocalHost.observe(order.id, 1, '412345678901');
  const view = api.LocalHost.get(order.id);
  assert.equal(view.parts[0].status, 'OBSERVED');
  assert.equal(view.parts[0].utr, '412345678901');
  assert.equal(view.status, 'PARTIALLY_OBSERVED');
  assert.equal(view.reconciledPaise, 0);
});

test('equal amounts are ambiguous without a UTR, and matched with one', () => {
  const api = loadHost();
  const order = newOrder(api);
  api.LocalHost.observe(order.id, 1, '412345678901');

  const dry = api.LocalHost.reconcile(order.id, [{ amountRupees: '1500' }], true);
  assert.equal(dry.matched.length, 0);
  assert.equal(dry.ambiguous.length, 1);
  assert.deepEqual(dry.ambiguous[0].candidates, [1, 2, 3]);
  assert.equal(api.LocalHost.get(order.id).parts[0].status, 'OBSERVED', 'a dry run must not write');

  const commit = api.LocalHost.reconcile(
    order.id, [{ amountRupees: '1500', utr: '412345678901' }], false);
  assert.equal(commit.reconciled.length, 1);
  assert.equal(commit.order.parts[0].status, 'RECONCILED');
  assert.equal(commit.order.reconciledPaise, 150000);
});

test('an order with no receiving account is refused before a QR exists', () => {
  const api = loadHost();
  assert.throws(
    () => api.LocalHost.create({ amountRupees: 500, merchant: { name: 'X', accounts: [] } }),
    /Add at least one UPI account/,
  );
});

test('order 101 preserves an earlier private link and its report across a restart', () => {
  const store = makeStore();
  const api = loadHost(store);
  const bill = newOrder(api);
  api.LocalHost.setInternet(bill.id, { token: 'a'.repeat(48) });
  api.LocalHost.observe(bill.id, 2, '');
  for (let i = 0; i < 100; i++) newOrder(api, i+1);
  const { LocalHost } = loadHost(store);
  assert.equal(LocalHost.list().orders.length, 101);
  assert.equal(LocalHost.get(bill.id).internet.token, 'a'.repeat(48));
  assert.equal(LocalHost.get(bill.id).parts[1].status, 'OBSERVED');
  LocalHost.cancel(bill.id);
  assert.throws(() => LocalHost.observe(bill.id, 1, ''), /cancelled/);
});

test('a full or damaged store cannot silently discard orders', () => {
  const store = makeStore();
  const api = loadHost(store);
  const first = newOrder(api);
  store.setItem = () => { throw new Error('quota'); };
  assert.throws(() => newOrder(api), /not saved/);
  assert.equal(api.LocalHost.get(first.id).partsObserved, 0);
  store.getItem = () => 'broken';
  assert.throws(() => newOrder(api), /Could not read orders/);
});

test('a statement credit cannot settle two bills or overwrite an existing reference', () => {
  const api = loadHost();
  const first = newOrder(api, 500);
  const second = newOrder(api, 500);
  const entry = { amountPaise: 50000, utr: '123456789012' };
  const host = api.LocalHost;
  host.observe(first.id, 1, entry.utr);
  assert.equal(host.reconcile(first.id, [{ ...entry, utr: '654321098765' }], true).matched.length, 0);
  assert.equal(host.reconcile(first.id, [{ ...entry, accountVpa: 'wrong@bank' }], true).matched.length, 0);
  assert.equal(host.reconcile(first.id, [entry], true).matched.length, 1);
  assert.equal(host.get(first.id).reconciledPaise, 0);
  assert.equal(host.reconcile(first.id, [entry], false).order.reconciledPaise, 50000);
  assert.throws(() => host.cancel(first.id), /bank matches/);
  assert.equal(host.reconcile(second.id, [entry], false).unmatched[0].reason, 'REFERENCE_ALREADY_USED');
  assert.equal(host.get(second.id).reconciledPaise, 0);
  assert.throws(() => host.reconcile(second.id, [{ ...entry, utr: '123' }], false), /12 digits/);
});

test('two credits with the same amount require an exact reported UTR', () => {
  const api = loadHost();
  const { id } = newOrder(api, 700);
  const credits = ['123456789012','123456789013'].map(utr => ({ amountPaise:70000, utr, repeatedAmount:true }));
  assert.equal(api.LocalHost.reconcile(id, credits, false).ambiguous.length, 2);
  api.LocalHost.observe(id, 1, credits[1].utr);
  const match = api.LocalHost.reconcile(id, credits, false);
  assert.equal(match.matched.length, 1);
  assert.equal(match.matched[0].utr, credits[1].utr);
});
