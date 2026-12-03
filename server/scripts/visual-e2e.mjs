/* SplitPay — screenshot regression check (no Playwright, no dependencies).
 *
 * Captures the four screens a person actually looks at, then compares each
 * PNG with the baseline in scripts/visual-baselines/ and fails when more than
 * SCREEN_TOLERANCE of the pixels changed. Runs entirely on headless Chrome's
 * DevTools protocol plus node:zlib; PNGs are decoded and encoded here.
 *
 *   cd server && npm run e2e:visual            # compare
 *   cd server && npm run e2e:visual -- --update  # accept new baselines
 *
 * A screen with no baseline fails the run rather than writing one, so a
 * renamed screen or a missing file cannot pass silently. Regenerate them on
 * the same platform that verifies them — the committed baselines are rendered
 * by the Ubuntu runner in .github/workflows/gateway.yml, using its
 * "Gateway → Run workflow → update_baselines" dispatch input. Screens are
 * frozen (no animation, no transitions, no caret) before capture so a rerun
 * is byte-stable on the same machine.
 */

import { createServer } from 'node:http';
import { createServer as createProbe } from 'node:net';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = join(HERE, '..');
const APP_ASSETS = join(SERVER_ROOT, '..', 'app', 'src', 'main', 'assets');
const BASELINES = join(HERE, 'visual-baselines');
const ADMIN_TOKEN = 'visual-e2e-token';
const UPDATE = process.argv.includes('--update');

// A changed pixel is one whose worst channel moved more than CHANNEL_TOLERANCE.
// Anything above the ratio fails; it absorbs font-hinting jitter, not a redesign.
const CHANNEL_TOLERANCE = 10;
const SCREEN_TOLERANCE = 0.02;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

// ─── static app assets ────────────────────────────────────────────

