/* ═══════════════════════════════════════════════════════════════════
   SplitPay — gateway.js   (load after merchant.js, before bridge.js)

   Merchant orders, hosted one of two ways:

     THIS PHONE (default)   local.js keeps the order book in the app and
                            the QR carries the plan — no server, no setup.
     SELF-HOSTED GATEWAY    the optional server in `server/`, for merchants
                            who want one order book across devices.

   Two very different users share this module:

   PAYER
     A scanned merchant QR carries a `spl=<token>` parameter. The plan is
     loaded from the gateway — the merchant, not the payer, decides the
     parts and which account each one goes to. Confirmed parts are
     reported back as OBSERVED (an alert, never settlement).

   MERCHANT
     Receive mode can create a server-side order for an amount, show its
     QR, watch reported parts live, and mark parts RECONCILED from an
     imported bank statement. Only reconciliation claims money arrived.

   SECURITY NOTES
     • No request is made from this file: every call goes through the
       native GatewayClient, so the merchant key never enters JS.
     • The order token is 32 hex characters and only proves access to one
       order; it is safe to put in the QR.
     • A payer claim can be wrong or malicious. The UI never turns a
       report into "paid".
   ═══════════════════════════════════════════════════════════════════ */

const Gateway = (() => {
  'use strict';

  let _cfg = { url: '', merchantId: '', connected: false };
  let _seq = 0;
  const _pending = new Map();
  const _reported = new Set();      // payer: parts already sent this run
  let _merchantOrder = null;        // merchant: order open on scm3
  let _pollTimer = null;
  let _paintedOrderUri = null;

  function releaseOrderQr() {
    _paintedOrderUri = null;
    const canvas = $('gq-canvas');
    if (canvas && canvas.width) canvas.width = canvas.height = 0;
  }

  const native = () => (window.SplitPayGateway && typeof window.SplitPayGateway.gatewayConfig === 'function')
    ? window.SplitPayGateway : null;

  // ─── HOSTING ──────────────────────────────────────────────────────

  const HOST_KEY = 'sp_host';          // explicit merchant choice

  function _savedHost () {
    try {
      const v = localStorage.getItem(HOST_KEY);
      return v === 'server' || v === 'local' ? v : '';
    } catch { return ''; }
  }

  /**
   * `local` (this phone) or `server` (a configured self-hosted gateway).
   * An explicit choice wins; otherwise a connected gateway means server,
   * and everything else means the phone. Local hosting never needs the
   * native bridge, so it also works in a plain browser build.
   */
  function hostMode () {
    const saved = _savedHost();
    if (saved === 'local') return 'local';
    if (saved === 'server') return available() ? 'server' : 'local';
    return (available() && _cfg.connected) ? 'server' : 'local';
  }

  function isLocalHost () { return hostMode() === 'local'; }
  /** Whether merchant order screens have somewhere to keep their orders. */
  function canHostOrders () { return isLocalHost() || isConnected(); }

  function setHost (mode) {
    if (mode !== 'local' && mode !== 'server') return;
    try { localStorage.setItem(HOST_KEY, mode); } catch { /* session-only */ }
    _clearStatement();
    _merchantOrder = null;
    _sessions = [];
    _sessionsAt = 0;
    _stopPolling();
    _renderConnectState();
    _mGo('m1');
    toast(mode === 'local' ? 'Orders hosted on this phone' : 'Orders hosted by your gateway');
    haptic('light');
    gwLoadHomeTotals(true);
  }

  // ─── TRANSPORT ────────────────────────────────────────────────────

  /** Native client calls this on every completed request. */
  window.onGatewayResult = function (requestId, ok, status, body) {
    const pending = _pending.get(requestId);
    if (!pending) return;
    _pending.delete(requestId);
    clearTimeout(pending.timer);

    let data = null;
    try { data = body ? JSON.parse(body) : null; } catch (_) { data = null; }

    if (ok) { pending.resolve(data); return; }
    const message = (data && data.error) || ('Gateway request failed' + (status ? ' (' + status + ')' : ''));
    const err = new Error(message);
    err.code = (data && data.code) || 'GATEWAY_ERROR';
    err.status = status;
    pending.reject(err);
  };

  function invoke(method, args) {
    return new Promise((resolve, reject) => {
      const bridge = native();
      if (!bridge) {
        reject(Object.assign(new Error('Connected mode needs the SplitPay Android app'), { code: 'NO_BRIDGE' }));
        return;
      }
      const id = 'gw' + (++_seq).toString(36) + Date.now().toString(36);
      const timer = setTimeout(() => {
        if (_pending.delete(id)) reject(Object.assign(new Error('Gateway timed out'), { code: 'TIMEOUT' }));
      }, 25000);
      _pending.set(id, { resolve, reject, timer });
      try { bridge[method](id, ...args); }
      catch (e) {
        _pending.delete(id);
        clearTimeout(timer);
        reject(Object.assign(new Error('Gateway bridge failed'), { code: 'BRIDGE_ERROR' }));
      }
    });
  }

  // ─── CONFIG ───────────────────────────────────────────────────────

  function available() { return !!native(); }
  function isConnected() { return !!(available() && _cfg.connected); }
  function config() { return { url: _cfg.url, merchantId: _cfg.merchantId, connected: isConnected() }; }

  function loadConfig() {
    try {
      _cfg = native() ? JSON.parse(native().gatewayConfig()) : { url: '', merchantId: '', connected: false };
    } catch (_) {
      _cfg = { url: '', merchantId: '', connected: false };
    }
    _renderConnectState();
    return config();
  }

  /**
   * Save the gateway URL + merchant key. The key is passed straight to
   * native storage and is never kept in a JS variable afterwards.
   */
  function connect(url, merchantId, apiKey) {
    const bridge = native();
    if (!bridge) throw new Error('Connected mode needs the SplitPay Android app');
    let result;
    try { result = JSON.parse(bridge.gatewaySaveConfig(url, merchantId, apiKey || '')); }
    catch (_) { result = { ok: false, error: 'Could not save the connection' }; }
    if (!result.ok) throw new Error(result.error || 'Could not save the connection');
    return loadConfig();
  }

  function disconnect() {
    const bridge = native();
    if (bridge) bridge.gatewayClearConfig();
    _cfg = { url: '', merchantId: '', connected: false };
    _clearStatement();
    _merchantOrder = null;
    _sessions = [];
    _sessionsAt = 0;
    _stopPolling();
    _renderConnectState();
    return config();
  }

  function test() { return invoke('gatewayTest', []); }

  /** Merchant profile for a local order (name + receiving accounts). */
  function _merchantProfile () {
    const m = (typeof Storage !== 'undefined' && Storage.merchant) || { name: '', accounts: [] };
    return { name: m.name || '', accounts: (m.accounts || []).slice() };
  }

  // ─── PAYER: LOAD A MERCHANT ORDER ─────────────────────────────────

  function isOrderQr(r) { return !!(r && r.orderToken); }

  function fetchOrder(token) { return invoke('gatewayFetchOrder', [token]); }

  /**
   * Send a claim with whatever the UPI app returned. Empty strings keep the
   * native argument count fixed; native storage only forwards refs that pass
   * the 12–35 printable-character rule.
   */
  function claimPart(token, partNo, utr, evidence) {
    const ref = evidence && typeof evidence === 'object' ? evidence : {};
    return invoke('gatewayClaimPart', [
      token, partNo, utr || '', ref.txnRef || '', ref.approvalRef || '',
    ]);
  }

  /**
   * A plan carried by the QR itself (merchant hosting on their phone).
   * No request is made: the payer may be completely offline, which is the
   * point of hosting in-app.
   */
  function attachLocalOrder (order, scanned) {
    const plan = (typeof LocalHost !== 'undefined') ? LocalHost.planFromScan(order, scanned) : null;
    if (!plan) { toast('This QR does not match its payment plan', true); return false; }
    applyPayerOrder(plan);
    return true;
  }

  /**
   * Load a scanned merchant order and turn it into the payer's plan.
   * The gateway's parts win over any local split math: the merchant is
   * the one collecting, so their plan is the contract.
   */
  async function attachToPayFlow(token, scanned) {
    if (!isConnected()) {
      toast('This QR is a SplitPay merchant order. Connect to a gateway to load its plan.', true);
      return false;
    }
    toast('Loading merchant order…');
    let order;
    try { order = await fetchOrder(token); }
    catch (err) {
      toast(err.code === 'NOT_FOUND' ? 'That merchant order does not exist' : err.message, true);
      return false;
    }
    if (!order || !Array.isArray(order.parts) || !order.parts.length) {
      toast('Merchant order is incomplete', true);
      return false;
    }
    if (scanned && scanned.pa && order.primaryAccount &&
        scanned.pa.toLowerCase() !== order.primaryAccount.toLowerCase()) {
      toast('This QR does not match the loaded order', true);
      return false;
    }
    applyPayerOrder(order);
    return true;
  }

  function applyPayerOrder(order) {
    const parts = order.parts.slice();
    if (FSM.isRunning) { toast('Finish or cancel the payment first', true); return; }

    // The order defines whole-rupee parts. Refuse rather than silently
    // rounding a plan the merchant will be checking against.
    const rupees = parts.map(p => p.amountPaise / 100);
    if (rupees.some(r => !Number.isInteger(r))) {
      toast('This order has parts below ₹1 — cannot display it', true);
      return;
    }

    S.order = {
      id: order.id,
      token: order.token,
      status: order.status,
      parts: parts,
      merchantName: (order.merchant && order.merchant.name) || '',
    };
    _reported.clear();

    // Seed the normal pay flow first so every screen is populated, then
    // overwrite the plan with the server's.
    setValue('iupi', order.primaryAccount);
    setValue('iname', (order.merchant && order.merchant.name) || '');
    setValue('iamt', String(order.amountPaise / 100));
    setValue('inote', order.note || '');
    syncChips();

    if (FSM.state === FSM.ST.PAYEE) toStep2();
    if (FSM.state === FSM.ST.AMOUNT) toStep3();

    S.upi = order.primaryAccount;
    S.name = (order.merchant && order.merchant.name) || '';
    S.note = order.note || '';
    S.total = order.amountPaise / 100;
    S.payees = order.accounts.slice();
    S.splits = rupees;
    S.splitMode = 'equal';
    S.customParts = rupees.length;
    S.assign = parts.map(p => {
      const idx = S.payees.findIndex(a => a.toLowerCase() === String(p.accountVpa).toLowerCase());
      return idx >= 0 ? idx : 0;
    });
    S.assignManual = true;           // keep the merchant's assignment
    S.refs = S.splits.map((_, i) => makeRef(i + 1));
    S.upiParams = {};

    setText('sc-val', String(rupees.length));
    toggleClass('st-eq', 'on', true);
    toggleClass('st-rnd', 'on', false);
    toggleVis('reshuffle-btn', false);
    renderPreview();
    _renderOrderLock();
    haptic('heavy');
    toast('Merchant order loaded · ' + rupees.length + (rupees.length > 1 ? ' parts' : ' part'));
  }

  /** A merchant order's plan is fixed — lock the editors and say why. */
  function isPlanLocked() { return !!(S.order && S.order.id); }

  function _renderOrderLock() {
    const locked = isPlanLocked();
    const note = $('order-lock');
    if (note) {
      note.style.display = locked ? '' : 'none';
      if (locked) {
        note.textContent = 'Merchant order ' + S.order.id.slice(4).toUpperCase() +
          ' — parts and accounts are fixed by the merchant.';
      }
    }
    // The ± controls are the only part of the plan chrome that would
    // otherwise look editable; restore them on a normal (unlocked) plan.
    toggleVis('sc-minus', !locked);
    toggleVis('sc-plus', !locked);
  }

  /**
   * Report one confirmed part. Idempotent per part per run: a retried
   * tap must not create a second claim. Failure is silent — the plan
   * still works offline and the merchant can reconcile from a statement.
   */
  function reportPart(partNo, utr, evidence) {
    const order = S.order;
    if (!order || !order.token || !isConnected()) return Promise.resolve(null);
    const key = order.id + ':' + partNo;
    if (_reported.has(key)) return Promise.resolve(null);
    _reported.add(key);
    return claimPart(order.token, partNo, utr || '', evidence)
      .then(view => {
        if (view && S.order) {
          S.order.status = view.status;
          S.order.parts = view.parts;
        }
        return view;
      })
      .catch(() => { _reported.delete(key); return null; });
  }

  /** Called by the notification bridge when a credit matches an open part. */
  function observedCredit(amount, utr) {
    _applyHostClaims();
    const order = _merchantOrder;
    if (!order || !canHostOrders() || !$('scm3')?.classList.contains('active') ||
        order.status === 'CANCELLED' || order.status === 'RECONCILED') return;
    const paise = Math.round(Number(amount) * 100);
    // Repeated amounts are ambiguous even if one part was already reported.
    const matches = order.parts.filter(p => p.amountPaise === paise);
    if (matches.length !== 1 || matches[0].status !== 'PENDING') return;
    const partNo = matches[0].partNo;
    observePart(order.id, partNo, utr).then(fresh => {
      if (_merchantOrder?.id !== order.id) return;
      if (fresh?.id === order.id) _merchantOrder = fresh;
      renderMerchantOrder();
      _resyncHostOrder();
      return _observeSlot(partNo);
    }).catch(() => toast('Review this credit in your bank app', true));
  }



  /**
   * Payer reports that arrived on the on-phone host since the last look.
   * The host stores them (one per claim); the order's parts are refreshed
   * from the same store so a report shows up without a manual reload.
   */
  function _pendingHostClaims() {
    if (typeof LanHost === 'undefined' || typeof LanHost !== 'object') return [];
    if (typeof window.SplitPayHost === 'undefined' || !window.SplitPayHost) return [];
    try {
      const evs = JSON.parse(window.SplitPayHost.hostEvents() || '[]');
      return Array.isArray(evs) ? evs.filter(e => e && e.type === 'claim') : [];
    } catch (_) { return []; }
  }

  /**
   * Apply every payer claim the host delivered to the phone's own order book:
   * the part moves to OBSERVED with the payer's UTR, exactly as if the
   * merchant had marked it. Still an alert — reconciliation stays separate.
   */
  function _applyHostClaims(eventsArg) {
    const events = Array.isArray(eventsArg) ? eventsArg.filter(e => e && e.type === 'claim')
      : _pendingHostClaims();
    // The queue belongs to all shared orders, even when the merchant has
    // moved to another order or is using a gateway for new requests.
    let changed = false;
    const accepted = [];
    for (const ev of events) {
      try {
        const order = LocalHost.get(ev.orderId);
        const part = order.parts.find(p => p.partNo === Number(ev.partNo));
        if (!part || (ev.eventId && Number(ev.amountPaise) !== part.amountPaise)) continue;
        if (order.status !== 'CANCELLED' && (part.status === 'PENDING' ||
            (part.status === 'OBSERVED' && ev.utr && !part.utr))) {
          LocalHost.observe(order.id, part.partNo, ev.utr || '');
          changed = true;
          toast('Customer reported part ' + part.partNo + '. Check your bank.');
        }
        if (ev.eventId) accepted.push(ev.eventId);
      } catch (err) {
        if (err.code === 'STORAGE_WRITE') toast(err.message, true);
      }
    }
    if (accepted.length) {
      try { window.SplitPayHost?.hostAckEvents(JSON.stringify(accepted)); }
      catch (_) { /* unacknowledged reports will be replayed */ }
    }
    if (changed && isLocalHost()) {
      _refreshHostedOrder();
      _ordersAt = 0;
      if (typeof $ === 'function') gwLoadHomeTotals(true);
    }
  }

  /** Entry point for host.js: apply events read from the LAN host. */
  function applyHostEvents(events) { _applyHostClaims(events); }

  /**
   * Push the phone's current part statuses to the LAN host so a payer's open
   * page reflects a merchant mark (OBSERVED) instead of staying PENDING.
   */
  function _resyncHostOrder() {
    const order = _merchantOrder;
    if (!order || !isLocalHost() || !order.token) return;
    if (typeof LanHost === 'undefined' || typeof LanHost.shareOrder !== 'function') return;
    if (typeof LanHost.isRunning === 'function' && !LanHost.isRunning()) return;
    try {
      const fresh = (typeof LocalHost !== 'undefined' && LocalHost.get)
        ? (LocalHost.get(order.id) || order) : order;
      LanHost.shareOrder(fresh);
    } catch (_) { /* host unavailable */ }
  }

  function _refreshHostedOrder() {
    const order = _merchantOrder;
    if (!order || !isLocalHost()) return;
    try {
      const fresh = LocalHost.get(order.id);
      if (fresh && Array.isArray(fresh.parts)) {
        _merchantOrder = fresh;
        renderMerchantOrder();
      }
    } catch (_) { /* local store unavailable */ }
  }

  /**
   * Rebuild the per-run "already claimed" set after a resume. Parts the old
   * session confirmed are not reported again; only parts still open are.
   */
  function seedReported(order, partNos) {
    if (!order || !order.id) return;
    (partNos || []).forEach(n => { if (n >= 1) _reported.add(order.id + ':' + n); });
  }

  // ─── MERCHANT: ORDER LIST (screen m4) ─────────────────────────────

  let _orders = [];
  let _ordersBusy = false;
  let _ordersAt = 0;          // when _orders was last fetched, for the home cache
  let _homeBusy = false;

  function listOrders() {
    if (isLocalHost()) return Promise.resolve(LocalHost.list());
    return invoke('gatewayListOrders', []);
  }

  function _money(v) { return '₹' + Math.round(Number(v) || 0).toLocaleString('en-IN'); }

  /** Time of day for today's orders, short date for anything older. */
  function _orderTime(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { day: '2-digit', month: 'short' });
  }

  /** Today's money per evidence level, summed from the parts the server returned. */
  function _todayTotals(orders) {
    const today = new Date().toDateString();
    const totals = { claimed: 0, observed: 0, reconciled: 0 };
    orders.forEach(o => {
      if (o.status === 'CANCELLED') return;
      const d = new Date(o.createdAt);
      if (isNaN(d.getTime()) || d.toDateString() !== today) return;
      totals.observed += Number(o.observedPaise || 0) / 100;
      totals.reconciled += Number(o.reconciledPaise || 0) / 100;
      (o.parts || []).forEach(p => {
        // Level 0 means "not reported" — never count money against it.
        // Local orders carry a status instead of a level: anything past
        // PENDING has been reported by someone on this phone.
        const reported = p.evidenceLevel != null
          ? Number(p.evidenceLevel) >= 1
          : !!p.status && p.status !== 'PENDING';
        if (reported) totals.claimed += Number(p.amountPaise || 0) / 100;
      });
    });
    return totals;
  }

  /** Paint the merchant home strip from the cached order list. */
  function _paintTodayTotals() {
    if (!$('mh-claimed')) return;
    const totals = _todayTotals(_orders);
    setText('mh-claimed', _money(totals.claimed));
    setText('mh-observed', _money(totals.observed));
    setText('mh-reconciled', _money(totals.reconciled));
    setText('mh-refreshed', _ordersAt ? 'updated ' + _orderTime(new Date(_ordersAt).toISOString()) : '−');
  }

  /**
   * Today's claimed / reported / reconciled money on the merchant home.
   * Cached for a minute so opening Receive mode does not hit the gateway on
   * every visit; the Refresh button (force) always goes to the server.
   */
  async function gwLoadHomeTotals(force) {
    if (!$('mh-claimed')) return;
    if (!canHostOrders()) {
      _orders = [];
      ['mh-claimed', 'mh-observed', 'mh-reconciled'].forEach(id => setText(id, '−'));
      setText('mh-refreshed', 'no order host');
      return;
    }
    if (!force && _ordersAt && Date.now() - _ordersAt < 60000) { _paintTodayTotals(); return; }
    if (_homeBusy) return;
    _homeBusy = true;
    try {
      const res = await listOrders();
      _orders = (res && Array.isArray(res.orders)) ? res.orders : [];
      _ordersAt = Date.now();
      _paintTodayTotals();
      if ($('ol-list')) renderOrderList(_orders);
    } catch (err) {
      setText('mh-refreshed', 'could not refresh');
      if (force) toast(err.message, true);
    } finally {
      _homeBusy = false;
    }
  }

  function _orderTone(status) {
    if (status === 'RECONCILED') return 'var(--ok)';
    if (status === 'CANCELLED') return 'var(--ink3)';
    return 'var(--warn)';
  }

  let _orderLimit = 25;
  function renderOrderList(orders, limit) {
    if (limit) _orderLimit = limit;
    if (Array.isArray(orders)) _orders = orders;
    if (!$('ol-list')) return;

    const totals = _todayTotals(_orders);
    setHtml('ol-summary',
      '<div class="m-stat"><div class="m-stat-v">' + _money(totals.claimed) + '</div><div class="m-stat-l">Claimed</div></div>' +
      '<div class="m-stat"><div class="m-stat-v">' + _money(totals.observed) + '</div><div class="m-stat-l">Reported</div></div>' +
      '<div class="m-stat"><div class="m-stat-v">' + _money(totals.reconciled) + '</div><div class="m-stat-l">Reconciled</div></div>');

    setText('ol-count', _orders.length ? String(_orders.length) : '—');
    _paintTodayTotals();

    const query = ($('ol-query')?.value || '').trim().toLowerCase();
    const amount = Number(query.replace(/[₹,]/g, ''));
    const filter = $('ol-filter')?.value;
    const results = _orders.filter(o => {
      const open = !['CANCELLED', 'RECONCILED'].includes(o.status);
      const review = (o.parts || []).some(p => p.status !== 'PENDING' && p.status !== 'RECONCILED');
      if (filter === 'review' ? !open || !review :
          filter === 'waiting' ? !open || review : filter && filter !== o.status) return false;
      const contains = value => String(value || '').toLowerCase().includes(query);
      return !query || Number(o.amount) === amount || contains(o.note) || contains(o.id) ||
        (o.parts || []).some(p => contains(p.utr) || contains(p.accountVpa));
    });
    const more = $('ol-more');
    if (more) {
      more.style.display = results.length > _orderLimit ? '' : 'none';
      more.dataset.limit = String(_orderLimit + 25);
    }
    if (query || filter) setText('ol-count', results.length + ' of ' + _orders.length);
    if (!results.length && _orders.length) {
      setHtml('ol-list', '<p class="m-hint" role="status">No matching orders. Try another amount or select All orders.</p>');
      return;
    }
    setHtml('ol-list', results.slice(0, _orderLimit).map(o => {
      const meta = [
        _orderTime(o.createdAt),
        Number(o.partsReconciled || 0) + '/' + Number(o.partsCount || 0) + ' reconciled',
        o.note || '',
      ].filter(Boolean).map(esc).join(' · ');

      return '<button class="ord-row" type="button" data-id="' + esc(o.id) + '" ' +
        'onclick="gwOpenOrder(this.dataset.id)">' +
        '<div class="ord-row-main">' +
          '<div class="ord-row-amt">₹' + Number(o.amount || 0).toLocaleString('en-IN') + '</div>' +
          '<div class="ord-row-sub">' + meta + '</div>' +
        '</div>' +
        '<div class="ord-row-side" style="color:' + _orderTone(o.status) + ';">' +
          esc(_statusLabel(o.status)) + '</div>' +
      '</button>';
    }).join(''));
  }

  function gwOpenOrders() {
    haptic('light');
    _mGo('m4');
    renderOrderList();                 // last known list, so the screen is never blank
    gwLoadOrders();
  }

  async function gwLoadOrders() {
    const note = $('ol-note');
    if (!canHostOrders()) {
      _orders = [];
      renderOrderList([]);
      if (note) {
        note.textContent = 'Order hosting is off. Choose a host under Receive → Order hosting.';
        note.style.display = '';
      }
      return;
    }
    if (_ordersBusy) return;
    _ordersBusy = true;
    if (note) { note.textContent = 'Loading orders…'; note.style.display = ''; }
    try {
      const res = await listOrders();
      _ordersAt = Date.now();
      renderOrderList((res && Array.isArray(res.orders)) ? res.orders : []);
      if (note) {
        note.textContent = _orders.length ? '' : 'No orders yet. Create a payment request from the Receive tab.';
        note.style.display = _orders.length ? 'none' : '';
      }
    } catch (err) {
      if (note) { note.textContent = err.message; note.style.display = ''; }
      toast(err.message, true);
    } finally {
      _ordersBusy = false;
    }
  }

  /** Open one order from the list on the live order screen. */
  function gwOpenOrder(id) {
    const picked = _orders.find(o => o.id === id);
    if (!picked) return;
    _clearStatement();
    _merchantOrder = isLocalHost() ? LocalHost.get(id) : picked;
    _sessions = [];
    _sessionsAt = 0;
    renderMerchantOrder();
    _mGo('m3');
    _startPolling();
    gwRefresh();                       // the list view may be a few seconds stale
  }

  // ─── MERCHANT: ORDERS ─────────────────────────────────────────────

  function createOrder(amountRupees, note) {
    if (isLocalHost()) {
      return Promise.resolve().then(() => LocalHost.create({
        amountRupees,
        note: note || '',
        merchant: _merchantProfile(),
      }));
    }
    // The fourth argument (merchantOrderId) is part of the native signature;
    // omit it and the bridge hands Kotlin a null for a non-null parameter.
    return invoke('gatewayCreateOrder', [String(amountRupees), note || '', '']);
  }

  function observePart(orderId, partNo, utr) {
    if (isLocalHost()) {
      return Promise.resolve().then(() => LocalHost.observe(orderId, partNo, utr || ''));
    }
    return invoke('gatewayObservePart', [orderId, partNo, utr || '']);
  }

  function cancelOrder(orderId) {
    if (isLocalHost()) return Promise.resolve().then(() => {
      const closed = LocalHost.cancel(orderId);
      if (typeof LanHost !== 'undefined') LanHost.cancelOrder(orderId);
      return closed;
    });
    return invoke('gatewayCancelOrder', [orderId]);
  }

  /**
   * Match a statement against the order. `dryRun` returns the decisions the
   * gateway would make without writing any of them.
   * @param {string} orderId
   * @param {{entries?: object[], csv?: string}} payload
   * @param {{dryRun?: boolean}} [options]
   */
  function reconcile(orderId, payload, { dryRun = false } = {}) {
    const source = payload || {};
    if (isLocalHost()) {
      if (source.csv) {
        return import('./bank/statement-parser.js').then(({ parseStatement, prioritizeReferences }) => {
          const { entries, warnings, skipped } = parseStatement(source.csv);
          const rows = prioritizeReferences(entries, LocalHost.get(orderId).parts);
          const result = rows.length ? LocalHost.reconcile(orderId, rows, dryRun) : { matched: [] };
          return { ...result, warnings, skipped };
        });
      }
      return Promise.resolve().then(() => LocalHost.reconcile(orderId, source.entries || [], dryRun));
    }
    if (source.csv) return invoke('gatewayReconcileCsv', [orderId, source.csv, dryRun]);
    return invoke('gatewayReconcile', [orderId, JSON.stringify(source.entries || []), dryRun]);
  }

  function merchantOrder() { return _merchantOrder; }

  // ─── MERCHANT: PAYMENT SLOTS (YouPI Phase 1) ─────────────────────
  //
  // One receiving account can hold exactly one open session, so a split
  // across two accounts pays one part at a time: the server activates the
  // oldest queued session for an account and parks the rest as INITIATED.
  // The clocks (5 min while ACTIVE, 30 s while PROCESSING) are the server's;
  // this side only displays them, and re-reads the state when one runs out.

  let _sessions = [];            // sessions for the order open on scm3
  let _sessionsBusy = false;
  let _sessionsAt = 0;
  let _clockTimer = null;
  let _clockRefreshAt = 0;

  const OPEN_SESSION = ['INITIATED', 'ACTIVE', 'PROCESSING'];

  function listSessions(orderId) {
    if (isLocalHost()) return Promise.resolve().then(() => LocalHost.sessions(orderId));
    return invoke('gatewayListSessions', [orderId]);
  }
  function openSession(orderId, partNo) {
    if (isLocalHost()) return Promise.resolve().then(() => LocalHost.startSession(orderId, partNo));
    return invoke('gatewayCreateSession', [orderId, partNo]);
  }
  function sessionAction(sessionId, action) {
    if (isLocalHost()) return Promise.resolve().then(() => LocalHost.sessionAction(sessionId, action));
    return invoke('gatewaySessionAction', [sessionId, action]);
  }

  function _sessionFor(partNo) {
    return _sessions.find(s => s.partNo === partNo) || null;
  }

  function _sessionOpen(s) { return !!s && OPEN_SESSION.includes(s.status); }

  /** Milliseconds left on a session's own clock; 0 for queued or closed ones. */
  function _remainingMs(s, now) {
    const stamp = s.status === 'ACTIVE' ? s.expiresAt
      : s.status === 'PROCESSING' ? s.processingExpiresAt
      : null;
    const at = stamp ? Date.parse(stamp) : NaN;
    return isNaN(at) ? 0 : Math.max(0, at - now);
  }

  function _mmss(ms) {
    const total = Math.ceil(ms / 1000);
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
  }

  /** "4:37 left" / "0:24 to confirm"; empty for a queued or closed session. */
  function _clockText(s, now) {
    if (!_sessionOpen(s) || s.status === 'INITIATED') return '';
    const left = _mmss(_remainingMs(s, now));
    return s.status === 'ACTIVE' ? left + ' left' : left + ' to confirm';
  }

  function _sessionLabel(status) {
    return ({
      INITIATED: 'Queued behind the active slot',
      ACTIVE: 'Active',
      PROCESSING: 'Customer says paid',
      OBSERVED_SUCCESS: 'Observed — alert only',
      EXPIRED: 'Expired',
      FAILED: 'Failed — no confirmation',
      CANCELLED: 'Cancelled',
    })[status] || status;
  }

  function _sessionTone(status) {
    if (status === 'OBSERVED_SUCCESS') return 'var(--ok)';
    if (status === 'ACTIVE' || status === 'PROCESSING') return 'var(--warn, #b45309)';
    if (status === 'INITIATED') return 'var(--ink3)';
    return 'var(--ink3)';
  }

  function _slotButton(label, handler, primary) {
    return '<button type="button" class="btn ' + (primary ? 'btn-pri' : 'btn-ghost') +
      ' btn-sm slot-btn" onclick="' + handler + '">' + label + '</button>';
  }

  /** One row per part: its slot state, countdown and the one useful action. */
  function renderSessions() {
    const order = _merchantOrder;
    if (!order || !$('gq-slots')) return;

    const open = _sessions.filter(_sessionOpen).length;
    setText('gq-slot-count', open ? open + ' open' : '—');

    setHtml('gq-slots', order.parts.map(p => {
      const s = _sessionFor(p.partNo);
      const actions = [];
      if (!s) {
        actions.push(_slotButton('Start slot', 'gwStartSlot(' + p.partNo + ')', false));
      } else if (s.status === 'ACTIVE') {
        actions.push(_slotButton('Customer paid', 'gwSlotPaid(' + p.partNo + ')', true));
        actions.push(_slotButton('Cancel', 'gwCancelSlot(' + p.partNo + ')', false));
      } else if (s.status === 'PROCESSING' || s.status === 'INITIATED') {
        actions.push(_slotButton('Cancel', 'gwCancelSlot(' + p.partNo + ')', false));
      }

      const clock = s ? _clockText(s, Date.now()) : '';
      return `<div class="macct sm slot-row">
        <div class="macct-n">${p.partNo}</div>
        <div class="macct-body">
          <div class="macct-upi"><strong>₹${Number(p.amount).toLocaleString('en-IN')}</strong> ${esc(p.accountVpa)}</div>
          <div class="macct-tag" style="color:${_sessionTone(s && s.status)};">
            ${esc(s ? _sessionLabel(s.status) : 'No slot open')}
            ${clock ? ' · <span class="slot-clock" data-clock="' + esc(s.id) + '">' + clock + '</span>' : ''}
          </div>
        </div>
        <div class="slot-actions">${actions.join('')}</div>
      </div>`;
    }).join(''));
  }

  /** Refresh only the countdown text, so the buttons never re-render mid-tap. */
  function _paintClocks() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    const now = Date.now();
    document.querySelectorAll('#gq-slots [data-clock]').forEach(el => {
      const s = _sessions.find(x => x.id === el.getAttribute('data-clock'));
      const text = s ? _clockText(s, now) : '';
      if (el.textContent !== text) el.textContent = text;
      el.classList.toggle('due', !!s && _sessionOpen(s) && _remainingMs(s, now) === 0);
    });
  }

  /**
   * Read the order's sessions. Silent on failure: a gateway that predates
   * Phase 1 has no session routes, and the rest of the order screen still
   * works. Throttled because the order poll calls it every few seconds.
   */
  async function gwLoadSessions(force) {
    const order = _merchantOrder;
    if (!order || !$('gq-slots')) return [];
    if (!canHostOrders()) { _sessions = []; renderSessions(); return []; }
    if (_sessionsBusy) return _sessions;
    if (!force && _sessionsAt && Date.now() - _sessionsAt < 2500) { renderSessions(); return _sessions; }
    _sessionsBusy = true;
    try {
      const res = await listSessions(order.id);
      _sessions = (res && Array.isArray(res.sessions) ? res.sessions : [])
        .filter(s => s.orderId === order.id);
      _sessionsAt = Date.now();
      renderSessions();
    } catch (_) {
      /* keep the last known view */
    } finally {
      _sessionsBusy = false;
    }
    return _sessions;
  }

  async function startSlot(partNo) {
    if (!canHostOrders()) { toast('No order host is active', true); return; }
    if (!_merchantOrder) return;
    haptic('light');
    try {
      await openSession(_merchantOrder.id, partNo);
      await gwLoadSessions(true);
      toast('Slot open · 5 minutes for this part');
    } catch (err) {
      toast(err.message, true);
      gwLoadSessions(true);
    }
  }

  /**
   * Merchant marks a part as reported by hand (cash confirmation, a credit
   * alert seen elsewhere). Still only an alert — reconciliation is separate.
   */
  async function markPartPaid (partNo) {
    const order = _merchantOrder;
    if (!order) return;
    haptic('medium');
    try {
      await observePart(order.id, partNo, '');
      await gwLoadSessions(true);
      await gwRefresh();
      _resyncHostOrder();
      toast('Part ' + partNo + ' marked reported — still an alert, not settlement');
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function slotPaid(partNo) {
    const s = _sessionFor(partNo);
    if (!s) { toast('Start the slot first', true); return; }
    haptic('medium');
    try {
      await sessionAction(s.id, 'paid');
      await gwLoadSessions(true);
      toast('Waiting for the confirmation · 30 seconds');
    } catch (err) {
      toast(err.message, true);
      gwLoadSessions(true);
    }
  }

  async function cancelSlot(partNo) {
    const s = _sessionFor(partNo);
    if (!s) return;
    haptic('light');
    try {
      await sessionAction(s.id, 'cancel');
      await gwLoadSessions(true);
      toast('Slot closed');
    } catch (err) {
      toast(err.message, true);
      gwLoadSessions(true);
    }
  }

  /** A cancelled order has no reason to keep a receiving account busy. */
  async function _closeOpenSlots() {
    const open = _sessions.filter(_sessionOpen);
    if (!open.length) return;
    await Promise.all(open.map(s => sessionAction(s.id, 'cancel').catch(() => null)));
    await gwLoadSessions(true);
  }

  /**
   * An observed credit settles the session for that part, if one is open.
   * This only records the alert (OBSERVED_SUCCESS) and frees the account's
   * slot; reconciliation still comes from a statement.
   */
  async function _observeSlot(partNo) {
    const s = _sessionFor(partNo);
    if (!_sessionOpen(s)) return;
    try { await sessionAction(s.id, 'observed'); } catch (_) { /* alert already recorded */ }
    gwLoadSessions(true);
  }

  /**
   * Tick the countdowns once a second. When a clock reaches zero the server
   * needs a request to settle it (expiry is evaluated on read), so ask for
   * the sessions and the order once the UI has shown 0:00.
   */
  function _startClocks() {
    if (_clockTimer) return;
    _clockTimer = setInterval(() => {
      if (!_merchantOrder) return;
      if (typeof document !== 'undefined' && !document.getElementById('scm3')?.classList.contains('active')) return;
      _paintClocks();
      const due = _sessions.some(s => _sessionOpen(s) &&
        (s.status === 'INITIATED' ? false : _remainingMs(s, Date.now()) === 0));
      if (due && Date.now() - _clockRefreshAt > 3000) {
        _clockRefreshAt = Date.now();
        gwLoadSessions(true);
        gwRefresh();
      }
    }, 1000);
  }

  function _stopClocks() {
    if (_clockTimer) { clearInterval(_clockTimer); _clockTimer = null; }
  }

  // ─── MERCHANT UI ──────────────────────────────────────────────────

  function _hostOn() {
    return typeof LanHost !== 'undefined' && typeof LanHost.isRunning === 'function' && LanHost.isRunning();
  }

  function _renderConnectState() {
    const mode = hostMode();
    const local = mode === 'local';
    const connected = isConnected();
    const msg = $('gw-msg');
    const card = $('gw-order-card');
    const fields = $('gw-server-fields');

    if (msg) {
      if (local) {
        msg.textContent = 'This phone saves your orders. Customers can scan the QR in SplitPay without sharing Wi-Fi.';
      } else if (connected) {
        msg.textContent = 'Connected to ' + (_cfg.url || '').replace(/^https:\/\//, '') + ' as ' + _cfg.merchantId;
      } else {
        msg.textContent = 'Add your gateway URL, merchant ID and key to host orders on it.';
      }
    }
    if (fields) fields.style.display = local ? 'none' : '';
    setText('gq-privacy', local ? 'This phone reads the file offline.' :
      'Preview sends the statement to your connected gateway.');
    if (card) card.style.display = canHostOrders() ? '' : 'none';
    const tag = $('gw-order-tag');
    if (tag) tag.textContent = local ? 'this phone' : 'gateway';

    if (typeof toggleClass === 'function') {
      toggleClass('gw-host-local', 'on', local);
      toggleClass('gw-host-server', 'on', !local);
    }
    if (typeof setAttr === 'function') {
      setAttr('gw-host-local', 'aria-pressed', String(local));
      setAttr('gw-host-server', 'aria-pressed', String(!local));
    }

    if (typeof LanHost !== 'undefined') LanHost.renderHostCard();

    if (!local) {
      setValue('gw-url', _cfg.url);
      setValue('gw-mid', _cfg.merchantId);
      setValue('gw-key', '');
    }
  }

  function gwSave() {
    try {
      Gateway.connect(getValue('gw-url'), getValue('gw-mid'), getValue('gw-key'));
      try { localStorage.setItem(HOST_KEY, 'server'); } catch { /* session-only */ }
      toast('Connected');
      haptic('medium');
    } catch (err) {
      toast(err.message, true);
    }
    loadConfig();
  }

  async function gwTest() {
    if (isLocalHost()) { toast('Orders are hosted on this phone', true); return; }
    if (!isConnected()) { toast('Save a connection first', true); return; }
    try {
      const profile = await Gateway.test();
      toast('Connected · ' + (profile.accounts || []).length + ' accounts');
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function gwDisconnect() {
    const ok = window.appConfirm
      ? await appConfirm('Disconnect gateway', 'Remove the saved URL and merchant key from this device?', 'Disconnect', 'Keep')
      : confirm('Remove the saved gateway connection?');
    if (!ok) return;
    Gateway.disconnect();
    toast('Disconnected');
  }

  async function gwCreateOrder() {
    if (!canHostOrders()) { toast('Add a gateway first, or switch hosting to this phone', true); return; }
    if (isLocalHost() && !_merchantProfile().accounts.length) {
      $('merchant-profile').open = true;
      $('m-vpa').focus();
      toast('Add a receiving UPI ID first. Your amount stays in the form.', true);
      return;
    }
    const r = Validator.amount(getValue('gw-amt'));
    if (!r.ok) { _mShake('gw-amt'); toast(r.msg, true); return; }
    const btn = $('gw-create-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
    try {
      const order = await Gateway.createOrder(r.value, getValue('gw-note'));
      _clearStatement();
      _merchantOrder = order;
      _sessions = [];
      _sessionsAt = 0;
      setValue('gw-amt', '');
      setValue('gw-note', '');
      renderMerchantOrder();
      _mGo('m3');
      _startPolling();
      gwLoadSessions(true);
      haptic('heavy');
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Create order QR'; }
    }
  }

  function _statusLabel(status) {
    return ({
      PENDING: 'Not reported',
      OBSERVED: 'Reported — alert only',
      RECONCILED: 'Reconciled',
      CREATED: 'Waiting for payment',
      PARTIALLY_OBSERVED: 'Partially reported',
      CANCELLED: 'Cancelled',
    })[status] || status;
  }

  function renderMerchantOrder() {
    const order = _merchantOrder;
    if (!order) return;

    const alert = $('order-alert');
    if (alert && alert.dataset.order !== order.id) {
      alert.hidden = true;
      alert.dataset.order = order.id;
    }
    const closed = order.status === 'CANCELLED' || order.status === 'RECONCILED';
    toggleVis('gq-cancel', !closed && !order.partsReconciled);
    toggleVis('gq-management', !closed);
    // An offline plan always contains every part. Sharing it again can
    // prompt a second payment for a part that was already reported.
    const started = isLocalHost() && order.parts.some(p => p.status !== 'PENDING');
    const online = order.internet && !order.internet.finished && order.internet.expires > Date.now();
    const qrUri = online ? order.internet.origin + '/#' + order.internet.token : order.orderUri;
    if (closed || ((started || order.internet) && !online) || order.partsObserved === order.parts.length) {
      releaseOrderQr();
    } else if (!_paintedOrderUri || _paintedOrderUri !== qrUri) {
      // The existing canvas is the cache. Never keep a second copy of the matrix.
      try {
        const mat = _mQrMatrix(qrUri);
        _mPaintQr($('gq-canvas'), mat, Math.max(4, Math.ceil(720 / (mat.n + 8))), 4);
        _paintedOrderUri = qrUri;
      } catch (_) {
        releaseOrderQr();
        toast('Could not draw this order QR. Try fewer receiving accounts.', true);
      }
    }
    toggleVis('gq-code', !!_paintedOrderUri);

    setText('gq-name', (order.merchant && order.merchant.name) || 'Payment request');
    setText('gq-total', '₹' + Number(order.amount).toLocaleString('en-IN'));
    setText('gq-sub',
      order.parts.length + (order.parts.length > 1 ? ' parts' : ' part') + ' · ' + order.id);
    setText('gq-note', closed ? _statusLabel(order.status) + ' · Do not pay again' :
      online ? (order.partsObserved === order.parts.length ? 'All parts reported. Check your bank.' : 'Scan with the phone camera to open the browser checkout.') :
      order.internet ? 'Review this link before collecting any remaining balance.' :
      started ? 'Check the reported parts before collecting any balance. The original QR requests the full bill.' :
      order.note || ($('gq-code').style.display === 'none' ? 'QR unavailable' : 'Scan with SplitPay to pay.'));
    setText('gq-status', _statusLabel(order.status));

    const local = isLocalHost();
    setHtml('gq-parts', order.parts.map(p => {
      const tone = p.status === 'RECONCILED' ? 'var(--ok)' : p.status === 'OBSERVED' ? 'var(--warn, #b45309)' : 'var(--ink3)';
      // With no shared server, this phone's bank alerts (or the merchant)
      // are the only source of a report — give that a button.
      const mark = local && !closed && p.status === 'PENDING'
        ? '<div class="slot-actions"><button type="button" class="btn btn-ghost btn-sm slot-btn" ' +
          'onclick="gwMarkPaid(' + p.partNo + ')">Report payment</button></div>'
        : '';
      return `<div class="macct sm">
        <div class="macct-n">${p.partNo}</div>
        <div class="macct-body">
          <div class="macct-upi"><strong>₹${Number(p.amount).toLocaleString('en-IN')}</strong> ${esc(p.accountVpa)}</div>
          <div class="macct-tag" style="color:${tone};">${esc(_statusLabel(p.status))}${p.utr ? ' · UTR ' + esc(p.utr) : ''}${p.txnRef ? ' · Txn ' + esc(p.txnRef) : ''}</div>
        </div>
        ${mark}
      </div>`;
    }).join(''));

    setText('gq-observed', 'Reported ₹' + Number(order.observedAmount).toLocaleString('en-IN') +
      ' · Reconciled ₹' + Number(order.reconciledAmount).toLocaleString('en-IN'));

    _renderSharing(order);
    renderSessions();
    _startClocks();
  }

  function paymentLink(order) {
    if (order.status === 'CANCELLED' || order.status === 'RECONCILED') return '';
    if (isLocalHost()) return _hostOn() ? LanHost.linkFor(order) : '';
    if (!isConnected() || !/^[a-f0-9]{32}$/.test(order.token)) return '';
    try {
      const url = new URL(_cfg.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
      return url.origin + url.pathname.replace(/\/+$/, '') + '/o/' + order.token;
    } catch (_) { return ''; }
  }

  function _renderSharing(order) {
    const local = isLocalHost() && order.status !== 'CANCELLED';
    const supported = local && !order.internet && typeof LanHost !== 'undefined' && LanHost.available();
    // Keep an existing payer page up to date after final reconciliation.
    const open = order.status !== 'RECONCILED';
    const running = supported && _hostOn();
    if (running && !order.token) order.token = LanHost.shareOrder(order);
    if (local && !running) order.token = '';
    const link = order.internet ? '' : paymentLink(order);
    if (typeof InternetCheckout !== 'undefined') InternetCheckout.render(order);
    const send = $('gq-send');
    if (send) send.hidden = !!order.internet || !(local && open && _paintedOrderUri);
    setText('gq-link-help', local
      ? 'Only for customers on this Wi-Fi. Send the link privately.'
      : 'Anyone with this link can view and report parts. Customers need access to your gateway.');
    const start = $('gq-host-start');
    if (start) start.style.display = open && supported && !running ? '' : 'none';
    const box = $('gq-host-link');
    if (box) box.style.display = link ? '' : 'none';
    const share = $('gq-host-url');
    const copy = $('gq-host-copy');
    if (share) {
      const canShare = !!(window.AndroidBridge && window.AndroidBridge.shareText);
      share.textContent = canShare ? 'Share payment link' : 'Copy payment link';
      share.onclick = () => _sendLink(order, canShare);
      if (copy) {
        copy.style.display = canShare ? '' : 'none';
        copy.onclick = () => _sendLink(order, false);
      }
    }
  }

  function _sendLink(order, share) {
    // A network change can invalidate the displayed link between polls.
    if (_merchantOrder?.id !== order.id) return;
    const link = paymentLink(_merchantOrder);
    if (!link) {
      _renderSharing(order);
      toast('Check the connection and reopen this order', true);
      return;
    }
    if (share) {
      try {
        const intro = isLocalHost() ? 'Open this payment request on the same Wi-Fi as the merchant.' : 'Open this private payment request.';
        window.AndroidBridge.shareText(intro + ' Check the UPI ID and amount before paying.\n' + link);
        return;
      } catch (_) { /* use the clipboard if sharing is unavailable */ }
    }
    copyTextSafe(link, 'Payment link copied');
  }

  async function gwStartSharing() {
    if (!_merchantOrder || !isLocalHost()) return;
    if (await LanHost.start()) {
      _renderSharing(_merchantOrder);
      if (!_merchantOrder.token) toast('Could not share this order. Use its SplitPay QR.', true);
      else if ($('gq-host-url')) $('gq-host-url').focus();
    }
  }

  async function gwRefresh() {
    if (!_merchantOrder) return;
    const current = _merchantOrder;
    try {
      const fresh = isLocalHost()
        ? LocalHost.get(current.id)
        : await Gateway.fetchOrder(current.token);
      if (_merchantOrder !== current || fresh?.id !== current.id) return;
      if (fresh) { _merchantOrder = fresh; renderMerchantOrder(); }
    } catch (_) { /* keep the last-known view */ }
    gwLoadSessions();
  }

  function _startPolling() {
    _stopPolling();
    _pollTimer = setInterval(() => {
      const onScreen = $('scm3') && $('scm3').classList.contains('active');
      if (!onScreen || !_merchantOrder) return;
      gwRefresh();
    }, 4000);
  }

  function _stopPolling() {
    if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
    _stopClocks();
  }

  function gwNewOrder() {
    releaseOrderQr();
    _stopPolling();
    _clearStatement();
    _merchantOrder = null;
    _sessions = [];
    _sessionsAt = 0;
    merchantEdit();
  }

  async function gwCancelOrder() {
    if (!_merchantOrder) return;
    const ok = window.appConfirm
      ? await appConfirm('Cancel order', 'Close this payment request? Parts already reconciled cannot be cancelled.', 'Cancel order', 'Keep')
      : confirm('Cancel this order?');
    if (!ok) return;
    try {
      _clearStatement();
      _merchantOrder = await Gateway.cancelOrder(_merchantOrder.id);
      await _closeOpenSlots();
      renderMerchantOrder();
      toast('Order cancelled');
      if (_merchantOrder.internet) await InternetCheckout.stop(_merchantOrder);
    } catch (err) {
      toast(err.message, true);
    }
  }

  /** Parse "amount [utr]" (one per line) from a bank statement paste. */
  function parseStatement(text) {
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) throw new Error('Paste at least one statement line');
    if (lines.length > 200) throw new Error('Too many statement lines');
    return lines.map((line, i) => {
      const tokens = line.split(/[,\s]+/).filter(Boolean);
      const amountToken = tokens[0];
      if (!/^\d{1,7}(\.\d{1,2})?$/.test(amountToken)) {
        throw new Error('Line ' + (i + 1) + ': expected "amount [UTR]"');
      }
      const utr = tokens[1];
      if (tokens.length > 2 || (utr && !/^\d{12}$/.test(utr))) {
        throw new Error('Line ' + (i + 1) + ' needs an amount and an optional 12-digit UTR');
      }
      return { amountRupees: amountToken, utr: utr || undefined };
    });
  }

  // ─── STATEMENT IMPORT ─────────────────────────────────────────────

  let _preview = null;
  let _revision = 0;
  let _statement = null;          // { csv } once a file is chosen

  function _statementSource() {
    if (_statement && _statement.csv) return { csv: _statement.csv };
    return { entries: parseStatement(getValue('gq-reconcile')) };   // throws a readable message
  }

  function gwStatementFile(input) {
    if (!canHostOrders()) { toast('Connect the gateway first', true); return; }
    const file = input && input.files && input.files[0];
    if (!file) return;
    _clearStatement();
    const revision = _revision;
    if (file.size > 256 * 1024) {
      toast('That file is larger than 256 KB', true);
      input.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (revision !== _revision) return;
      _statement = { csv: String(reader.result || '') };
      setValue('gq-reconcile', '');
      setText('gq-file-note', file.name + ' · ' + Math.max(1, Math.round(file.size / 1024)) + ' KB');
      gwPreviewStatement();
    };
    reader.onerror = () => toast('Could not read that file', true);
    reader.readAsText(file);
  }

  /** Editing the paste box means the chosen file is no longer the source. */
  function gwStatementEdited() {
    _revision++;
    _preview = null;
    _statement = null;
    setText('gq-file-note', 'Using the pasted lines.');
    setHtml('gq-preview', '');
    setText('gq-preview-summary', '');
    const input = $('gq-csv');
    if (input) input.value = '';
    const btn = $('gq-commit-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Match parts'; }
  }

  function _previewRow(tone, title, detail) {
    return '<div class="macct sm" style="border-color:' + tone + ';">' +
      '<div class="macct-body">' +
        '<div class="macct-upi" style="font-size:0.82rem;">' + title + '</div>' +
        '<div class="macct-tag" style="color:' + tone + ';">' + detail + '</div>' +
      '</div>' +
    '</div>';
  }

  function _rupeesPaise(paise) {
    return '₹' + (Number(paise || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function renderStatementPreview(result) {
    const matched = result.matched || [];
    const ambiguous = result.ambiguous || [];
    const unmatched = result.unmatched || [];
    const warnings = result.warnings || [];

    const rows = [];
    matched.forEach(m => rows.push(_previewRow('var(--ok)',
      _rupeesPaise(m.amountPaise) + ' → part ' + m.partNo,
      'will reconcile' + (m.utr ? ' · UTR ' + esc(m.utr) : ''))));
    ambiguous.slice(0, 25).forEach(a => {
      const candidates = a.candidates || [];
      rows.push(_previewRow('var(--warn, #b45309)',
        _rupeesPaise(a.amountPaise),
        a.repeatedAmount || candidates.length === 1 ? 'Several credits have this amount. Check the UTR.' :
          'ambiguous — parts ' + (candidates.length ? candidates.join(', ') : 'match by amount')));
    });
    unmatched.slice(0, 25).forEach(u => rows.push(_previewRow('var(--ink3)',
      _rupeesPaise(u.amountPaise),
      u.reason === 'REFERENCE_ALREADY_USED' ? 'UTR already matched' : 'no open part matches')));
    warnings.slice(0, 25).forEach(w => rows.push(_previewRow('var(--warn, #b45309)',
      'Line ' + esc(w.line), esc(w.message))));

    setHtml('gq-preview', rows.join(''));
    setText('gq-preview-summary', matched.length + ' will match · ' + ambiguous.length +
      ' ambiguous · ' + unmatched.length + ' unmatched' +
      (warnings.length ? ' · ' + warnings.length + ' unreadable' : '') +
      (result.skipped ? ' · ' + result.skipped + ' skipped' : '') +
      (Math.max(warnings.length, unmatched.length, ambiguous.length) > 25 ? ' · First 25 per issue shown' : ''));

    const btn = $('gq-commit-btn');
    if (btn) {
      btn.disabled = matched.length === 0;
      btn.textContent = matched.length
        ? 'Match ' + matched.length + (matched.length === 1 ? ' part' : ' parts')
        : 'Nothing to match';
    }
  }

  async function gwPreviewStatement() {
    if (!canHostOrders()) { toast('No order host is active', true); return; }
    if (!_merchantOrder) { toast('Open an order first', true); return; }
    let source;
    try { source = _statementSource(); }
    catch (err) { toast(err.message, true); return; }

    const revision = ++_revision;
    _preview = null;
    const id = _merchantOrder.id;
    const btn = $('gq-preview-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Reading…'; }
    try {
      const result = await Gateway.reconcile(_merchantOrder.id, source, { dryRun: true });
      if (revision !== _revision || id !== _merchantOrder?.id) return;
      _preview = { id, source, revision, matches: JSON.stringify(result.matched) };
      renderStatementPreview(result);
    } catch (err) {
      if (revision !== _revision) return;
      toast(err.message, true);
      setHtml('gq-preview', '');
      setText('gq-preview-summary', '');
      const commit = $('gq-commit-btn');
      if (commit) commit.disabled = true;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Preview matches'; }
    }
  }

  function _clearStatement() {
    _revision++;
    _preview = null;
    _statement = null;
    setValue('gq-reconcile', '');
    setText('gq-file-note', '');
    setHtml('gq-preview', '');
    setText('gq-preview-summary', '');
    const input = $('gq-csv');
    if (input) input.value = '';
    const btn = $('gq-commit-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Match parts'; }
  }

  async function gwCommitStatement() {
    if (!canHostOrders()) { toast('No order host is active', true); return; }
    if (!_merchantOrder) { toast('Open an order first', true); return; }
    let source;
    try { source = _statementSource(); }
    catch (err) { toast(err.message, true); return; }

    const btn = $('gq-commit-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Matching…'; }
    try {
      const preview = _preview;
      _preview = null;
      if (!preview || preview.id !== _merchantOrder.id ||
          JSON.stringify(source) !== JSON.stringify(preview.source)) throw new Error('Preview this statement first');
      const check = await Gateway.reconcile(preview.id, source, { dryRun: true });
      if (preview.revision !== _revision) return;
      if (!check.matched.length || preview.matches !== JSON.stringify(check.matched)) {
        throw new Error('The order changed. Preview the matches again.');
      }
      const result = await Gateway.reconcile(preview.id, source, { dryRun: false });
      _ordersAt = 0;
      if (preview.id !== _merchantOrder?.id) return;
      _merchantOrder = result.order;
      renderMerchantOrder();
      _clearStatement();
      const matched = (result.reconciled || []).length;
      const ambiguous = (result.ambiguous || []).length;
      toast('Reconciled ' + matched + (ambiguous ? ' · ' + ambiguous + ' ambiguous' : ''), !matched && !ambiguous);
    } catch (err) {
      toast(err.message, true);
      if (btn) { btn.disabled = true; btn.textContent = 'Match parts'; }
    }
  }

  // ─── BOOT ─────────────────────────────────────────────────────────

  loadConfig();

  return Object.freeze({
    internetPair: (url, key) => invoke('internetPair', [url, key]),
    internetCall: (url, action, body) => invoke('internetCall', [url, action, JSON.stringify(body)]),
    available, isConnected, config, loadConfig, connect, disconnect, test,
    isOrderQr, attachToPayFlow, attachLocalOrder, fetchOrder, claimPart, reportPart, observedCredit, applyHostEvents,
    hostMode, isLocalHost, canHostOrders, setHost, markPartPaid,
    isPlanLocked, _renderOrderLock, seedReported,
    listOrders, renderOrderList, gwOpenOrders, gwLoadOrders, gwOpenOrder,
    createOrder, merchantOrder, observePart, cancelOrder, reconcile,
    renderMerchantOrder, gwSave, gwTest, gwDisconnect, gwCreateOrder,
    gwRefresh, gwNewOrder, gwCancelOrder, gwStartSharing,
    gwStatementFile, gwStatementEdited, gwPreviewStatement, gwCommitStatement, renderStatementPreview,
    gwLoadHomeTotals,
    listSessions, gwLoadSessions, renderSessions, startSlot, slotPaid, cancelSlot, _observeSlot, _closeOpenSlots,
  });
})();

// ─── GLOBALS USED BY index.html MARKUP ─────────────────────────────
function gwSave()        { return Gateway.gwSave(); }
function gwTest()        { return Gateway.gwTest(); }
function gwDisconnect()  { return Gateway.gwDisconnect(); }
function gwCreateOrder() { return Gateway.gwCreateOrder(); }
function gwRefresh()     { return Gateway.gwRefresh(); }
function gwNewOrder()    { return Gateway.gwNewOrder(); }
function gwCancelOrder() { return Gateway.gwCancelOrder(); }
function gwStatementFile(input) { return Gateway.gwStatementFile(input); }
function gwStatementEdited()    { return Gateway.gwStatementEdited(); }
function gwPreviewStatement()   { return Gateway.gwPreviewStatement(); }
function gwCommitStatement()    { return Gateway.gwCommitStatement(); }
function gwOpenOrders()  { return Gateway.gwOpenOrders(); }
function gwLoadHomeTotals(force) { return Gateway.gwLoadHomeTotals(force); }
function gwLoadOrders()  { return Gateway.gwLoadOrders(); }
function gwOpenOrder(id) { return Gateway.gwOpenOrder(id); }
function gwMarkPaid(partNo)   { return Gateway.markPartPaid(partNo); }
function gwStartSharing()    { return Gateway.gwStartSharing(); }
function gwHostLocal()       { return Gateway.setHost('local'); }
function gwHostServer()      { return Gateway.setHost('server'); }
function gwStartSlot(partNo) { return Gateway.startSlot(partNo); }
function gwSlotPaid(partNo)   { return Gateway.slotPaid(partNo); }
function gwCancelSlot(partNo) { return Gateway.cancelSlot(partNo); }
