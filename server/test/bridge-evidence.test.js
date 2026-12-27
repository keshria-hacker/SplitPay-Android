/* Harness test for js/bridge.js — UPI return evidence (WS-1).
 *
 * MainActivity forwards the UPI app's own result extras as a 4th argument
 * to onUpiResult. Before WS-1 that argument was dropped, so every part
 * confirmation was anonymous. This test pins the mapping:
 *   • a SUCCESS return stores txnRef / approvalRef for that part
 *   • a cancelled or failed return stores nothing
 *   • a stale attempt id is ignored entirely
 *
 * No DOM is needed: screen helpers are stubs, so a failure here is logic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, '..', '..', 'app', 'src', 'main', 'assets', 'js');

function makeHarness() {
  const toasts = [];
  const sheets = [];

  const sandbox = {
    console,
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
    toast: (m, err) => toasts.push({ m, err: !!err }),
    haptic: () => {},
    show: () => {},
    hide: () => {},
    showConfirmSheet: (title, msg) => sheets.push({ title, msg }),
    $: () => null,
    document: {
      readyState: 'complete',
      addEventListener: () => {},
      createElement: () => ({ style: {} }),
      body: { appendChild: () => {}, removeChild: () => {} },
    },
    navigator: {},
    AndroidBridge: {},
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  for (const file of ['state.js', 'bridge.js']) {
    vm.runInContext(readFileSync(join(jsDir, file), 'utf8'), sandbox, { filename: file });
  }

  const S = vm.runInContext('S', sandbox);
  Object.assign(S, {
    running: true,
    awaiting: true,
    mode: 'auto',
    cur: 0,
    splits: [500, 700],
    paymentStatus: ['pending', 'pending'],
    activeAttemptId: 'attempt-1',
    evidence: [null, null],
  });

  return { sandbox, S, toasts, sheets };
}

test('a successful UPI return records its own reference as part evidence', () => {
  const { sandbox, S } = makeHarness();

  sandbox.window.onUpiResult(
    0, 'txnId=TXN123456789012', 'attempt-1',
    JSON.stringify({ status: 'SUCCESS', txnId: 'TXN123456789012', approvalRef: '987654321098' }),
  );

  const evidence = S.evidence[0];
  assert.ok(evidence, 'evidence must be stored for the returned part');
  assert.equal(evidence.txnRef, 'TXN123456789012');
  assert.equal(evidence.approvalRef, '987654321098');
  assert.equal(evidence.status, 'SUCCESS');
  assert.equal(typeof evidence.at, 'number');
  assert.equal(S.evidence[1], null, 'only the returned part gains evidence');
});

test('a cancelled or failed return never records evidence', () => {
  const { sandbox, S } = makeHarness();
  const details = JSON.stringify({ status: 'FAILURE', txnId: 'TXN123456789012' });

  sandbox.window.onUpiResult(1, '', 'attempt-1', details);
  assert.equal(S.evidence[0], null);

  S.awaiting = true;
  sandbox.window.onUpiResult(2, '', 'attempt-1', details);
  assert.equal(S.evidence[0], null);
});

test('a credit cannot confirm an outgoing transfer even on the tapped row', () => {
  const { sandbox, S } = makeHarness();
  const confirmed = [];
  sandbox.doAutoConfirm = () => confirmed.push('auto');
  sandbox.doManualConfirm = () => confirmed.push('manual');

  // The payer is paying part 3 (₹500) from the ledger; S.cur still says 0
  // and part 1 happens to be the same amount.
  Object.assign(S, {
    mode: 'manual',
    cur: 0,
    mPendingIdx: 2,
    splits: [500, 700, 500],
    paymentStatus: ['pending', 'pending', 'pending'],
  });

  sandbox.window.onPaymentReceived(500, '123456789012', 'HDFC', 'com.hdfc');

  assert.deepEqual(confirmed, []);
  assert.equal(S.awaiting, true);
  assert.equal(S.paymentStatus[2], 'pending');
  assert.equal(S.paymentStatus[0], 'pending', 'part 1 was never being paid');
  assert.equal(S.mPendingIdx, 2, 'doManualConfirm() reads the tapped row');
});

test('a manual-mode credit with no tapped row confirms nothing', () => {
  const { sandbox, S } = makeHarness();
  const confirmed = [];
  sandbox.doAutoConfirm = () => confirmed.push('auto');
  sandbox.doManualConfirm = () => confirmed.push('manual');

  Object.assign(S, { mode: 'manual', mPendingIdx: -1, splits: [500, 700], paymentStatus: ['pending', 'pending'] });
  sandbox.window.onPaymentReceived(500, '123456789012', 'HDFC', 'com.hdfc');

  assert.deepEqual(confirmed, []);
  assert.equal(S.awaiting, true, 'the ledger keeps waiting for a real attempt');
  assert.deepEqual(Array.from(S.paymentStatus), ['pending', 'pending']);
});

test('a stale attempt id is ignored, reference and all', () => {
  const { sandbox, S } = makeHarness();

  sandbox.window.onUpiResult(
    0, '', 'older-attempt',
    JSON.stringify({ status: 'SUCCESS', txnId: 'TXN123456789012' }),
  );

  assert.equal(S.evidence[0], null);
  assert.equal(S.awaiting, true, 'the live attempt still waits for its own result');
});

test('an incoming credit cannot advance an automatic outgoing payment', () => {
  const { sandbox, S } = makeHarness();
  let advanced = false;
  sandbox.doAutoConfirm = () => { advanced = true; };
  sandbox.window.onPaymentReceived(500, '123456789012', 'HDFC', 'com.hdfc');
  assert.equal(advanced, false);
  assert.equal(S.awaiting, true);
  assert.equal(S.paymentStatus[0], 'pending');
  assert.equal(S.evidence[0], null);
});
