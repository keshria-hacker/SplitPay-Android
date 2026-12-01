/* The backup script is the one thing an operator runs before an upgrade, so it
 * is tested against a real database file: snapshot integrity, data intact,
 * pruning, and a clear failure when the path is wrong.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../src/db.js';
import { insertMerchant } from '../src/orders.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const script = join(root, 'scripts', 'backup.mjs');

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'splitpay-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const dbFile = join(dir, 'gateway.sqlite');
  const db = openDatabase(dbFile);
  insertMerchant(db, {
    id: 'abcdef123456',
    name: 'Backup Traders',
    apiKeyHash: 'hash',
    webhookSecret: 'secret',
  });
  db.close();

  return { dir, dbFile, outDir: join(dir, 'backups') };
}

const run = (args) => execFileSync(process.execPath, [script, ...args], {
  cwd: root,
  encoding: 'utf8',
});

test('a snapshot is consistent, contains the data and passes integrity_check', t => {
  const { dbFile, outDir } = workspace(t);

  const output = run(['--db', dbFile, '--out', outDir]);
  assert.match(output, /integrity ok/);

  const [name] = readdirSync(outDir);
  assert.match(name, /^splitpay-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}\.sqlite$/);

  // Close before the temp directory is removed — Windows keeps the lock.
  const copy = new DatabaseSync(join(outDir, name));
  try {
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const merchant = copy.prepare('SELECT name FROM merchants WHERE id = ?').get('abcdef123456');
    assert.equal(merchant.name, 'Backup Traders');
  } finally {
    copy.close();
  }
});

test('old snapshots are pruned down to --keep', t => {
  const { dbFile, outDir } = workspace(t);
  run(['--db', dbFile, '--out', outDir]);

  // Three older, validly named snapshots.
  for (const stamp of ['2020-01-01_00-00-00-000', '2020-01-02_00-00-00-000', '2020-01-03_00-00-00-000']) {
    writeFileSync(join(outDir, `splitpay-${stamp}.sqlite`), 'old');
  }

  const output = run(['--db', dbFile, '--out', outDir, '--keep', '2']);
  assert.match(output, /pruned/);

  const left = readdirSync(outDir).sort();
  assert.equal(left.length, 2);
  assert.ok(left.some(name => name.startsWith('splitpay-20')), 'the newest snapshot stays');
});

test('a missing database fails loudly instead of writing an empty backup', t => {
  const { dir } = workspace(t);

  let failure = null;
  try {
    run(['--db', join(dir, 'nope.sqlite'), '--out', join(dir, 'backups')]);
  } catch (err) {
    failure = err;
  }

  assert.ok(failure, 'the script must exit non-zero');
  assert.match(String(failure.stderr || failure.message), /no database at/);
});
