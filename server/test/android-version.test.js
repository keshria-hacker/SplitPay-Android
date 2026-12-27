import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Android version matches both About labels and README build code', () => {
  const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
  const gradle = read('app/build.gradle.kts');
  const version = gradle.match(/^\s*versionName\s*=\s*"(\d+\.\d+\.\d+)"/m)?.[1];
  const code = gradle.match(/^\s*versionCode\s*=\s*(\d+)/m)?.[1];
  assert.ok(version && code);
  const labels = read('app/src/main/assets/index.html').matchAll(/>Version ([\d.]+) ·/g);
  assert.deepEqual(Array.from(labels, match => match[1]), [version, version]);
  assert.ok(read('README.md').includes(`| App version | ${version} (versionCode ${code}) |`));
});
