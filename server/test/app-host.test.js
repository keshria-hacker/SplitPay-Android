/* Cross-contract test: the Android app's on-phone LAN host (host.js) talks to
 * the Kotlin service through `window.SplitPayHost`. Loads the real bundled
 * file in a VM with a fake bridge, so the JS half of the bridge contract —
 * paise not rupees, link only while running, drained events reaching the
 * gateway — is checked against the shipped code, not a copy of it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, '..', '..', 'app', 'src', 'main', 'assets', 'js');

function loadHost({ status = {}, share = { token: '' }, events = [], gateway = null } = {}) {
  const calls = { share: [], copied: [], toasts: [] };
  let current = { running: false, host: '', port: 0, url: '', token: '', error: '', ...status };
  const queue = events.slice();
  const bridge = {
    hostStatus: () => JSON.stringify(current),
    hostStart: () => JSON.stringify(current),
    hostStop: () => '{}',
    hostShareOrder: (...args) => { calls.share.push(args); return JSON.stringify(share); },
    hostEvents: () => JSON.stringify(queue.splice(0, queue.length)),
  };
  const context = vm.createContext({
    console, JSON, Math, Number, String, Object, Array, Boolean,
    encodeURIComponent, decodeURIComponent,
    window: {},
    toast: (msg) => calls.toasts.push(String(msg)),
    haptic: () => {},
    navigator: {},
    setInterval: () => 1,
    clearInterval: () => {},
  });
  context.window.SplitPayHost = bridge;
  if (gateway) context.Gateway = gateway;
  vm.runInContext(readFileSync(join(assets, 'host.js'), 'utf8'), context, { filename: 'host.js' });
  return {
    ctx: context,
    LanHost: vm.runInContext('LanHost', context),
    calls,
    setStatus: (s) => { current = { ...current, ...s }; },
  };
}

test('a host link exists only while the host is running and the order was shared', () => {
  const off = loadHost();
  assert.equal(off.LanHost.isRunning(), false);
  assert.equal(off.LanHost.linkFor({ id: 'o_1', token: 'abc' }), '');
  assert.equal(off.LanHost.shareOrder({ id: 'o_1', parts: [{ partNo: 1, amountPaise: 100 }] }), null);

  const on = loadHost({ status: { running: true, url: 'http://10.0.0.5:8787' } });
  assert.equal(on.LanHost.linkFor({ id: 'o_1', token: 'abc' }), 'http://10.0.0.5:8787/o/abc');
  assert.equal(on.LanHost.linkFor({ id: 'o_1' }), '', 'an unshared order has no link');
});

test('sharing an order sends paise, not rupees, and returns the token', () => {
  const { LanHost, calls } = loadHost({
    status: { running: true, url: 'http://10.0.0.5:8787' },
    share: { token: 'tok_abc' },
  });
  const token = LanHost.shareOrder({
    id: 'local_1',
    merchantName: 'Sharma Traders',
    amount: 500,
    note: 'tea',
    parts: [
      { partNo: 1, amountPaise: 30000, accountVpa: 'a@bank', status: 'PENDING', utr: '' },
      { partNo: 2, amountPaise: 20000, accountVpa: 'b@bank' },
    ],
  });
  assert.equal(token, 'tok_abc');

  const [id, name, paise, note, rowsJson] = calls.share[0];
  assert.equal(id, 'local_1');
  assert.equal(name, 'Sharma Traders');
  assert.equal(paise, 50000, '500 rupees must cross the bridge as 50000 paise');
  assert.equal(note, 'tea');

  const rows = JSON.parse(rowsJson);
  assert.deepEqual(rows.map(r => r.partNo), [1, 2]);
  assert.deepEqual(rows.map(r => r.amountPaise), [30000, 20000]);
  assert.equal(rows[1].status, 'PENDING', 'a part without a status defaults to PENDING');
});

test('a payer claim drained by the poll timer reaches the gateway', () => {
  const applied = [];
  const { LanHost } = loadHost({
    status: { running: true, url: 'http://10.0.0.5:8787' },
    events: [{ type: 'claim', orderId: 'local_1', partNo: 1, utr: '402312345678', amountPaise: 30000 }],
    gateway: { applyHostEvents: (evs) => applied.push(evs) },
  });
  LanHost.pollOnce();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].length, 1);
  assert.equal(applied[0][0].utr, '402312345678');
  assert.equal(applied[0][0].partNo, 1);
});

test('nothing is drained or applied while the host is off', () => {
  const applied = [];
  const { LanHost } = loadHost({
    events: [{ type: 'claim', orderId: 'local_1', partNo: 1, utr: '402312345678' }],
    gateway: { applyHostEvents: (evs) => applied.push(evs) },
  });
  LanHost.pollOnce();
  assert.equal(applied.length, 0);
});

test('copying the order link prefers the native clipboard', () => {
  const { ctx, calls } = loadHost();
  ctx.window.AndroidBridge = { copyToClipboard: (t) => calls.copied.push(t) };
  const ok = vm.runInContext('copyTextSafe("http://10.0.0.5:8787/o/abc", "Order link copied")', ctx);
  assert.equal(ok, true);
  assert.deepEqual(calls.copied, ['http://10.0.0.5:8787/o/abc']);
  assert.ok(calls.toasts.includes('Order link copied'));
});
