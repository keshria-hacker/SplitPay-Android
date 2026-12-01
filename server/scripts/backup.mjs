#!/usr/bin/env node
/* SplitPay Gateway — online database backup.
 *
 * Uses SQLite's `VACUUM INTO`, which takes a consistent snapshot of a live
 * database (including committed WAL frames) without stopping the gateway.
 * The copy is opened again and integrity-checked before the script reports
 * success, and older snapshots are pruned.
 *
 *   npm run backup
 *   npm run backup -- --out /var/backups/splitpay --keep 30
 *   docker exec splitpay-gateway node scripts/backup.mjs --out /data/backups
 *
 * Options:
 *   --db <path>    database to copy   (default: SPLITPAY_DB_FILE or data/…)
 *   --out <dir>    destination        (default: ./backups)
 *   --keep <n>     snapshots to keep  (default: 14)
 */

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const NAME_PATTERN = /^splitpay-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}(-\d+)?\.sqlite$/;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--help' || key === '-h') args.help = true;
    else if (key === '--db') args.db = argv[++i];
    else if (key === '--out') args.out = argv[++i];
    else if (key === '--keep') args.keep = argv[++i];
    else throw new Error(`Unknown argument: ${key}`);
  }
  return args;
}

function fail(message) {
  console.error(`backup: ${message}`);
  process.exit(1);
}

/** SQL string literal, doubling embedded quotes. */
const sqlLiteral = value => `'${String(value).replace(/'/g, "''")}'`;

function stamp() {
  return new Date().toISOString()
    .replace('T', '_')
    .replace(/[:.]/g, '-')
    .slice(0, 23);           // YYYY-MM-DD_HH-MM-SS-mmm
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  fail(err.message);
}

if (args.help) {
  console.log('Usage: node scripts/backup.mjs [--db path] [--out dir] [--keep n]');
  process.exit(0);
}

const dbFile = resolve(args.db || process.env.SPLITPAY_DB_FILE || 'data/splitpay_gateway.sqlite');
const outDir = resolve(args.out || 'backups');
const keep = Math.max(1, Math.floor(Number(args.keep) || 14));

if (!existsSync(dbFile)) fail(`no database at ${dbFile}`);

mkdirSync(outDir, { recursive: true });

const base = `splitpay-${stamp()}`;
let target = join(outDir, `${base}.sqlite`);
for (let n = 2; existsSync(target); n++) target = join(outDir, `${base}-${n}.sqlite`);

let db = null;
try {
  db = new DatabaseSync(dbFile);
  // A consistent copy of the live file; safe while the gateway is running.
  db.exec(`VACUUM INTO ${sqlLiteral(target)}`);
} catch (err) {
  fail(`could not back up ${dbFile}: ${err.message}`);
} finally {
  try { db?.close(); } catch { /* already closed */ }
}

let copy = null;
try {
  copy = new DatabaseSync(target);
  const check = copy.prepare('PRAGMA integrity_check').get();
  const verdict = check && Object.values(check)[0];
  if (verdict !== 'ok') fail(`backup failed its integrity check: ${verdict}`);
} catch (err) {
  fail(`backup cannot be opened: ${err.message}`);
} finally {
  try { copy?.close(); } catch { /* already closed */ }
}

// Prune oldest snapshots beyond --keep. Timestamped names sort chronologically.
const snapshots = readdirSync(outDir)
  .filter(name => NAME_PATTERN.test(name))
  .map(name => ({ name, path: join(outDir, name), mtime: statSync(join(outDir, name)).mtimeMs }))
  .sort((a, b) => b.name.localeCompare(a.name));

for (const old of snapshots.slice(keep)) {
  try {
    unlinkSync(old.path);
    console.log(`backup: pruned ${old.name}`);
  } catch (err) {
    console.error(`backup: could not prune ${old.name}: ${err.message}`);
  }
}

const size = statSync(target).size;
console.log(`backup: ${target} (${(size / 1024).toFixed(0)} KB, integrity ok)`);
