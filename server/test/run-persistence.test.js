/* Harness test for run persistence and resume (WS-3).
 *
 * The app saves one interrupted run in localStorage and reopens it as a
 * locked plan with a resume banner. This test pins the parts that matter:
 *   • the saved record carries each part's outcome and evidence
 *   • a run is resumable only while fresh, valid and still open
 *   • resume lands on the first open part without launching a UPI app
 *
 * Screen helpers are stubs; a failure here is state logic, not layout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, '..', '..', 'app', 'src', 'main', 'assets', 'js');
const FILES = ['events.js', 'statemachine.js', 'state.js', 'storage.js', 'split.js', 'runner.js'];

function makeHarness() {
  const store = new Map();
  const launches = [];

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
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: k => { store.delete(k); },
    },
    addEventListener: () => {},
    document: {
      readyState: 'complete',
      addEventListener: () => {},
      getElementById: () => null,
      querySelectorAll: () => [],
    },
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  for (const file of FILES) {
    vm.runInContext(readFileSync(join(jsDir, file), 'utf8'), sandbox, { filename: file });
  }

  // UI/native stubs — no DOM in this test.
  Object.assign(sandbox, {
    goTo: () => {},
    setValue: () => {},
    setText: () => {},
    setTexts: () => {},
    setHtml: () => {},
    setHref: () => {},
    toggleVis: () => {},
    toggleClass: () => {},
    show: () => {},
    hide: () => {},
    toast: () => {},
    haptic: () => {},
    upiTab: () => {},
    renderPayeeNote: () => {},
    pickMode: () => {},
    renderPreview: () => {},
    refreshPayBtnLabel: () => {},
    refreshDots: () => {},
    reset: () => {},
    $: () => null,
    AndroidBridge: { payWithUpi: () => launches.push('upi') },
  });

  return { sandbox, store, launches, S: vm.runInContext('S', sandbox) };
}

const run = (sandbox, code) => vm.runInContext(code, sandbox);

test('the saved record keeps each part outcome and its evidence', () => {
  const { sandbox, S } = makeHarness();
  Object.assign(S, {
    total: 4000,
    upi: 'shop@bank',
    name: 'Sharma Traders',
    note: 'Cement',
    payees: ['shop@bank'],
    splits: [1000, 1000, 1000, 1000],
    assign: [0, 0, 0, 0],
    refs: ['r1', 'r2', 'r3', 'r4'],
    splitMode: 'equal',
    mode: 'auto',
    running: true,
    paid: [true, true, false, false],
    failed: [false, false, false, false],
    paymentStatus: ['confirmed', 'confirmed', 'pending', 'pending'],
    evidence: [{ txnRef: 'TXN123456789012', approvalRef: '987654321098', at: 1 }, null, null, null],
  });

  run(sandbox, 'persistRun()');
  const rec = run(sandbox, 'Storage.pendingRun');

  assert.equal(rec.version, 1);
  assert.equal(rec.total, 4000);
  assert.equal(rec.parts.length, 4);
  assert.deepEqual(Array.from(rec.parts.map(p => p.status)), ['paid', 'paid', 'pending', 'pending']);
  assert.equal(rec.parts[0].txnRef, 'TXN123456789012');
  assert.equal(rec.parts[0].approvalRef, '987654321098');
  assert.equal(rec.parts[3].txnRef, null);
});

test('a run is resumable only while fresh, valid and still open', () => {
  const { sandbox } = makeHarness();
  const now = Date.now();
  const base = {
    version: 1,
    total: 3000,
    splits: [1000, 1000, 1000],
    parts: [{ status: 'paid' }, { status: 'pending' }, { status: 'pending' }],
    ts: now,
    updatedAt: now,
  };
  const check = rec => run(sandbox, `runIsResumable(${JSON.stringify(rec)})`);

  assert.equal(check(base), true, 'fresh run with an open part');
  assert.equal(check({ ...base, updatedAt: now - 25 * 60 * 60 * 1000 }), false, 'older than 24h');
  assert.equal(check({
    ...base,
    parts: [{ status: 'paid' }, { status: 'failed' }, { status: 'paid' }],
  }), false, 'nothing left to do');
  assert.equal(check({ ...base, splits: [1000, 1000, 999] }), false, 'plan does not sum to the total');
  assert.equal(check({ ...base, version: 2 }), false, 'unknown record version');
});

test('resume restores the run at the first open part and launches nothing', () => {
  const { sandbox, S, launches } = makeHarness();
  Object.assign(S, {
    total: 4000,
    upi: 'shop@bank',
    name: 'Sharma Traders',
    payees: ['shop@bank'],
    splits: [1000, 1000, 1000, 1000],
    assign: [0, 0, 0, 0],
    refs: ['r1', 'r2', 'r3', 'r4'],
    splitMode: 'equal',
    mode: 'auto',
    running: true,
    paid: [true, true, false, false],
    failed: [false, false, false, false],
    paymentStatus: ['confirmed', 'confirmed', 'pending', 'pending'],
    evidence: [{ txnRef: 'TXN123456789012', at: 1 }, null, null, null],
  });
  run(sandbox, 'persistRun()');

  run(sandbox, 'restoreRunPlan(Storage.pendingRun)');
  run(sandbox, 'resumeRun()');

  assert.equal(S.cur, 2, 'part 3 is current');
  assert.deepEqual(Array.from(S.paid), [true, true, false, false]);
  assert.equal(S.evidence[0].txnRef, 'TXN123456789012');
  assert.equal(S.running, true);
  assert.equal(run(sandbox, 'FSM.state'), 'AUTO');
  assert.equal(launches.length, 0, 'resume must never open a UPI app');
});

test('a manual-mode run resumes on the manual ledger', () => {
  const { sandbox, S, launches } = makeHarness();
  Object.assign(S, {
    total: 3000,
    upi: 'shop@bank',
    name: 'Sharma Traders',
    payees: ['shop@bank'],
    splits: [1000, 1000, 1000],
    assign: [0, 0, 0],
    refs: ['r1', 'r2', 'r3'],
    splitMode: 'equal',
    mode: 'manual',
    running: true,
    paid: [true, false, false],
    failed: [false, false, false],
    paymentStatus: ['confirmed', 'pending', 'pending'],
    evidence: [null, null, null],
  });
  run(sandbox, 'persistRun()');

  run(sandbox, 'restoreRunPlan(Storage.pendingRun)');
  run(sandbox, 'resumeRun()');

  assert.equal(run(sandbox, 'FSM.state'), 'MANUAL');
  assert.equal(S.cur, 1);
  assert.equal(S.paid[0], true);
  assert.equal(S.awaiting, false, 'manual resume waits for a tap, not a UPI return');
  assert.equal(launches.length, 0);
});

test('discard clears the saved run', () => {
  const { sandbox, S } = makeHarness();
  Object.assign(S, {
    total: 2000,
    upi: 'shop@bank',
    payees: ['shop@bank'],
    splits: [1000, 1000],
    assign: [0, 0],
    refs: ['r1', 'r2'],
    splitMode: 'equal',
    mode: 'auto',
    running: true,
    paid: [true, false],
    failed: [false, false],
    paymentStatus: ['confirmed', 'pending'],
    evidence: [null, null],
  });
  run(sandbox, 'persistRun()');
  assert.ok(run(sandbox, 'Storage.pendingRun'));

  run(sandbox, 'discardRun()');
  assert.equal(run(sandbox, 'Storage.pendingRun'), null);
  assert.equal(S.resumeLock, false);
});

test('Turbo requires review on return and ignores double taps', () => {
  const { sandbox, S, launches } = makeHarness();
  const reviews = [];
  sandbox.setTimeout = callback => callback();
  sandbox.showConfirmSheet = title => reviews.push(title);
  Object.assign(S, {
    mode: 'auto', running: true, turbo: true, cur: 1, splits: [500, 500], total: 1000,
    refs: ['a', 'b'], paid: [true, false], failed: [false, false],
    paymentStatus: ['confirmed', 'pending'], evidence: [null, null],
    upi: 'shop@bank', payees: ['shop@bank'], assign: [0, 0],
  });
  run(sandbox, 'onOpen();onOpen();onVisReturn();onVisReturn()');
  assert.equal(launches.length, 1);
  assert.equal(S.paid[1], false);
  assert.equal(S.paymentStatus[1], 'returned');
  assert.deepEqual(reviews, ['Check part 2']);
});

test('a pending transfer stays in review after a restart and a repeat Pay tap', () => {
  const { sandbox, S, launches } = makeHarness();
  const prompts = [];
  sandbox.showConfirmSheet = title => prompts.push(title);
  Object.assign(S, {
    mode: 'auto', running: true, cur: 0, splits: [500, 500], total: 1000,
    refs: ['a', 'b'], paid: [false, false], failed: [false, false],
    paymentStatus: ['pending', 'pending'], evidence: [null, null],
    upi: 'shop@bank', payees: ['shop@bank'], assign: [0, 0],
  });
  run(sandbox, 'onOpen(); restoreRunPlan(Storage.pendingRun); resumeRun(); onOpen()');
  assert.equal(launches.length, 1);
  assert.deepEqual(prompts, ['Check part 1', 'Check part 1']);
  assert.equal(S.paid[0], false);
  assert.equal(run(sandbox, 'Storage.pendingRun.parts[0].status'), 'review');
});
