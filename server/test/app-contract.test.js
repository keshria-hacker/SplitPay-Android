/* Cross-contract test: the QR the gateway hands a merchant must be
 * parseable by the Android app's own UPI parser — including the extra
 * `spl` order token — without the app's other merchant-QR behaviour
 * (accounts in `spx`) regressing. Loads the real bundled JS in a VM so
 * the two implementations are checked against each other, not against a
 * copy of the format in this test.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import { buildOrderUri } from '../src/orders.js';
import { randomToken } from '../src/auth.js';

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, '..', '..', 'app', 'src', 'main', 'assets', 'js');

function loadAppParser() {
  const context = vm.createContext({
    console,
    encodeURIComponent,
    decodeURIComponent,
    URLSearchParams,
    Set,
    Object,
    Array,
    String,
    Number,
    JSON,
    Math,
  });
  for (const file of ['validator.js', 'state.js', 'upiqr.js']) {
    vm.runInContext(readFileSync(join(assets, file), 'utf8'), context, { filename: file });
  }
  return { parse: vm.runInContext('UpiQr.parse', context) };
}

test('the app parser reads a gateway order QR, token and all', () => {
  const { parse } = loadAppParser();
  const accounts = ['primary@bank', 'second@bank', 'third@bank'];
  const token = randomToken(16);
  const uri = buildOrderUri({ merchantName: 'Sharma Traders', accounts, token });

  const parsed = parse(uri);
  assert.ok(parsed, 'app parser rejected the gateway QR');
  assert.deepEqual(Array.from(parsed.accounts), accounts);
  assert.equal(parsed.pa, 'primary@bank');
  assert.equal(parsed.pn, 'Sharma Traders');
  assert.equal(parsed.multi, true);
  assert.equal(parsed.orderToken, token);
});

test('plain merchant QRs and malformed tokens stay offline-safe', () => {
  const { parse } = loadAppParser();

  const offline = parse('upi://pay?pa=a@bank&pn=Shop&cu=INR&spx=b@bank');
  assert.equal(offline.orderToken, '');
  assert.deepEqual(Array.from(offline.accounts), ['a@bank', 'b@bank']);

  const bad = parse('upi://pay?pa=a@bank&pn=Shop&spl=not-a-token');
  assert.equal(bad.orderToken, '');
  assert.equal(bad.pa, 'a@bank');
});
