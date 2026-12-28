import test from 'node:test';
import vm from 'node:vm';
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

test('README and Update open the same APK without a release lookup', () => {
  const url = 'https://github.com/keshria-hacker/SplitPay-Android/releases/latest/download/SplitPay.apk';
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../../app/src/main/assets/index.html', import.meta.url), 'utf8');
  assert.ok(readme.split('## Receive your first payment request')[0].includes('](' + url + ')'));
  const link = page.match(/<a [^>]*id="update-download-btn"[^>]*>/)?.[0];
  assert.ok(link?.includes('href="' + url + '"'));
  assert.doesNotMatch(link, /hidden|display:\s*none/);
});

test('a standalone beta never offers the original package as an update', () => {
  const js = readFileSync(new URL('../../app/src/main/assets/js/about.js', import.meta.url), 'utf8');
  for (const beta of [true, false]) {
    const nodes = {};
    const document = { getElementById: id => nodes[id] ??= { style: {}, addEventListener() {} } };
    const link = document.getElementById('update-download-btn');
    link.href = '/releases/latest/download/SplitPay.apk';
    const window = { AndroidBridge: { isStandaloneBeta: () => beta } };
    vm.runInNewContext(js, { document, window });
    if (beta) {
      assert.equal(link.href, 'https://github.com/keshria-hacker/SplitPay-Android/releases');
      assert.equal(nodes['check-update-btn'].style.display, 'none');
      assert.match(nodes['update-status'].textContent, /SplitPay-Beta\.apk/);
    } else {
      assert.equal(link.href, '/releases/latest/download/SplitPay.apk');
    }
  }
});
