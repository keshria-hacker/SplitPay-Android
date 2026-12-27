/* ═══════════════════════════════════════════════════════════════════
   SplitPay — host.js   (loaded after gateway.js, before settings.js)

   The merchant's "Host on this phone" switch. When it is on, the app
   runs a small HTTP server on the phone's Wi-Fi address, and every
   local order gets a LAN link (`http://<ip>:<port>/o/<token>`) that a
   payer on the same Wi-Fi can open in any browser — no app needed.

   This file is the JS half only:
     • asks the native service to start / stop / report
     • registers an order's parts with the host so the page can show them
     • polls the host for payer claims and events (reports are alerts)
     • refreshes the page's link and the Settings status line

   The page itself is built by the native side (LanHost.kt). Nothing
   here talks to the network directly, so it also loads in a browser
   build where `window.SplitPayHost` does not exist.
   ═══════════════════════════════════════════════════════════════════ */

const LanHost = (() => {
  'use strict';

  const native = () => (window.SplitPayHost && typeof window.SplitPayHost.hostStatus === 'function')
    ? window.SplitPayHost : null;

  let _status = { running: false, host: '', port: 0, url: '', token: '', error: '' };
  let _claimTimer = null;
  let _claimBusy = false;

  function available() { return !!native(); }

  function _parse (raw) {
    try {
      const s = JSON.parse(raw || '{}');
      return {
        running: !!s.running,
        host: s.host || '',
        port: Number(s.port) || 0,
        url: s.url || '',
        token: s.token || '',
        error: s.error || '',
      };
    } catch (_) {
      return { running: false, host: '', port: 0, url: '', token: '', error: '' };
    }
  }

  function refresh() {
    const bridge = native();
    _status = bridge ? _parse(bridge.hostStatus()) : { running: false, host: '', port: 0, url: '', token: '', error: '' };
    return _status;
  }

  function isRunning() { return refresh().running; }

  /** Current LAN origin, e.g. "http://192.168.1.24:8787". */
  function origin() { const s = refresh(); return s.running ? s.url : ''; }

  /** LAN page for one hosted order, or '' when the host is off. */
  function linkFor(order) {
    if (!order || !order.id) return '';
    const token = order.token || '';
    const s = refresh();
    if (!s.running || !token) return '';
    return s.url + '/o/' + encodeURIComponent(token);
  }

  async function start() {
    const bridge = native();
    if (!bridge) { toast('Hosting on this phone needs the SplitPay Android app', true); return false; }
    const s = _parse(bridge.hostStart());
    _status = s;
    if (!s.running) toast(s.error || 'Could not start hosting', true);
    else toast('Hosting on this phone · ' + s.url.replace(/^http:\/\//, ''));
    _renderHostCard();
    if (s.running) _startClaimPolling();
    haptic('medium');
    return s.running;
  }

  function stop() {
    const bridge = native();
    if (bridge) bridge.hostStop();
    _status = { running: false, host: '', port: 0, url: '', token: '', error: '' };
    _stopClaimPolling();
    _renderHostCard();
    toast('Stopped hosting');
    return true;
  }

  function toggle() { return isRunning() ? stop() : start(); }

  /**
   * Register the parts of one local order with the host so the page can
   * list them. Called whenever a hosted order is created or shown.
   */
  function shareOrder(order) {
    if (!order || !order.id || !order.parts) return null;
    const bridge = native();
    if (!bridge || !refresh().running) return null;
    const rows = JSON.stringify(order.parts.map(p => ({
      partNo: p.partNo,
      amountPaise: p.amountPaise,
      accountVpa: p.accountVpa,
      status: p.status || 'PENDING',
      utr: p.utr || '',
    })));
    try {
      const out = JSON.parse(bridge.hostShareOrder(
        String(order.id).slice(0, 40),
        String(order.merchantName || (order.merchant && order.merchant.name) || '').slice(0, 80),
        amountPaiseOf(order),
        String(order.note || '').slice(0, 120),
        rows
      ));
      if (out && out.token) return out.token;
    } catch (_) { /* host off or bridge gone */ }
    return null;
  }

  function amountPaiseOf(order) {
    if (Number.isFinite(order.amountPaise)) return order.amountPaise;
    const amount = Number(order.amount);
    return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
  }

  /**
   * Pull events the host queued since the last poll (a payer reported a
   * part, or a payment slot was marked paid) and hand them to the order
   * flow. Reports are alerts only — never settlement.
   */
  function pollOnce() {
    if (_claimBusy) return;
    const bridge = native();
    if (!bridge || !refresh().running) return;
    _claimBusy = true;
    try {
      const events = JSON.parse(bridge.hostEvents() || '[]');
      if (!Array.isArray(events) || !events.length) return;
      // Hand the drained events to the gateway's claim handler (which applies
      // the part to the phone's order book). Drain here first so the poll
      // timer — not just a bank alert — moves a payer's report through.
      if (typeof Gateway !== 'undefined' && typeof Gateway.applyHostEvents === 'function') {
        Gateway.applyHostEvents(events);
      }
    } catch (_) { /* malformed or bridge gone */ }
    finally { _claimBusy = false; }
  }

  function _startClaimPolling() {
    if (_claimTimer) return;
    _claimTimer = setInterval(pollOnce, 4000);
  }

  function _stopClaimPolling() {
    if (_claimTimer) { clearInterval(_claimTimer); _claimTimer = null; }
  }

  /**
   * Settings / hosting card. Mirrors the host state so the screen reads
   * the same whether the host was started from here or from a previous
   * run.
   */
  function _renderHostCard() {
    if (typeof $ !== 'function') return;
    const s = refresh();
    const msg = $('host-msg');
    const url = $('host-url');
    const btn = $('host-toggle');
    const port = $('host-port');

    if (msg) {
      if (s.running) {
        msg.textContent = 'Paying in a browser on the same Wi-Fi: ' +
          s.url.replace(/^http:\/\//, '') + '. Anyone on your network can open an order link.';
      } else if (s.error) {
        msg.textContent = s.error;
      } else if (!available()) {
        msg.textContent = 'Hosting on this phone needs the SplitPay Android app. In a browser, use “This phone” orders — the QR carries the plan.';
      } else {
        msg.textContent = 'Turn this on to let a payer on the same Wi-Fi open an order link in their browser. No laptop, no internet needed.';
      }
    }
    if (url) {
      url.style.display = s.running ? '' : 'none';
      if (s.running) url.textContent = s.url;
    }
    if (port) port.textContent = s.running ? ('Port ' + s.port) : '';
    if (btn) {
      btn.textContent = s.running ? 'Stop hosting' : 'Start hosting';
      btn.classList.toggle('on', s.running);
      btn.setAttribute('aria-pressed', String(s.running));
    }
    if (typeof toggleVis === 'function') toggleVis('host-url-row', s.running);
  }

  function renderHostCard() { _renderHostCard(); }

  // ─── boot ─────────────────────────────────────────────────────────

  if (native() && isRunning()) _startClaimPolling();

  // Keep the card honest after the app is backgrounded (the OS may kill the
  // service) or when the user comes back to Settings.
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) _renderHostCard();
    });
    const _watch = () => {
      const el = document.getElementById('settings-modal');
      if (!el || typeof MutationObserver !== 'function') return;
      new MutationObserver(() => {
        if (!el.classList.contains('hide')) _renderHostCard();
      }).observe(el, { attributes: true, attributeFilter: ['class'] });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _watch);
    else _watch();
  }

  return Object.freeze({
    available, refresh, isRunning, origin, linkFor, start, stop, toggle,
    shareOrder, pollOnce, renderHostCard,
  });
})();

// ─── globals used by Settings markup ────────────────────────────────
function hostToggle()  { return LanHost.toggle(); }
function hostRefresh() { LanHost.renderHostCard(); return LanHost.refresh(); }

/**
 * Copy text on Android: the native bridge first (works inside the WebView
 * without a user-gesture permission prompt), then the web clipboard, then a
 * hidden-textarea fallback. Always reports through a toast.
 */
function copyTextSafe(text, okMsg) {
  if (!text) { toast('Nothing to copy', true); return false; }
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.copyToClipboard === 'function') {
      window.AndroidBridge.copyToClipboard(text);
      toast(okMsg || 'Copied');
      return true;
    }
  } catch (_) { /* fall through to the web clipboard */ }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast(okMsg || 'Copied'),
      () => toast('Copy failed', true)
    );
    return true;
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand && document.execCommand('copy');
    document.body.removeChild(ta);
    toast(ok ? (okMsg || 'Copied') : 'Copy failed', !ok);
    return !!ok;
  } catch (_) { toast('Copy failed', true); return false; }
}

function hostCopyUrl() {
  const u = LanHost.origin();
  if (!u) { toast('Start hosting first', true); return; }
  copyTextSafe(u, 'Host URL copied');
}
