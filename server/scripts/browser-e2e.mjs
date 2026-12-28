/* SplitPay — real-browser end-to-end check.
 *
 * Serves the app's WebView assets over HTTP, drives them in headless Chrome
 * through the DevTools protocol (no Playwright, no dependencies), and does the
 * same for the gateway console: login, order detail, statement preview.
 *
 *   cd server && npm run e2e:browser
 *
 * Skips (exit 0) when no Chrome/Edge binary can be found. Exits non-zero on
 * the first failed check, and prints every console error the pages produced.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createProbe } from 'node:net';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = join(HERE, '..');
const APP_ASSETS = join(SERVER_ROOT, '..', 'app', 'src', 'main', 'assets');
const ADMIN_TOKEN = 'browser-e2e-token';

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

const checks = [];
const pageErrors = [];

async function step(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true });
    console.log(`✔ ${name}${detail ? ' — ' + detail : ''}`);
    return detail;
  } catch (err) {
    checks.push({ name, ok: false });
    console.log(`✖ ${name} — ${err.message}`);
    throw err;
  }
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = createProbe();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

function serveAssets(port) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    const rel = normalize(path === '/' ? '/index.html' : path).replace(/^([/\\])+/, '');
    if (rel.includes('..')) {
      res.writeHead(403).end('no');
      return;
    }
    const file = ['js/bank/statement-parser.js', 'js/bank/money.js'].includes(rel)
      ? join(SERVER_ROOT, 'src', rel.slice(8)) : join(APP_ASSETS, rel);
    if (!existsSync(file) || !statSync(file).isFile()) {
      console.log(`   (404 ${path})`);
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  return new Promise(resolve => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

// ─── tiny CDP client ──────────────────────────────────────────────

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    this.events = [];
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
      this.events.push(msg);
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        pageErrors.push(d.exception?.description || d.text);
      }
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        pageErrors.push(msg.params.entry.text);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        pageErrors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
      }
    };
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    await this.send('Log.enable');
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
      expression,
      returnByValue: true,
      awaitPromise: true,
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
      } catch (err) {
        last = err.message;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${label}${last ? ' (' + last + ')' : ''}`);
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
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

// ─── console fixtures ─────────────────────────────────────────────

async function api(base, path, { method = 'GET', key, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'X-Merchant-Key': key } : {}),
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

const workDir = mkdtempSync(join(tmpdir(), 'splitpay-browser-e2e-'));
const appPort = await freePort();
const gatewayPort = await freePort();
const assets = await serveAssets(appPort);
const base = `http://127.0.0.1:${gatewayPort}`;

const gateway = spawn(process.execPath, ['src/index.js'], {
  cwd: SERVER_ROOT,
  env: {
    ...process.env,
    PORT: String(gatewayPort),
    HOST: '127.0.0.1',
    SPLITPAY_ADMIN_TOKEN: ADMIN_TOKEN,
    SPLITPAY_DB_FILE: join(workDir, 'gateway.sqlite'),
    SPLITPAY_WEBHOOK_INTERVAL_MS: '60000',
    SPLITPAY_RATE_LIMIT: '5000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const gatewayLogs = [];
gateway.stdout.on('data', d => gatewayLogs.push(String(d)));
gateway.stderr.on('data', d => gatewayLogs.push(String(d)));

let chrome = null;
let cdp = null;
let exitCode = 0;

try {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(base + '/healthz')).ok) break;
    } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 150));
  }

  // Seed one merchant + order so the console has something real to show.
  const enrolledRes = await fetch(base + '/api/v1/merchants', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Token': ADMIN_TOKEN },
    body: JSON.stringify({ name: 'Browser Traders' }),
  });
  const merchant = await enrolledRes.json();
  await api(base, '/api/v1/merchant/accounts', {
    method: 'PUT', key: merchant.apiKey, body: { accounts: ['browser@bank'] },
  });
  const order = await api(base, '/api/v1/orders', {
    method: 'POST', key: merchant.apiKey,
    body: { amountRupees: '1500', partCount: '1', note: 'Browser E2E' },
  });
  const group = await api(base, '/api/v1/group-bills', {
    method: 'POST', key: merchant.apiKey,
    body: {
      amountRupees: '1200', note: 'Browser group',
      participants: [{ name: 'Asha', shareRupees: '700' }, { name: 'Ravi', shareRupees: '500' }],
    },
  });

  const debugPort = await freePort();
  const launched = await launchChrome(chromeBin, debugPort, join(workDir, 'chrome'));
  chrome = launched.child;
  cdp = new Cdp(launched.page.webSocketDebuggerUrl);
  await cdp.connect();

  await step('the app boots in a browser with no page errors', async () => {
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${appPort}/index.html` });
    await cdp.waitFor('document.readyState === "complete"', 'app load');
    // The app declares its globals as top-level const/function in classic
    // scripts, so they are lexical globals rather than window properties.
    await cdp.waitFor(
      'typeof FSM !== "undefined" && typeof S !== "undefined" && typeof toStep3 === "function" && typeof Gateway !== "undefined"',
      'app globals',
    );
    assert.equal(await cdp.eval('typeof Gateway.available === "function" && Gateway.available()'), false,
      'no native bridge in a browser');
    return 'globals ready';
  });

  await step('a 4998 split renders three 1666 parts', async () => {
    await cdp.eval('FSM.go(FSM.ST.AMOUNT)');
    await cdp.eval(`
      (() => {
        document.getElementById('iamt').value = '4998';
        syncChips();
        toStep3();
      })()
    `);
    const state = await cdp.eval('({ state: FSM.state, splits: S.splits.slice(), total: S.total })');
    assert.equal(state.total, 4998);
    assert.deepEqual(state.splits, [1666, 1666, 1666]);
    const visible = await cdp.eval('document.getElementById("sc3").classList.contains("active")');
    assert.equal(visible, true, 'the plan screen is on');

    // Parts paint inside a requestAnimationFrame, and the amounts are input
    // values, so read the inputs rather than innerText.
    await cdp.waitFor('document.querySelectorAll("#split-preview .spi").length === 3', 'part rows');
    const parts = await cdp.eval(`Array.from(document.querySelectorAll('#split-preview .spi input')).map(i => i.value)`);
    assert.deepEqual(parts, ['1666', '1666', '1666']);
    const summary = await cdp.eval('document.getElementById("sum-check").innerText');
    assert.match(summary, /₹4,998 via 3 parts/);
    return 'plan painted';
  });

  await step('the merchant home counts today from the phone\'s own order book', async () => {
    const home = await cdp.eval(`(async () => {
      await gwLoadHomeTotals(true);
      return {
        fn: typeof gwLoadHomeTotals,
        host: Gateway.hostMode(),
        claimed: document.getElementById('mh-claimed').textContent,
        observed: document.getElementById('mh-observed').textContent,
        reconciled: document.getElementById('mh-reconciled').textContent,
        note: document.getElementById('mh-refreshed').textContent,
        card: getComputedStyle(document.getElementById('gw-order-card')).display,
        m1: !!document.getElementById('scm1'),
      };
    })()`);
    assert.equal(home.m1, true);
    assert.equal(home.fn, 'function');
    assert.equal(home.host, 'local', 'a fresh install hosts on this phone');
    assert.equal(home.claimed, '₹0');
    assert.equal(home.observed, '₹0');
    assert.match(home.note, /updated/);
    assert.notEqual(home.card, 'none', 'a request can be created with no server');
    return 'local order host wired';
  });

  await step('first-time setup preserves a request and returning merchants see saved accounts', async () => {
    const setup = await cdp.eval(`(async () => {
      setAppMode('receive');
      const el = id => document.getElementById(id);
      const profile = el('merchant-profile');
      const firstVisit = profile.open;
      profile.open = false;
      setValue('gw-amt', '4500');
      await gwCreateOrder();
      const prompted = profile.open && document.activeElement === el('m-vpa');
      setValue('m-vpa', 'browser@bank');
      merchantAdd();
      merchantFinish();
      merchantInit();
      return { firstVisit, prompted, amount: el('gw-amt').value, collapsed: !profile.open,
        account: el('profile-count').textContent, qrVisible: el('business-qr').style.display !== 'none' };
    })()`);
    assert.deepEqual(setup, { firstVisit: true, prompted: true, amount: '4500', collapsed: true,
      account: 'browser@bank', qrVisible: true });
  });

  await step('a request created on the phone hands its plan to a payer offline', async () => {
    const flow = await cdp.eval(`(async () => {
      Storage.merchant = { name: 'Browser Traders', accounts: ['browser@bank', 'second@bank'] };
      merchantInit();
      setValue('gw-amt', '4500');
      setValue('gw-note', 'Local order');
      await gwCreateOrder();
      const order = Gateway.merchantOrder();

      // What a payer's phone does with the scanned code: no network at all.
      const scanned = UpiQr.parse(order.orderUri);
      Gateway.attachLocalOrder(scanned.localOrder, scanned);
      return {
        status: order.status,
        parts: order.parts.length,
        tag: document.getElementById('gw-order-tag').textContent,
        splits: S.splits.slice(),
        assign: S.assign.slice(),
        payerTotal: S.total,
        planId: S.order && S.order.id,
        planParts: document.querySelectorAll('#gq-parts .macct').length,
        scannedParts: scanned.localOrder.parts.length,
      };
    })()`);
    assert.equal(flow.tag, 'this phone');
    assert.equal(flow.status, 'CREATED');
    assert.equal(flow.parts, 3);
    assert.equal(flow.planParts, 3);
    assert.deepEqual(flow.splits, [1500, 1500, 1500]);
    assert.equal(flow.payerTotal, 4500);
    assert.match(flow.planId, /^LO-[A-Z0-9]{4,12}$/);
    assert.equal(flow.scannedParts, 3, 'the QR carried the whole plan');
    assert.deepEqual(flow.assign, [0, 1, 0], 'accounts survive the QR');
    return 'local plan round-trip';
  });

  await step('a large gallery photo decodes the same order and refresh reuses its QR', async () => {
    const result = await cdp.eval(`(async () => {
      const qr = document.getElementById('gq-canvas');
      const expected = Gateway.merchantOrder().orderUri;
      const originalPaint = _mPaintQr;
      let repaints = 0;
      try {
        _mPaintQr = (...args) => { repaints++; originalPaint(...args); };
        Gateway.renderMerchantOrder();
      } finally { _mPaintQr = originalPaint; }
      const photo = document.createElement('canvas');
      photo.width = 3200;
      photo.height = 2400;
      const ctx = photo.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 3200, 2400);
      ctx.drawImage(qr, 600, 200, 2000, 2000);
      const file = await new Promise(resolve => photo.toBlob(resolve));
      const originalScan = handleScan;
      const originalDecode = jsQR;
      let dimensions;
      try {
        jsQR = (pixels, w, h) => { dimensions = [w, h]; return originalDecode(pixels, w, h); };
        const scanned = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('gallery decode timed out')), 8000);
          handleScan = data => { clearTimeout(timeout); resolve(data); };
          scanUpload({ files: [file], value: '' });
        });
        return { matches: scanned === expected, dimensions, repaints };
      } finally { handleScan = originalScan; jsQR = originalDecode; }
    })()`);
    assert.deepEqual(result, { matches: true, dimensions: [1600, 1200], repaints: 0 });
  });

  await step('a private QR image carries the exact request and equal credits remain unassigned', async () => {
    const result = await cdp.eval(`(async () => {
      const order = Gateway.merchantOrder();
      let png = '';
      const bridge = window.AndroidBridge;
      try {
        window.AndroidBridge = { shareImage: data => { png = data; } };
        document.querySelector('#gq-send button').click();
        Gateway.observedCredit(1500, '123456789012');
        await Promise.resolve();
        return {
          image: !!png && 'data:image/png;base64,' + png === document.getElementById('gq-canvas').toDataURL(),
          pending: LocalHost.get(order.id).parts.every(p => p.status === 'PENDING'),
        };
      } finally { window.AndroidBridge = bridge; }
    })()`);
    assert.deepEqual(result, { image: true, pending: true });
  });

  await step('the phone-hosted order runs its own slot and reports a part', async () => {
    const local = await cdp.eval(`(async () => {
      gwOpenOrders();
      await gwLoadOrders();
      const row = document.querySelector('#ol-list .ord-row');
      row.click();
      const id = Gateway.merchantOrder().id;

      await gwStartSlot(1);
      const active = document.querySelector('#gq-slots .slot-row .macct-tag').textContent;
      await gwSlotPaid(1);
      await gwMarkPaid(1);

      const fresh = LocalHost.get(id);
      return {
        id,
        active,
        qrHidden: document.getElementById('gq-send').hidden && !document.getElementById('gq-canvas').width,
        status1: fresh.parts[0].status,
        reported: fresh.observedPaise,
        reconciled: fresh.reconciledPaise,
        slots: document.querySelectorAll('#gq-slots .slot-row').length,
      };
    })()`);
    assert.match(local.active, /Active/);
    assert.equal(local.qrHidden, true);
    assert.equal(local.status1, 'OBSERVED');
    assert.equal(local.reported, 150000);
    assert.equal(local.reconciled, 0, 'an alert never reconciles');
    assert.equal(local.slots, 3);
    return 'local slots + report';
  });

  await step('Wi-Fi sharing starts on an open request and shares only its order link', async () => {
    const result = await cdp.eval(`(async () => {
      let running = false, shared = '', copied = '', revoked = '';
      const status = () => JSON.stringify({ running, url: running ? 'http://192.168.1.4:8787' : '' });
      window.SplitPayHost = {
        hostStatus: status,
        hostStart() { running = true; return status(); },
        hostStop() { running = false; return status(); },
        hostShareOrder: id => JSON.stringify({ token: 'test-' + id }),
        hostEvents: () => '[]',
        hostCancelOrder(id) { revoked = id; },
      };
      window.AndroidBridge = {
        shareText(text) { shared = text; },
        copyToClipboard(text) { copied = text; },
      };
      const el = id => document.getElementById(id);
      const original = Gateway.merchantOrder();
      LanHost.renderHostCard();
      Gateway.renderMerchantOrder();
      const startVisible = el('gq-host-start').style.display !== 'none';
      await gwStartSharing();
      el('gq-host-url').click();
      el('gq-host-copy').click();
      const other = await Gateway.createOrder(4000, 'Another order');
      Gateway.applyHostEvents([{type: 'claim', orderId: other.id, partNo: 2}]);
      const statusOther = LocalHost.get(other.id).parts[1].status;
      const statusOpen = LocalHost.get(original.id).parts[1].status;
      await Gateway.cancelOrder(other.id);
      LanHost.stop();
      Gateway.renderMerchantOrder();
      const stopped = el('gq-host-link').style.display === 'none' && !running;
      delete window.AndroidBridge;
      delete window.SplitPayHost;
      LanHost.renderHostCard();
      Gateway.renderMerchantOrder();
      return { startVisible, shared, copied, id: original.id, revoked, otherId: other.id, statusOther, statusOpen, stopped };
    })()`);
    assert.ok(result.startVisible);
    assert.equal(result.copied, 'http://192.168.1.4:8787/o/test-' + result.id);
    assert.ok(result.shared.includes(result.copied));
    assert.equal(result.statusOther, 'OBSERVED');
    assert.equal(result.statusOpen, 'PENDING');
    assert.equal(result.revoked, result.otherId);
    assert.ok(result.stopped);
  });

  await step('a cancelled request no longer displays a payable QR or report controls', async () => {
    const closed = await cdp.eval(`(async () => {
      await Gateway.cancelOrder(Gateway.merchantOrder().id);
      await gwRefresh();
      const hidden = id => getComputedStyle(document.getElementById(id)).display === 'none';
      return Gateway.merchantOrder().status === 'CANCELLED' &&
        ['gq-code', 'gq-management', 'gq-cancel', 'gq-host-start', 'gq-host-link'].every(hidden) &&
        !document.querySelector('#gq-parts button');
    })()`);
    assert.equal(closed, true);
  });

  await step('the statement-import controls exist in the merchant sheet', async () => {
    const controls = await cdp.eval(`({
      fn: typeof gwPreviewStatement,
      edit: typeof gwStatementEdited,
      file: !!document.getElementById('gq-csv'),
      preview: !!document.getElementById('gq-preview'),
      commit: !!document.getElementById('gq-commit-btn'),
      oninput: document.getElementById('gq-reconcile').getAttribute('oninput'),
    })`);
    assert.equal(controls.fn, 'function');
    assert.equal(controls.edit, 'function');
    assert.equal(controls.file, true);
    assert.equal(controls.preview, true);
    assert.equal(controls.commit, true);
    assert.equal(controls.oninput, 'gwStatementEdited()');
    return 'file picker + preview wired';
  });

  await step('offline statement review, edits, UTR search and Wi-Fi replay', async () => {
    const replay = await cdp.eval(`(async () => {
      gwNewOrder();
      setValue('gw-amt', '500');
      setValue('gw-note', 'Invoice 508');
      await gwCreateOrder();
      const id = Gateway.merchantOrder().id;
      const event = { eventId:'report', type:'claim', orderId:id, amountPaise:50000,
        partNo:1, utr:'123456789012' };
      let ack = [];
      window.SplitPayHost = {
        hostStatus: () => '{"running":false}', hostEvents: () => JSON.stringify([event]),
        hostAckEvents: ids => ack.push(...JSON.parse(ids)),
      };
      const proto = Object.getPrototypeOf(localStorage);
      const write = proto.setItem;
      proto.setItem = () => { throw new Error('Storage full'); };
      try { LanHost.pollOnce(); } finally { proto.setItem = write; }
      const failed = ack.length === 0 && LocalHost.get(id).parts[0].status === 'PENDING';
      LanHost.pollOnce();
      LanHost.pollOnce();
      delete window.SplitPayHost;
      const transfer = new DataTransfer();
      transfer.items.add(new File(['Amount,Dr/Cr,UTR\\n500,Dr,123456789013\\n500,Cr,123456789012'],
        'bank.csv', {type:'text/csv'}));
      const input = document.getElementById('gq-csv');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change'));
      return { failed, ack, status:LocalHost.get(id).parts[0].status };
    })()`);
    assert.deepEqual(replay, { failed:true, ack:['report','report'], status:'OBSERVED' });
    await cdp.waitFor('!document.getElementById("gq-commit-btn").disabled', 'local statement preview');
    const result = await cdp.eval(`(async () => {
      const el = id => document.getElementById(id);
      const summary = el('gq-preview-summary').textContent;
      const before = Gateway.merchantOrder().reconciledPaise;
      el('gq-reconcile').value = '500 123456789012';
      el('gq-reconcile').dispatchEvent(new Event('input'));
      const reset = el('gq-commit-btn').disabled;
      await gwPreviewStatement();
      await gwCommitStatement();
      await gwLoadOrders();
      el('ol-query').value = '123456789012';
      el('ol-query').dispatchEvent(new Event('input'));
      const found = el('ol-list').innerText.includes('Invoice 508');
      el('ol-filter').value = 'review';
      el('ol-filter').dispatchEvent(new Event('change'));
      return {summary,before,reset,found,after:Gateway.merchantOrder().reconciledPaise,
        excluded:!el('ol-list').querySelector('.ord-row')};
    })()`);
    assert.match(result.summary, /1 will match.*1 skipped/);
    assert.equal(result.before, 0);
    assert.ok(result.reset && result.found && result.excluded, JSON.stringify(result));
    assert.equal(result.after, 50000);
  });

  await step('the in-app guide documents how to use payment slots', async () => {
    const guide = await cdp.eval(`(() => {
      openAbout();
      aboutTab('how');
      const text = document.getElementById('ap-how').innerText;
      closeAbout();
      return text;
    })()`);
    assert.match(guide, /Payment slots/);
    assert.match(guide, /hosted on this phone by default/);
    assert.match(guide, /Queued behind the active slot/);
    assert.match(guide, /5-minute clock/);
    assert.match(guide, /only matching\s+a bank statement marks a part/i);
    return 'guide present';
  });

  await step('the live order screen paints slots with a ticking countdown', async () => {
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${appPort}/index.html` });
    await cdp.waitFor('typeof Gateway !== "undefined"', 'app globals');

    // A fake native bridge, so connected mode works without HTTPS. The
    // gateway's own session routes are covered by the live end-to-end suite.
    await cdp.eval(`(() => {
      const token = 'a'.repeat(32);
      const order = {
        id: 'ord_0123456789abcdef', token, status: 'CREATED', amountPaise: 499800,
        amount: '4998.00', note: 'Slots', merchant: { id: 'abcdefabcdef', name: 'Browser Traders' },
        primaryAccount: 'browser@bank', accounts: ['browser@bank'],
        orderUri: 'upi://pay?pa=browser@bank&pn=Browser%20Traders&cu=INR&spl=' + token,
        parts: [
          { partNo: 1, amountPaise: 249900, amount: '2499.00', accountVpa: 'browser@bank', status: 'PENDING' },
          { partNo: 2, amountPaise: 249900, amount: '2499.00', accountVpa: 'browser@bank', status: 'PENDING' },
        ],
        observedAmount: '0.00', reconciledAmount: '0.00',
      };
      const sessions = [{
        id: 'ses_11111111-1111-1111-1111-111111111111', orderId: order.id, partNo: 1,
        accountVpa: 'browser@bank', amountPaise: 249900, amount: '2499.00', status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 300000).toISOString(), processingExpiresAt: null,
      }];
      window.SplitPayGateway = {
        gatewayConfig: () => JSON.stringify({
          url: 'https://gw.example.com', merchantId: 'abcdefabcdef', connected: true,
        }),
        gatewayFetchOrder: id => setTimeout(() =>
          window.onGatewayResult(id, true, 200, JSON.stringify(order)), 0),
        gatewayListSessions: id => setTimeout(() =>
          window.onGatewayResult(id, true, 200, JSON.stringify({ sessions })), 0),
      };
      Gateway.loadConfig();
      Gateway.renderOrderList([order]);
      Gateway.gwOpenOrder(order.id);
      return true;
    })()`);

    await cdp.waitFor('document.querySelectorAll("#gq-slots .slot-row").length === 2', 'slot rows');
    const before = await cdp.eval(`({
      onScreen: document.getElementById('scm3').classList.contains('active'),
      count: document.getElementById('gq-slot-count').textContent,
      active: document.querySelector('#gq-slots .slot-clock').textContent,
      start: document.getElementById('gq-slots').innerHTML.includes('gwStartSlot(2)'),
    })`);
    assert.equal(before.onScreen, true, 'the live order screen is on');
    assert.equal(before.count, '1 open');
    assert.match(before.active, /^[0-9]:[0-9]{2} left$/);
    assert.equal(before.start, true, 'the part without a session offers a start button');

    // The clock is painted by a 1-second ticker; it must actually move.
    await new Promise(r => setTimeout(r, 1200));
    const after = await cdp.eval('document.querySelector("#gq-slots .slot-clock").textContent');
    assert.notEqual(after, before.active, 'the countdown ticks');
    return 'slots + countdown';
  });

  await step('the console login page loads and accepts the token', async () => {
    await cdp.send('Page.navigate', { url: `${base}/admin` });
    await cdp.waitFor('document.querySelector("#token")', 'login form');
    await cdp.eval('document.getElementById("token").value = ' + JSON.stringify(ADMIN_TOKEN) + '; document.querySelector("form").submit();');
    await cdp.waitFor('location.pathname === "/admin" && document.body.innerText.includes("Today")', 'dashboard');
    return 'signed in';
  });

  await step('the orders page lists the seeded order and opens it', async () => {
    await cdp.send('Page.navigate', { url: `${base}/admin/orders` });
    await cdp.waitFor('document.body.innerText.includes("Browser Traders")', 'orders table');
    await cdp.eval(`document.querySelector('a[href="/admin/orders/${order.json.id}"]').click()`);
    await cdp.waitFor('document.body.innerText.includes("Timeline")', 'order detail');
    const text = await cdp.eval('document.body.innerText');
    assert.match(text, /₹1500\.00/);
    assert.match(text, /Browser E2E/);
    return 'detail rendered';
  });

  await step('the group bills page lists and opens the seeded group', async () => {
    await cdp.send('Page.navigate', { url: `${base}/admin/groups` });
    await cdp.waitFor(`!!document.querySelector('a[href="/admin/groups/${group.json.id}"]')`, 'group list');
    const listText = await cdp.eval('document.body.innerText');
    assert.match(listText, /New group bill/);
    assert.match(listText, /₹1200\.00/);
    await cdp.eval(`document.querySelector('a[href="/admin/groups/${group.json.id}"]').click()`);
    await cdp.waitFor('document.body.innerText.includes("Participants")', 'group detail');
    const detail = await cdp.eval(`({
      text: document.body.innerText,
      links: Array.from(document.querySelectorAll('a[href^="/o/"]')).length,
    })`);
    assert.match(detail.text, /Asha/);
    assert.match(detail.text, /Ravi/);
    assert.match(detail.text, /₹700\.00/);
    assert.match(detail.text, /₹500\.00/);
    assert.equal(detail.links, 2, 'one private payer link per participant');
    return 'participants + private links rendered';
  });

  await step('the daily-close report renders totals and a CSV link', async () => {
    await cdp.send('Page.navigate', { url: `${base}/admin/reports` });
    await cdp.waitFor('document.body.innerText.includes("Daily close")', 'reports page');
    await cdp.waitFor('document.body.innerText.includes("By merchant")', 'report totals');
    const report = await cdp.eval(`({
      text: document.body.innerText,
      csv: !!document.querySelector('a[href^="/admin/reports.csv"]'),
    })`);
    assert.equal(report.csv, true, 'part-level CSV link is present');
    assert.match(report.text, /Browser Traders/);
    assert.match(report.text, /est\. MDR avoided/i);
    assert.match(report.text, /₹2700\.00/);
    return 'totals + CSV link rendered';
  });

  await step('a statement previews in the console UI', async () => {
    const groupCheck = await api(base, `/api/v1/group-bills/${group.json.id}`, { key: merchant.apiKey });
    assert.equal(groupCheck.status, 200, 'the seeded group still reads back');
    await cdp.send('Page.navigate', { url: `${base}/admin/statements?order=${order.json.id}` });
    await cdp.waitFor('document.getElementById("statement-text")', 'statement form');
    await cdp.eval(`
      (() => {
        const form = document.querySelector('form[action="/admin/statements"]');
        document.getElementById('statement-text').value =
          'Date,Narration,Deposit Amt\\n01/10/2026,"UPI/123456789012/BROWSER, TRADERS",1500';
        form.querySelector('button[value="preview"]').click();
      })()
    `);
    await cdp.waitFor('document.body.innerText.includes("will match")', 'preview page');
    const text = await cdp.eval('document.body.innerText');
    assert.match(text, /1 will match/);
    assert.match(text, /Will reconcile part 1/);
    return 'preview rendered';
  });

  await step('no page produced a JavaScript error', async () => {
    // Headless Chrome refuses navigator.vibrate without a user gesture; the
    // app's haptic() call is otherwise harmless.
    const unexpected = pageErrors.filter(e => !/favicon|vibrate/i.test(e));
    assert.deepEqual(unexpected, [], 'console errors: ' + unexpected.join(' | '));
    return 'clean console';
  });

  console.log(`\n${checks.filter(c => c.ok).length}/${checks.length} browser checks passed.`);
} catch (err) {
  exitCode = 1;
  console.log(`\nStopped after ${checks.filter(c => c.ok).length} passing check(s): ${err.message}`);
  if (pageErrors.length) console.log('\n--- page errors ---\n' + pageErrors.join('\n'));
  if (gatewayLogs.length) console.log('\n--- gateway log ---\n' + gatewayLogs.join('').trim());
} finally {
  cdp?.close();
  chrome?.kill();
  gateway.kill();
  assets.close();
  await new Promise(r => setTimeout(r, 200));
  try { rmSync(workDir, { recursive: true, force: true }); } catch { /* windows lock */ }
}

process.exit(exitCode);
