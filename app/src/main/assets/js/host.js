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
    else toast('Wi-Fi sharing is on');
    _renderHostCard(s);
    haptic('medium');
    return s.running;
  }

  function stop() {
    const bridge = native();
    pollOnce();
    if (bridge) bridge.hostStop();
    _status = { running: false, host: '', port: 0, url: '', token: '', error: '' };
    _stopClaimPolling();
    _renderHostCard();
    toast('Wi-Fi sharing is off');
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
    if (!bridge || (!refresh().running && typeof bridge.hostAckEvents !== 'function')) {
      _renderHostCard();
      return;
    }
    _claimBusy = true;
    try {
      const events = JSON.parse(bridge.hostEvents() || '[]');
      if (!Array.isArray(events) || !events.length) return;
      // The gateway acknowledges each report after saving it to the order book.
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

  function _renderHostCard(s = refresh()) {
    if (s.running) _startClaimPolling();
    else _stopClaimPolling();
    if (typeof $ !== 'function') return;
    const local = typeof Gateway === 'undefined' || Gateway.isLocalHost();
    const box = $('host-box');
    // A running phone server must always have a visible stop control,
    // including after switching new requests to a gateway.
    if (box) box.style.display = available() && (local || s.running) ? '' : 'none';
    const msg = $('host-msg');
    const btn = $('host-toggle');
    const text = s.running
      ? (local ? 'On. Open a request to share its link with a customer on this Wi-Fi.'
               : 'On for previous phone orders. New requests use your gateway.')
      : s.error || 'Your phone hosts payment links on trusted Wi-Fi. Customers on the same network can use a browser. No computer needed.';
    if (msg && msg.textContent !== text) msg.textContent = text;
    if (btn) {
      btn.textContent = s.running ? 'Stop Wi-Fi sharing' : 'Start Wi-Fi sharing';
      btn.classList.toggle('on', s.running);
      btn.setAttribute('aria-pressed', String(s.running));
    }
  }

  function renderHostCard() { _renderHostCard(); }

  function cancelOrder(id) {
    const bridge = native();
    if (bridge && typeof bridge.hostCancelOrder === 'function') bridge.hostCancelOrder(id);
  }

  // ─── boot ─────────────────────────────────────────────────────────

  // host.js loads after gateway.js, so its initial config render cannot
  // see LanHost yet. Refresh on resume after a possible service stop.
  _renderHostCard();
  if (typeof document !== 'undefined') {
    if (typeof native()?.hostAckEvents === 'function') {
      document.addEventListener('DOMContentLoaded', pollOnce, { once: true });
    }
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      _renderHostCard();
      pollOnce();
    });
  }

  return Object.freeze({
    available, refresh, isRunning, origin, linkFor, start, stop, toggle,
    shareOrder, cancelOrder, pollOnce, renderHostCard,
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
