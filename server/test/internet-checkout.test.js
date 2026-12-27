import test from 'node:test';
import assert from 'node:assert/strict';
import { transition, lifetime, retention } from '../../relay/bill.mjs';

const request = { name: 'Store', parts: [
  { amount: 1500, vpa: 'shop@bank' }, { amount: 1500, vpa: 'second@bank' },
], blocked: [] };
const publish = () => transition(null, 'publish', request, 1000).save;

test('a repeated publish cannot change destinations or extend a bill', () => {
  const bill = publish();
  assert.equal(transition(bill, 'publish', request, 2500).data.expires, 1000 + lifetime);
  assert.equal(transition(bill, 'publish', { ...request, parts: request.parts.slice(1) }, 2500).status, 409);
});

test('rejects invalid or oversized plans and discards extra data', () => {
  for (const amount of [0, 0.5, 2000, '10']) {
    assert.equal(transition(null, 'publish', { ...request, parts: [{amount, vpa:'shop@bank'}] }, 0).status, 400);
  }
  const parts = Array(8).fill(request.parts[0]);
  assert.equal(transition(null, 'publish', { ...request, parts }, 0).status, 400);
  const result = transition(null, 'publish', { ...request, note: 'private' }, 0);
  assert.equal(result.save.note, undefined);
});

test('reports stay on their part, survive retries and never imply reconciliation', () => {
  const bill = publish();
  assert.equal(transition(bill, 'report', {index: 2}, 2000).status, 400);
  const first = transition(bill, 'report', {index: 1}, 2000);
  assert.deepEqual(first.data.parts.map(p => p.reported), [false, true]);
  assert.equal(transition(first.save, 'report', {index: 1}, 2001).save, undefined);
  const sync = transition(first.save, 'sync', {blocked: [0]}, 2010);
  assert.deepEqual(sync.data.reports, [1]);
  assert.equal(transition(sync.save, 'sync', {blocked: []}, 2011).save, null);
  assert.equal(transition(sync.save, 'view', {}, 2011).data.parts[0].reported, true);
});

test('expired links reject new reports while allowing late phone recovery', () => {
  const bill = transition(publish(), 'report', {index:0}, 1010).save;
  const expired = 1000 + lifetime;
  for (const action of ['view', 'report']) assert.equal(transition(bill, action, {index:1}, expired).status, 410);
  const result = transition(bill, 'sync', {blocked:[]}, expired).data;
  assert.ok(result.expired);
  assert.deepEqual(result.reports, [0]);
  assert.equal(transition(bill, 'sync', {blocked:[]}, 1000 + retention).status, 410);
});

test('closing retrieves the last report, removes the plan and cannot be undone by a retry', () => {
  const bill = transition(publish(), 'report', {index:1}, 2000).save;
  const result = transition(bill, 'close', {}, 2001);
  assert.deepEqual(result.data.reports, [1]);
  assert.equal(result.save.parts, undefined);
  assert.deepEqual(transition(result.save, 'close', {}, 2002).data, result.data);
  for (const action of ['publish','view','report'])
    assert.equal(transition(result.save, action, request, 2003).status, 404);
});
