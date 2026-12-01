/* Documentation contracts.
 *
 * Two docs are load-bearing for operators and integrators, so they are tested
 * rather than trusted:
 *
 *   .env.example  — every SPLITPAY_/PORT/HOST variable src/ reads must be listed
 *   openapi.yaml  — every documented path+method must answer with one of its
 *                   documented status codes on the real app, and every $ref
 *                   must resolve
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGatewayApp } from '../src/app.js';
import { openDatabase } from '../src/db.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function listSources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listSources(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

test('every environment variable the server reads is in .env.example', () => {
  const template = readFileSync(join(root, '.env.example'), 'utf8');
  const documented = new Set(
    [...template.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(m => m[1]),
  );

  const used = new Set();
  for (const file of listSources(join(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) used.add(match[1]);
  }

  const missing = [...used].filter(name => !documented.has(name)).sort();
  assert.deepEqual(missing, [], `add these to .env.example: ${missing.join(', ')}`);
});

test('every $ref in openapi.yaml resolves', () => {
  const spec = readFileSync(join(root, 'openapi.yaml'), 'utf8');
  assert.match(spec, /^openapi: 3\.\d+\.\d+$/m);

  const refs = [...spec.matchAll(/\$ref: '#\/components\/([a-zA-Z]+)\/([A-Za-z0-9_]+)'/g)];
  assert.ok(refs.length > 10, 'the spec should actually use components');

  for (const [, section, name] of refs) {
    const sectionStart = spec.indexOf(`  ${section}:`);
    assert.ok(sectionStart >= 0, `components.${section} is missing`);
    const body = spec.slice(sectionStart);
    const defined = new RegExp(`^    ${name}:$`, 'm').test(body);
    assert.ok(defined, `#/components/${section}/${name} does not resolve`);
  }
});

/** Minimal reader for the spec's consistent indentation. */
function operations(spec) {
  const ops = [];
  let path = null;
  let current = null;
  let inResponses = false;

  for (const line of spec.split(/\r?\n/)) {
    const pathMatch = /^  (\/\S+):$/.exec(line);
    if (pathMatch) {
      path = pathMatch[1];
      current = null;
      continue;
    }

    const methodMatch = /^    (get|post|put|delete|patch):$/.exec(line);
    if (methodMatch && path) {
      current = { path, method: methodMatch[1].toUpperCase(), codes: [] };
      ops.push(current);
      inResponses = false;
      continue;
    }

    if (!current) continue;

    if (/^      responses:$/.test(line)) { inResponses = true; continue; }
    if (/^      [a-zA-Z]+:$/.test(line)) inResponses = false;

    const codeMatch = /^        '(\d{3})':$/.exec(line);
    if (inResponses && codeMatch) current.codes.push(Number(codeMatch[1]));
  }

  return ops;
}

test('every documented route answers with a documented status on the real app', async t => {
  const spec = readFileSync(join(root, 'openapi.yaml'), 'utf8');
  const ops = operations(spec);
  assert.ok(ops.length >= 13, `expected the full API, parsed ${ops.length} operations`);

  const db = openDatabase(':memory:');
  const server = createServer(createGatewayApp({ db, adminToken: 'docs-token', rateLimit: 10_000 }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch { /* already closed */ }
  });

  for (const op of ops) {
    const url = op.path
      .replace('{orderId}', 'ord_0000000000000000')
      .replace('{sessionId}', 'ses_00000000-0000-0000-0000-000000000000')
      .replace('{token}', '0'.repeat(32));

    let status;
    try {
      status = (await fetch(base + url, { method: op.method })).status;
    } catch (err) {
      assert.fail(`${op.method} ${op.path} could not be reached: ${err.message}`);
    }

    assert.ok(
      op.codes.includes(status),
      `${op.method} ${op.path} answered ${status}; openapi.yaml documents ${op.codes.join(', ')}`,
    );
  }
});
