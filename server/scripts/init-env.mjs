#!/usr/bin/env node
/* Create server/.env once, with a strong random admin token.
 *
 *   npm run setup
 *
 * Does nothing when .env already exists (never overwrites a live secret).
 * `npm start` loads .env automatically through Node's --env-file-if-exists.
 * Use `--out <path>` in scripts/tests to write somewhere else.
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function outputPath(argv) {
  const index = argv.indexOf('--out');
  if (index >= 0 && argv[index + 1]) return resolve(argv[index + 1]);
  return join(serverRoot, '.env');
}

const out = outputPath(process.argv.slice(2));

if (existsSync(out)) {
  console.log(`[setup] ${out} already exists — left unchanged.`);
  console.log('[setup] Start the gateway with: npm start');
  process.exit(0);
}

const templatePath = join(serverRoot, '.env.example');
const template = readFileSync(templatePath, 'utf8');
const token = randomBytes(32).toString('hex');
const placeholder = /^SPLITPAY_ADMIN_TOKEN=.*$/m;
if (!placeholder.test(template)) {
  console.error('[setup] .env.example has no SPLITPAY_ADMIN_TOKEN line.');
  process.exit(1);
}
const content = template.replace(placeholder, `SPLITPAY_ADMIN_TOKEN=${token}`);

try {
  // `wx` refuses to overwrite if another setup raced us.
  writeFileSync(out, content, { encoding: 'utf8', flag: 'wx' });
} catch (err) {
  if (err && err.code === 'EEXIST') {
    console.log(`[setup] ${out} already exists — left unchanged.`);
    process.exit(0);
  }
  throw err;
}

try { chmodSync(out, 0o600); } catch { /* Windows / filesystems without POSIX modes */ }

console.log(`[setup] created ${out} with a new 256-bit SPLITPAY_ADMIN_TOKEN.`);
console.log(`[setup] admin token (keep it private): ${token}`);
console.log('[setup] next: npm start');
console.log('[setup] open http://localhost:8080/admin and sign in with that token.');
console.log('[setup] The token is saved only in .env; it is not shown again by this script.');
