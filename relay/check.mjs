// Integration check against wrangler dev. Only sends synthetic requests to loopback.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
const token = randomBytes(24).toString('hex');
const key = 'a'.repeat(64);
async function post(action, data, status = 200, secret = '') {
  const response = await fetch('http://127.0.0.1:8792/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Merchant-Key': secret },
    body: JSON.stringify({ token, ...data }),
  });
  assert.equal(response.status, status, action);
  return response.json();
}
const plan = { name:'Test', parts:[{vpa:'shop@bank',amount:100},{vpa:'second@bank',amount:100}],blocked:[] };
await post('publish', plan, 403);
await post('pair', {}, 200, key);
await post('publish', plan, 200, key);
assert.equal((await post('view', {})).parts.length, 2);
await post('sync', {blocked:[]}, 403);
await post('close', {}, 403);
await Promise.all([0,1,1,0].map(index => post('report', {index})));
assert.deepEqual((await post('sync', {blocked:[]}, 200, key)).reports.sort(), [0,1]);
await post('close', {}, 200, key);
await post('view', {}, 404);
await post('report', { index:1 }, 404);
console.log('Worker checks passed');
