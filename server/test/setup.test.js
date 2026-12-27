/* `npm run setup` — create .env once with a random admin token. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(serverRoot, 'scripts', 'init-env.mjs');

test('setup writes .env once with a 256-bit token and never overwrites it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'splitpay-setup-'));
  const out = join(dir, '.env');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = execFileSync(process.execPath, [script, '--out', out], { encoding: 'utf8' });
  const body = readFileSync(out, 'utf8');
  const token = /^SPLITPAY_ADMIN_TOKEN=([a-f0-9]{64})$/m.exec(body);
  assert.ok(token, 'a 64-hex-char token was written');
  assert.match(first, /admin token \(keep it private\): [a-f0-9]{64}/);
  assert.match(body, /^PORT=8080$/m, 'the rest of the template is preserved');
  assert.doesNotMatch(body, /replace-with-32-random-bytes/);

  const second = execFileSync(process.execPath, [script, '--out', out], { encoding: 'utf8' });
  assert.match(second, /already exists — left unchanged/);
  assert.equal(readFileSync(out, 'utf8'), body, 'an existing .env is never overwritten');
});
