/* Harness test for js/gateway.js — the web half of connected mode.
 *
 * The module normally talks to Kotlin through window.SplitPayGateway.
 * This test supplies a fake bridge plus the handful of globals the
 * module touches, then checks the parts that actually matter:
 *   • a merchant order becomes the payer's exact plan (amounts, accounts)
 *   • a scanned QR that does not match the order is refused
 *   • a part claim is sent once per part, with its UTR
 *   • reporting never happens when disconnected
 * No DOM is involved: the screen helpers are stubs, so a failure here is
 * logic, not layout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, '..', '..', 'app', 'src', 'main', 'assets', 'js');
const TOKEN = 'a'.repeat(32);
const MERCHANT_ID = 'abcdefabcdef';
const API_KEY = `spk_${MERCHANT_ID}_${'b'.repeat(32)}`;

const ORDER = {
  id: 'ord_0123456789abcdef',
  token: TOKEN,
  status: 'CREATED',
  amountPaise: 499800,
  amount: '4998.00',
  note: 'Cement bags',
  merchant: { id: MERCHANT_ID, name: 'Sharma Traders' },
  primaryAccount: 'primary@bank',
  accounts: ['primary@bank', 'second@bank'],
  orderUri: 'upi://pay?pa=primary@bank&pn=Sharma%20Traders&cu=INR&spx=second@bank&spl=' + TOKEN,
  parts: [
    { partNo: 1, amountPaise: 166600, amount: '1666.00', accountVpa: 'primary@bank', status: 'PENDING', utr: null },
    { partNo: 2, amountPaise: 166600, amount: '1666.00', accountVpa: 'second@bank', status: 'PENDING', utr: null },
    { partNo: 3, amountPaise: 166600, amount: '1666.00', accountVpa: 'primary@bank', status: 'PENDING', utr: null },
  ],
  observedPaise: 0,
  reconciledPaise: 0,
  observedAmount: '0.00',
  reconciledAmount: '0.00',
  partsObserved: 0,
  partsReconciled: 0,
  partsCount: 3,
};

const SESSIONS = [
  {
    id: 'ses_11111111-1111-1111-1111-111111111111', orderId: ORDER.id, partNo: 1,
    accountVpa: 'primary@bank', amountPaise: 166600, amount: '1666.00', status: 'ACTIVE',
    expiresAt: new Date(Date.now() + 240000).toISOString(), processingExpiresAt: null,
  },
  {
    id: 'ses_22222222-2222-2222-2222-222222222222', orderId: ORDER.id, partNo: 2,
    accountVpa: 'primary@bank', amountPaise: 166600, amount: '1666.00', status: 'INITIATED',
    expiresAt: null, processingExpiresAt: null,
  },
];

function makeHarness({ connected = true, dom = {} } = {}) {
  const calls = [];
  const toasts = [];
  const values = {};

  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Math,
    JSON,
    Number,
    Object,
    Array,
    String,
    Set,
    Map,
    Date,
    encodeURIComponent,
    decodeURIComponent,
    toast: (m, err) => toasts.push({ m, err: !!err }),
    haptic: () => {},
    $: id => dom[id] || null,
    setValue: (id, v) => { values[id] = v; },
    getValue: id => values[id] || '',
    setText: (id, v) => { if (dom[id]) dom[id].textContent = v; },
    setHtml: (id, v) => { if (dom[id]) dom[id].innerHTML = v; },
    toggleVis: () => {},
    toggleClass: () => {},
    syncChips: () => {},
    renderPreview: () => {},
    // Stubs from merchant.js, which gateway.js only reaches through the UI.
    _mQrMatrix: () => ({ n: 21, dark: () => false }),
    _mPaintQr: () => {},
    _mGo: () => {},
    merchantEdit: () => {},
    makeRef: i => 'LGR' + i,
    toStep2: () => {},
    toStep3: () => {},
    esc: s => String(s),
    appConfirm: async () => true,
    FSM: { state: 'PAYEE', isRunning: false, ST: { PAYEE: 'PAYEE', AMOUNT: 'AMOUNT' } },
    SplitPayGateway: {
      _connected: connected,
      gatewayConfig: () => JSON.stringify({
        url: connected ? 'https://pay.example.com' : '',
        merchantId: connected ? MERCHANT_ID : '',
        connected,
      }),
      gatewaySaveConfig: (url, mid, key) => {
        calls.push({ what: 'save', url, mid, key });
        return JSON.stringify({ ok: true });
      },
      gatewayClearConfig: () => JSON.stringify({ ok: true }),
      gatewayFetchOrder: (id, token) => {
        calls.push({ what: 'fetch', token });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 200, JSON.stringify(ORDER)), 0);
      },
      gatewayClaimPart: (id, token, partNo, utr, txnRef, approvalRef) => {
        calls.push({ what: 'claim', token, partNo, utr, txnRef, approvalRef });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 200, JSON.stringify(ORDER)), 0);
      },
      gatewayTest: () => calls.push({ what: 'test' }),
      gatewayCreateOrder: () => {},
      gatewayListOrders: id => {
        calls.push({ what: 'list' });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 200, JSON.stringify({ orders: [ORDER] })), 0);
      },
      gatewayReconcile: (id, orderId, entriesJson, dryRun) => {
        calls.push({ what: 'reconcile', orderId, entriesJson, dryRun });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 200, '{}'), 0);
      },
      gatewayReconcileCsv: (id, orderId, csv, dryRun) => {
        calls.push({ what: 'reconcileCsv', orderId, csv, dryRun });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 200, '{}'), 0);
      },
      gatewayObservePart: () => {},
      gatewayCancelOrder: (id, orderId) => {
        calls.push({ what: 'cancelOrder', orderId });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 200, JSON.stringify(ORDER)), 0);
      },
      gatewayListSessions: (id, orderId) => {
        calls.push({ what: 'listSessions', orderId });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 200,
          JSON.stringify({ sessions: SESSIONS })), 0);
      },
      gatewayCreateSession: (id, orderId, partNo) => {
        calls.push({ what: 'createSession', orderId, partNo });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 201,
          JSON.stringify(SESSIONS[0])), 0);
      },
      gatewaySessionAction: (id, sessionId, action) => {
        calls.push({ what: 'sessionAction', sessionId, action });
        setTimeout(() => sandbox.window.onGatewayResult(id, true, 200,
          JSON.stringify(SESSIONS[0])), 0);
      },
    },
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  for (const file of ['state.js', 'gateway.js']) {
    vm.runInContext(readFileSync(join(jsDir, file), 'utf8'), sandbox, { filename: file });
  }

  return { sandbox, calls, toasts, values, Gateway: vm.runInContext('Gateway', sandbox) };
}

test('a merchant order is applied as the payer plan, with the server accounts', async () => {
  const { sandbox, Gateway, toasts } = makeHarness();

  const ok = await Gateway.attachToPayFlow(TOKEN, { pa: 'primary@bank' });
  assert.equal(ok, true, JSON.stringify(toasts));

  const S = vm.runInContext('S', sandbox);
  assert.equal(S.order.id, ORDER.id);
  assert.equal(S.total, 4998);
  assert.deepEqual(Array.from(S.splits), [1666, 1666, 1666]);
  assert.deepEqual(Array.from(S.payees), ['primary@bank', 'second@bank']);
  assert.deepEqual(Array.from(S.assign), [0, 1, 0]);
  assert.equal(S.name, 'Sharma Traders');
  assert.equal(Gateway.isPlanLocked(), true);
});

test('a QR whose primary account differs from the order is refused', async () => {
  const { sandbox, Gateway, toasts } = makeHarness();

  const ok = await Gateway.attachToPayFlow(TOKEN, { pa: 'attacker@bank' });
  assert.equal(ok, false);
  assert.equal(vm.runInContext('S', sandbox).order, null);
  assert.match(toasts.at(-1).m, /does not match/);
});

test('confirmed parts are claimed exactly once, UTR included', async () => {
  const { sandbox, Gateway, calls } = makeHarness();
  await Gateway.attachToPayFlow(TOKEN, { pa: 'primary@bank' });

  const evidence = { txnRef: 'TXN123456789012', approvalRef: '987654321098' };
  await Gateway.reportPart(1, '123456789012', evidence);
  await Gateway.reportPart(1, '123456789012', evidence);   // retry must not double-claim
  await Gateway.reportPart(2, '');

  const claims = calls.filter(c => c.what === 'claim');
  assert.equal(claims.length, 2);
  assert.deepEqual(claims[0], {
    what: 'claim', token: TOKEN, partNo: 1, utr: '123456789012',
    txnRef: 'TXN123456789012', approvalRef: '987654321098',
  });
  assert.deepEqual(claims[1], {
    what: 'claim', token: TOKEN, partNo: 2, utr: '', txnRef: '', approvalRef: '',
  });
});

test('a resumed run does not re-report parts the old session sent', async () => {
  const { sandbox, Gateway, calls } = makeHarness();
  await Gateway.attachToPayFlow(TOKEN, { pa: 'primary@bank' });

  // resumeRun() rebuilds the already-sent set from the saved record.
  Gateway.seedReported({ id: ORDER.id }, [1]);
  await Gateway.reportPart(1, '123456789012');
  await Gateway.reportPart(2, '');

  const claims = calls.filter(c => c.what === 'claim');
  assert.equal(claims.length, 1, 'part 1 was already reported before the interruption');
  assert.equal(claims[0].partNo, 2);
  assert.ok(sandbox);
});

test('nothing is reported while disconnected', async () => {
  const { sandbox, Gateway, calls } = makeHarness({ connected: false });

  const ok = await Gateway.attachToPayFlow(TOKEN, { pa: 'primary@bank' });
  assert.equal(ok, false);
  assert.equal(vm.runInContext('S', sandbox).order, null);
  assert.equal(calls.filter(c => c.what === 'claim').length, 0);
});

test('the orders screen reads the recent list through the native client', async () => {
  const { Gateway, calls } = makeHarness();

  const res = await Gateway.listOrders();
  assert.equal(res.orders.length, 1);
  assert.equal(res.orders[0].id, ORDER.id);

  // No DOM in this harness: loading must still complete without throwing.
  await Gateway.gwLoadOrders();
  assert.equal(calls.filter(c => c.what === 'list').length, 2);
});

test("the orders screen paints a row per order and today's totals", async () => {
  const dom = {
    'ol-list': { innerHTML: '' },
    'ol-summary': { innerHTML: '' },
    'ol-count': { textContent: '' },
    'ol-note': { textContent: '', style: {} },
  };
  const { Gateway } = makeHarness({ dom });

  await Gateway.gwLoadOrders();

  assert.match(dom['ol-list'].innerHTML, /ord_0123456789abcdef/);
  assert.match(dom['ol-list'].innerHTML, /₹4,998/);
  assert.match(dom['ol-list'].innerHTML, /0\/3 reconciled · Cement bags/);
  assert.match(dom['ol-list'].innerHTML, /Waiting for payment/);
  assert.match(dom['ol-summary'].innerHTML, /Claimed/);
  assert.equal(dom['ol-count'].textContent, '1');
  assert.equal(dom['ol-note'].style.display, 'none', 'one order means no empty hint');
});

test("the merchant home mirrors today's totals from the order list", () => {
  const dom = {
    'ol-list': {}, 'ol-summary': {}, 'ol-count': {},
    'mh-claimed': {}, 'mh-observed': {}, 'mh-reconciled': {}, 'mh-refreshed': {},
  };
  const { Gateway } = makeHarness({ dom });

  Gateway.renderOrderList([{
    ...ORDER,
    createdAt: new Date().toISOString(),
    observedPaise: 166600,
    reconciledPaise: 0,
    parts: [{ partNo: 1, amountPaise: 166600, evidenceLevel: 1 }],
  }]);

  assert.equal(dom['mh-claimed'].textContent, '₹1,666');
  assert.equal(dom['mh-observed'].textContent, '₹1,666');
  assert.equal(dom['mh-reconciled'].textContent, '₹0');
  assert.equal(dom['mh-refreshed'].textContent, '−');
});

test('an ambiguous statement row names the parts it could match', () => {
  const preview = { innerHTML: '', textContent: '' };
  const summary = { innerHTML: '', textContent: '' };
  const { Gateway } = makeHarness({ dom: { 'gq-preview': preview, 'gq-preview-summary': summary } });

  Gateway.renderStatementPreview({
    matched: [],
    ambiguous: [{ amountPaise: 166600, utr: null, candidates: [1, 2, 3] }],
    unmatched: [],
    warnings: [],
  });

  assert.match(preview.innerHTML, /ambiguous — parts 1, 2, 3/);
  assert.match(preview.innerHTML, /₹1,666/);
  assert.match(summary.textContent, /1 ambiguous/);
});

test('a statement goes to the CSV or the entries bridge with an explicit dry run', async () => {
  const { Gateway, calls } = makeHarness();

  await Gateway.reconcile(ORDER.id, { csv: 'Amount\n1666' }, { dryRun: true });
  await Gateway.reconcile(ORDER.id, { entries: [{ amountRupees: '1666' }] });

  assert.deepEqual(calls[0], {
    what: 'reconcileCsv', orderId: ORDER.id, csv: 'Amount\n1666', dryRun: true,
  });
  assert.deepEqual(calls[1], {
    what: 'reconcile', orderId: ORDER.id, entriesJson: '[{"amountRupees":"1666"}]', dryRun: false,
  });
});

function slotsHarness() {
  const dom = {
    'gq-slots': { innerHTML: '' },
    'gq-slot-count': { textContent: '' },
    'gq-parts': { innerHTML: '' },
  };
  return { dom, ...makeHarness({ dom }) };
}

test('a part with an active session shows its countdown and the paid action', async () => {
  const { Gateway, dom } = slotsHarness();
  Gateway.renderOrderList([ORDER]);
  Gateway.gwOpenOrder(ORDER.id);
  await Gateway.gwLoadSessions(true);

  const html = dom['gq-slots'].innerHTML;
  assert.match(html, /Active/);
  assert.match(html, /[0-9]:[0-9]{2} left/, 'the 5-minute clock is visible');
  assert.match(html, /gwSlotPaid\(1\)/);
  assert.match(html, /Queued behind the active slot/, 'the second part waits for the account');
  assert.match(html, /gwStartSlot\(3\)/, 'the part with no session can open one');
  assert.equal(dom['gq-slot-count'].textContent, '2 open');

  Gateway.gwNewOrder();   // clears the clock and order polling
});

test('a slot is opened, paid and cancelled through the session routes', async () => {
  const { Gateway, calls } = slotsHarness();
  Gateway.renderOrderList([ORDER]);
  Gateway.gwOpenOrder(ORDER.id);
  await Gateway.gwLoadSessions(true);

  await Gateway.startSlot(3);
  await Gateway.slotPaid(1);
  await Gateway.cancelSlot(2);

  const created = calls.find(c => c.what === 'createSession');
  assert.deepEqual(created, { what: 'createSession', orderId: ORDER.id, partNo: 3 });
  assert.deepEqual(calls.filter(c => c.what === 'sessionAction').map(c => [c.sessionId, c.action]), [
    [SESSIONS[0].id, 'paid'],
    [SESSIONS[1].id, 'cancel'],
  ]);

  Gateway.gwNewOrder();
});

test('an observed credit closes the part\'s session as an alert', async () => {
  const { Gateway, calls } = slotsHarness();
  Gateway.renderOrderList([ORDER]);
  Gateway.gwOpenOrder(ORDER.id);
  await Gateway.gwLoadSessions(true);

  await Gateway._observeSlot(1);
  assert.deepEqual(
    calls.filter(c => c.what === 'sessionAction').map(c => [c.sessionId, c.action]),
    [[SESSIONS[0].id, 'observed']],
  );

  Gateway.gwNewOrder();
});

test('cancelling the request closes the slots it was holding', async () => {
  const { Gateway, calls } = slotsHarness();
  Gateway.renderOrderList([ORDER]);
  Gateway.gwOpenOrder(ORDER.id);
  await Gateway.gwLoadSessions(true);

  await Gateway.gwCancelOrder();

  const cancels = calls.filter(c => c.what === 'sessionAction' && c.action === 'cancel');
  assert.deepEqual(cancels.map(c => c.sessionId), [SESSIONS[0].id, SESSIONS[1].id]);

  Gateway.gwNewOrder();
});

test('the merchant key is handed to native storage and never kept in JS', () => {
  const { sandbox, Gateway, calls } = makeHarness({ connected: false });
  Gateway.connect('https://pay.example.com', MERCHANT_ID, API_KEY);

  const save = calls.find(c => c.what === 'save');
  assert.equal(save.key, API_KEY);
  assert.equal(save.mid, MERCHANT_ID);

  // After saving, the JS config carries no key at all.
  const cfg = Gateway.config();
  assert.deepEqual(Object.keys(cfg).sort(), ['connected', 'merchantId', 'url']);
  assert.equal(JSON.stringify(cfg).includes('b'.repeat(32)), false);
  assert.ok(sandbox);
});

test('an HTTPS gateway shares the private payer URL without a LAN host', () => {
  const { Gateway, dom, sandbox } = slotsHarness();
  const shared = [];
  sandbox.AndroidBridge = { shareText: text => shared.push(text) };
  dom['gq-host-link'] = { style: {} };
  dom['gq-host-url'] = {};
  dom['gq-send'] = {};
  Gateway.renderOrderList([ORDER]);
  Gateway.gwOpenOrder(ORDER.id);
  try {
    assert.equal(dom['gq-send'].hidden, true);
    assert.equal(dom['gq-host-link'].style.display, '');
    dom['gq-host-url'].onclick();
    assert.equal(shared[0].split('\n').pop(), 'https://pay.example.com/o/' + TOKEN);
    assert.doesNotMatch(shared[0], /Wi-Fi/);
  } finally {
    Gateway.gwNewOrder();
  }
});