function freePort() {
  return new Promise(resolve => {
    const probe = createProbe();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function serveAssets(port) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path === '/favicon.ico') { res.writeHead(204).end(); return; }
    const rel = normalize(path === '/' ? '/index.html' : path).replace(/^([/\\])+/, '');
    if (rel.includes('..')) { res.writeHead(403).end('no'); return; }
    const file = join(APP_ASSETS, rel);
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// ─── tiny CDP client ──────────────────────────────────────────────

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    this.errors = [];
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error('CDP socket failed'));
    });
    this.ws.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.errors.push(d.exception?.description || d.text);
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        this.errors.push(msg.params.entry.text);
      }
    };
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    await this.send('Log.enable');
    await this.send('DOM.enable');
    await this.send('CSS.enable');
    // Headless Chrome inherits the host's color scheme. Pin it so a baseline
    // taken on a dark-mode desktop still compares on a light-mode CI runner.
    await this.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    });
    const { frameTree } = await this.send('Page.getFrameTree');
    this.frameId = frameTree.frame.id;
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method} timed out`));
      }, 20_000);
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result.value;
  }

  async waitFor(expression, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < deadline) {
      try {
        if (await this.eval(`!!(${expression})`)) return;
      } catch (err) { last = err.message; }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${label}${last ? ' (' + last + ')' : ''}`);
  }

  /**
   * Stop everything that could make two runs differ. The stylesheet goes in
   * through the CSS domain rather than a <style> element, so the payer page's
   * `style-src 'self'` CSP does not reject it and log a page error.
   */
  async freeze() {
    const text = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}';
    const sheet = await this.send('CSS.createStyleSheet', { frameId: this.frameId });
    await this.send('CSS.setStyleSheetText', { styleSheetId: sheet.styleSheetId, text });
    await this.eval(`(async () => {
      await document.fonts.ready;
      document.activeElement?.blur?.();
      window.scrollTo(0, 0);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);
  }

  async shot(viewport) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: !!viewport.mobile,
    });
    await this.freeze();
    const { data } = await this.send('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: false,
    });
    return Buffer.from(data, 'base64');
  }

  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

async function launchChrome(binary, port, userDataDir) {
  const child = spawn(binary, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] });

  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page = targets.find(t => t.type === 'page');
      if (page) return { child, page };
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 150));
  }
  child.kill();
  throw new Error('Chrome did not expose a debugging target');
}

// ─── PNG decode / encode (stdlib only) ────────────────────────────

function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');

  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  let interlace = 0;
  const idat = [];

  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }

  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`unsupported PNG (depth ${bitDepth}, interlace ${interlace})`);
  }
  const channels = { 2: 3, 6: 4 }[colorType];
  if (!channels) throw new Error(`unsupported PNG color type ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const bpp = channels;
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const cur = out.subarray(y * stride, (y + 1) * stride);

    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let value = line[x];

      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) {
        throw new Error(`unknown PNG filter ${filter}`);
      }
      cur[x] = value & 0xff;
    }
  }

  return { width, height, channels, data: out };
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function encodePng({ width, height, channels, data }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function comparePng(expectedBuffer, actualBuffer) {
  const expected = decodePng(expectedBuffer);
  const actual = decodePng(actualBuffer);

  if (expected.width !== actual.width || expected.height !== actual.height) {
    return {
      ok: false,
      reason: `size changed: ${expected.width}x${expected.height} → ${actual.width}x${actual.height}`,
      ratio: 1,
    };
  }

  const diff = {
    width: actual.width,
    height: actual.height,
    channels: 4,
    data: Buffer.alloc(actual.width * actual.height * 4),
  };
  let changed = 0;

  for (let i = 0, p = 0; i < actual.data.length; i += actual.channels, p += 4) {
    const de = Math.abs(actual.data[i] - expected.data[i]);
    const da = Math.abs(actual.data[i + 1] - expected.data[i + 1]);
    const db = Math.abs(actual.data[i + 2] - expected.data[i + 2]);
    const worst = Math.max(de, da, db);

    if (worst > CHANNEL_TOLERANCE) {
      changed++;
      diff.data[p] = 255;
      diff.data[p + 1] = 40;
      diff.data[p + 2] = 40;
      diff.data[p + 3] = 255;
    } else {
      // Keep the actual image faintly visible so a failed diff is readable.
      diff.data[p] = actual.data[i] >> 2;
      diff.data[p + 1] = actual.data[i + 1] >> 2;
      diff.data[p + 2] = actual.data[i + 2] >> 2;
      diff.data[p + 3] = 255;
    }
  }

  const ratio = changed / (actual.width * actual.height);
  return { ok: ratio <= SCREEN_TOLERANCE, ratio, diff };
}

// ─── fixtures ─────────────────────────────────────────────────────

async function api(base, path, { method = 'GET', key, body, admin } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'X-Merchant-Key': key } : {}),
      ...(admin ? { 'X-Admin-Token': ADMIN_TOKEN } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

const chromeBin = CHROME_CANDIDATES.find(p => existsSync(p));
if (!chromeBin) {
  console.log('SKIP: no Chrome/Edge binary found — set CHROME_PATH to run this.');
  process.exit(0);
}

const workDir = mkdtempSync(join(tmpdir(), 'splitpay-visual-e2e-'));
const appPort = await freePort();
const gatewayPort = await freePort();
const assets = await serveAssets(appPort);
const base = `http://127.0.0.1:${gatewayPort}`;
const results = [];
let exitCode = 0;
let chrome = null;
let cdp = null;

const gateway = spawn(process.execPath, ['src/index.js'], {
  cwd: SERVER_ROOT,
  env: {
    ...process.env,
    PORT: String(gatewayPort),
    HOST: '127.0.0.1',
    SPLITPAY_ADMIN_TOKEN: ADMIN_TOKEN,
    SPLITPAY_DB_FILE: join(workDir, 'gateway.sqlite'),
    SPLITPAY_WEBHOOK_INTERVAL_MS: '60000',
    SPLITPAY_SESSION_SWEEP_MS: '60000',
    SPLITPAY_RATE_LIMIT: '5000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const gatewayLogs = [];
gateway.stdout.on('data', d => gatewayLogs.push(String(d)));
gateway.stderr.on('data', d => gatewayLogs.push(String(d)));

async function capture(name, viewport, setup) {
  try {
    await setup();
    const png = await cdp.shot(viewport);
    mkdirSync(BASELINES, { recursive: true });
    const file = join(BASELINES, `${name}.png`);

    if (UPDATE) {
      writeFileSync(file, png);
      results.push({ name, ok: true, note: 'baseline updated' });
      console.log(`• ${name} — baseline updated`);
      return;
    }

    if (!existsSync(file)) {
      results.push({ name, ok: false, note: 'baseline missing' });
      exitCode = 1;
      console.log(`✖ ${name} — no baseline; run with -- --update to create it`);
      return;
    }

    const verdict = comparePng(readFileSync(file), png);
    if (verdict.ok) {
      results.push({ name, ok: true });
      console.log(`✔ ${name} — matches (${(verdict.ratio * 100).toFixed(3)}% changed)`);
      return;
    }

    const actualFile = join(BASELINES, `${name}.actual.png`);
    const diffFile = join(BASELINES, `${name}.diff.png`);
    writeFileSync(actualFile, png);
    writeFileSync(diffFile, encodePng(verdict.diff));
    results.push({ name, ok: false, note: verdict.reason || 'pixels changed' });
    exitCode = 1;
    console.log(`✖ ${name} — ${verdict.reason || `${(verdict.ratio * 100).toFixed(2)}% changed`}`);
    console.log(`   actual: ${actualFile}  diff: ${diffFile}`);
  } catch (err) {
    results.push({ name, ok: false, note: err.message });
    exitCode = 1;
    console.log(`✖ ${name} — ${err.message}`);
  }
}

try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 150));
  }

  const enrolled = await api(base, '/api/v1/merchants', {
    method: 'POST', admin: true, body: { name: 'Paper Traders' },
  });
  const key = enrolled.json.apiKey;
  await api(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key, body: { accounts: ['paper@bank', 'second@bank'] },
  });
  await api(base, '/api/v1/orders', {
    method: 'POST', key, body: { amountRupees: '4998', partCount: 3, note: 'Visual check' },
  });

  const single = await api(base, '/api/v1/orders', {
    method: 'POST', key, body: { amountRupees: '1500', partCount: 1, note: 'Receipt check' },
  });
  await api(base, `/api/v1/order/${single.json.token}/claim`, {
    method: 'POST', body: { partNo: 1, utr: '123456789012' },
  });

  const debugPort = await freePort();
  const launched = await launchChrome(chromeBin, debugPort, join(workDir, 'chrome'));
  chrome = launched.child;
  cdp = new Cdp(launched.page.webSocketDebuggerUrl);
  await cdp.connect();

  const phone = { width: 390, height: 844, mobile: true };
  const desktop = { width: 1280, height: 900, mobile: false };
  const appUrl = `http://127.0.0.1:${appPort}/index.html`;

  await capture('01-pay-plan', phone, async () => {
    await cdp.send('Page.navigate', { url: appUrl });
    await cdp.waitFor('typeof FSM !== "undefined" && typeof S !== "undefined"', 'app globals');
    await cdp.eval(`
      (() => {
        FSM.go(FSM.ST.AMOUNT);
        document.getElementById('iamt').value = '4998';
        syncChips();
        toStep3();
      })()
    `);
    await cdp.waitFor('document.querySelectorAll("#split-preview .spi").length === 3', 'plan rows');
  });

  await capture('02-receive', phone, async () => {
    await cdp.eval(`(() => { setAppMode('receive'); goTo('m1'); if (typeof gwLoadHomeTotals === 'function') gwLoadHomeTotals(); })()`);
    await cdp.waitFor('document.getElementById("scm1").classList.contains("active")', 'merchant screen');
  });

  await capture('03-console-orders', desktop, async () => {
    await cdp.send('Page.navigate', { url: `${base}/admin` });
    await cdp.waitFor('document.querySelector("#token")', 'login form');
    await cdp.eval(`document.getElementById('token').value = ${JSON.stringify(ADMIN_TOKEN)}; document.querySelector('form').submit();`);
    await cdp.waitFor('location.pathname === "/admin" && document.body.innerText.includes("Today")', 'dashboard');
    await cdp.send('Page.navigate', { url: `${base}/admin/orders` });
    await cdp.waitFor('document.body.innerText.includes("Paper Traders")', 'orders table');
  });

  await capture('04-payer-receipt', phone, async () => {
    await cdp.send('Page.navigate', { url: `${base}/o/${single.json.token}` });
    await cdp.waitFor('document.getElementById("receipt")', 'payer receipt');
    await cdp.waitFor('document.body.innerText.includes("Paper Traders")', 'receipt merchant');
  });

  const pageErrors = cdp.errors.filter(e => !/favicon|vibrate/i.test(e));
  if (pageErrors.length) {
    exitCode = 1;
    console.log('\npage errors:\n' + pageErrors.join('\n'));
  }

  const passed = results.filter(r => r.ok).length;
  console.log(`\n${passed}/${results.length} screens matched.`);
  if (exitCode) console.log('Baselines: scripts/visual-baselines/ (rerun with -- --update to accept, on the same platform).');
} catch (err) {
  exitCode = 1;
  console.log(`\nStopped: ${err.message}`);
  if (gatewayLogs.length) console.log('\n--- gateway log ---\n' + gatewayLogs.join('').trim());
} finally {
  cdp?.close();
  chrome?.kill();
  gateway.kill();
  assets.close();
  setTimeout(() => {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* windows locks */ }
  }, 500).unref();
  process.exit(exitCode);
}
