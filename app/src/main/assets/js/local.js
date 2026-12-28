/* ═══════════════════════════════════════════════════════════════════
   SplitPay — local.js   (load after storage.js, before gateway.js)

   The order host that lives inside this app. With it, a merchant can
   create split orders and run their payment slots with **no server at
   all**: the order book is this phone's localStorage, and the QR carries
   the whole plan (upiqr.js `spq`) so a payer's phone needs no network
   either. A self-hosted laptop gateway stays available for merchants who
   want their order book shared between devices (gateway.js).

   WHAT THIS FILE OWNS
     • orders + parts      PENDING → OBSERVED → RECONCILED
     • slots               one open slot per receiving account, 5 min
                           active / 30 s to confirm, queued parts
                           promoted when a slot closes
     • statement matching  pasted "amount [UTR]" lines, never guessed

   WHAT IT CANNOT DO — and does not pretend to
     With no shared server there is nothing for a payer's phone to report
     to. A credit is evidence when *this* phone's bank-alert listener
     sees it, or when the merchant taps the part. Both only mark a part
     OBSERVED; a bank statement is still the only thing that reconciles.

   A storage error stops publication. Never silently evict a hosted bill.
   ═══════════════════════════════════════════════════════════════════ */

const LocalHost = (() => {
  'use strict';

  const KEY        = 'local_orders';
  const ACTIVE_MS  = 5 * 60 * 1000;
  const CONFIRM_MS = 30 * 1000;
  const OPEN       = ['INITIATED', 'ACTIVE', 'PROCESSING'];

  const _err = (message, code) => Object.assign(new Error(message), { code: code || 'LOCAL_ERROR' });

  // ─── STORAGE ──────────────────────────────────────────────────────

  function _read () {
    try {
      const raw = localStorage.getItem('sp_' + KEY);
      const list = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(list) || list.some(o => !o || typeof o.id !== 'string' || !Array.isArray(o.parts))) throw new Error();
      return list;
    } catch { throw _err('Could not read orders. Keep app data and check phone storage.', 'STORAGE_READ'); }
  }

  function _write (list) {
    try { localStorage.setItem('sp_' + KEY, JSON.stringify(list)); }
    catch { throw _err('Order not saved. Free up phone storage before continuing.', 'STORAGE_WRITE'); }
  }

  function _find (id) {
    return _read().find(o => o.id === id) || null;
  }

  function _put (order) {
    const list = _read();
    const i = list.findIndex(o => o.id === order.id);
    if (i >= 0) list[i] = order; else list.unshift(order);
    _write(list);
  }

  // ─── MONEY / VIEW HELPERS ─────────────────────────────────────────

  const _rupees = paise => (Number(paise || 0) / 100).toFixed(2);

  function _view (order, now) {
    if (!order) return null;
    _settle(order, now || Date.now());
    const parts = order.parts.map(p => ({ ...p, amount: _rupees(p.amountPaise) }));
    const observedPaise = parts
      .filter(p => p.status === 'OBSERVED' || p.status === 'RECONCILED')
      .reduce((a, p) => a + p.amountPaise, 0);
    const reconciledPaise = parts
      .filter(p => p.status === 'RECONCILED')
      .reduce((a, p) => a + p.amountPaise, 0);
    const partsReconciled = parts.filter(p => p.status === 'RECONCILED').length;
    const partsObserved = parts.filter(p => p.status === 'OBSERVED' || p.status === 'RECONCILED').length;

    let status = 'CREATED';
    if (order.cancelled) status = 'CANCELLED';
    else if (partsReconciled === parts.length) status = 'RECONCILED';
    else if (partsObserved > 0) status = 'PARTIALLY_OBSERVED';

    return {
      id: order.id,
      token: '',
      local: true,
      internet: order.internet || null,
      createdAt: new Date(order.createdAt).toISOString(),
      amountPaise: order.amountPaise,
      amount: _rupees(order.amountPaise),
      note: order.note || '',
      merchant: { name: order.merchantName || '' },
      primaryAccount: order.accounts[0],
      accounts: order.accounts.slice(),
      orderUri: order.orderUri,
      status,
      parts,
      partsCount: parts.length,
      partsObserved,
      partsReconciled,
      observedPaise,
      reconciledPaise,
      observedAmount: _rupees(observedPaise),
      reconciledAmount: _rupees(reconciledPaise),
      sessions: (order.sessions || []).map(s => ({ ...s })),
    };
  }

  /** "₹4500" → 450000 paise; whole rupees only, matching the gateway. */
  function _paise (amountRupees) {
    const rupees = Number(amountRupees);
    if (!Number.isFinite(rupees) || !Number.isInteger(rupees) || rupees < 1 || rupees > AMT_MAX) {
      throw _err('Enter an amount between ₹1 and ₹' + AMT_MAX, 'INVALID_AMOUNT');
    }
    return rupees * 100;
  }

  function _newId () {
    const body = Date.now().toString(36).toUpperCase().slice(-6) +
      Math.random().toString(36).slice(2, 5).toUpperCase();
    return 'LO-' + body;
  }

  // ─── ORDERS ───────────────────────────────────────────────────────

  /**
   * Create a merchant order on this phone. The minimum number of equal
   * parts is used and balanced across the accounts, exactly like the
   * gateway's planParts/assignAccounts.
   * @param {{amountRupees:number|string, note?:string,
   *          merchant:{name:string, accounts:string[]}}} input
   */
  function create (input) {
    const amountPaise = _paise(input && input.amountRupees);
    const accounts = UpiQr.cleanList((input.merchant && input.merchant.accounts) || []);
    if (!accounts.length) throw _err('Add at least one UPI account in Receive first', 'NO_ACCOUNTS');

    const totalRupees = amountPaise / 100;
    const count = getMin(totalRupees);
    const split = equalSplit(totalRupees, count);
    const assign = defaultAssign(split, accounts.length);

    const order = {
      id: _newId(),
      createdAt: Date.now(),
      amountPaise,
      note: String((input && input.note) || '').slice(0, 100),
      merchantName: String((input.merchant && input.merchant.name) || '').slice(0, 50),
      accounts,
      cancelled: false,
      parts: split.map((rupees, i) => ({
        partNo: i + 1,
        amountPaise: rupees * 100,
        accountVpa: accounts[assign[i]],
        status: 'PENDING',
        utr: null,
        txnRef: null,
      })),
      sessions: [],
    };

    order.orderUri = UpiQr.buildOrder({
      name: order.merchantName,
      accounts,
      plan: {
        id: order.id,
        createdAt: order.createdAt,
        amountPaise,
        note: order.note,
        parts: order.parts.map(p => [p.amountPaise, accounts.indexOf(p.accountVpa)]),
      },
    });
    if (!order.orderUri) throw _err('Could not build the order QR', 'QR_FAILED');

    _put(order);
    return _view(order);
  }

  /** Newest first, summary shape identical to the gateway's list. */
  function list () {
    const now = Date.now();
    const orders = _read().map(o => { _settle(o, now); return o; });
    const view = orders.map(o => _view(o, now));
    return {
      orders: view.map(o => ({
        id: o.id, createdAt: o.createdAt, amount: o.amount, amountPaise: o.amountPaise,
        note: o.note, status: o.status, partsCount: o.partsCount,
        partsObserved: o.partsObserved, partsReconciled: o.partsReconciled,
        observedPaise: o.observedPaise, reconciledPaise: o.reconciledPaise,
        parts: o.parts,
      })),
    };
  }

  function get (id) {
    const order = _find(id);
    if (!order) throw _err('That order is not on this phone', 'NOT_FOUND');
    return _view(order);
  }

  function _edit (id, fn) {
    const order = _find(id);
    if (!order) throw _err('That order is not on this phone', 'NOT_FOUND');
    _settle(order, Date.now());
    const result = fn(order);
    _put(order);
    return result;
  }

  /** A credit seen by this phone's bank-alert listener: an alert, not proof. */
  function observe (id, partNo, utr) {
    return _edit(id, order => {
      if (order.cancelled) throw _err('Order is cancelled', 'ORDER_CLOSED');
      const part = order.parts.find(p => p.partNo === partNo);
      if (!part) throw _err('No such part', 'NO_PART');
      if (part.status === 'RECONCILED') return _view(order);
      part.status = 'OBSERVED';
      if (utr && !part.utr) part.utr = String(utr).slice(0, 35);
      _closeSlotFor(order, partNo, 'OBSERVED_SUCCESS');
      return _view(order);
    });
  }

  function cancel (id) {
    return _edit(id, order => {
      if (order.cancelled) throw _err('Order is already cancelled', 'ALREADY_CANCELLED');
      if (order.parts.some(p => p.status === 'RECONCILED')) throw _err('This request has bank matches and cannot be cancelled', 'ALREADY_RECONCILED');
      order.cancelled = true;
      order.sessions.forEach(s => {
        if (OPEN.includes(s.status)) s.status = 'CANCELLED';
      });
      return _view(order);
    });
  }

  // ─── SLOTS ────────────────────────────────────────────────────────

  function _openSlot (order, accountVpa) {
    return order.sessions.find(s => s.accountVpa === accountVpa && OPEN.includes(s.status)) || null;
  }

  function _activate (session, now) {
    session.status = 'ACTIVE';
    session.expiresAt = new Date(now + ACTIVE_MS).toISOString();
    session.processingExpiresAt = null;
  }

  /** Promote the oldest queued slot for any account that is now free. */
  function _promote (order, now) {
    const busy = new Set(order.sessions
      .filter(s => OPEN.includes(s.status) && s.status !== 'INITIATED')
      .map(s => s.accountVpa));
    order.sessions
      .filter(s => s.status === 'INITIATED' && !busy.has(s.accountVpa))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .forEach(s => _activate(s, now));
  }

  /** Expiry is evaluated on read, as on the gateway (there is no timer daemon). */
  function _settle (order, now) {
    let closed = false;
    for (const s of order.sessions) {
      if (s.status === 'ACTIVE' && Date.parse(s.expiresAt) <= now) {
        s.status = 'EXPIRED';
        s.expiresAt = null;
        closed = true;
      } else if (s.status === 'PROCESSING' && Date.parse(s.processingExpiresAt) <= now) {
        s.status = 'FAILED';
        s.processingExpiresAt = null;
        closed = true;
      }
    }
    if (closed) _promote(order, now);
  }

  function _closeSlotFor (order, partNo, status) {
    const s = order.sessions.find(x => x.partNo === partNo && OPEN.includes(x.status));
    if (!s) return;
    s.status = status;
    s.expiresAt = null;
    s.processingExpiresAt = null;
    _promote(order, Date.now());
  }

  function sessions (id) {
    const order = _find(id);
    if (!order) throw _err('That order is not on this phone', 'NOT_FOUND');
    _settle(order, Date.now());
    _put(order);
    return { sessions: order.sessions.map(s => ({ ...s })) };
  }

  function startSession (id, partNo) {
    return _edit(id, order => {
      if (order.cancelled) throw _err('This order is cancelled', 'ORDER_CLOSED');
      const part = order.parts.find(p => p.partNo === partNo);
      if (!part) throw _err('No such part', 'NO_PART');
      if (order.sessions.some(s => s.partNo === partNo)) {
        throw _err('This part already had a slot — a part gets one attempt', 'SESSION_EXISTS');
      }
      const now = Date.now();
      const session = {
        id: 'lse_' + now.toString(36) + Math.random().toString(36).slice(2, 8),
        orderId: order.id,
        partNo,
        accountVpa: part.accountVpa,
        amountPaise: part.amountPaise,
        status: 'INITIATED',
        createdAt: new Date(now).toISOString(),
        expiresAt: null,
        processingExpiresAt: null,
      };
      const busy = _openSlot(order, part.accountVpa);
      order.sessions.push(session);
      if (!busy) _activate(session, now);
      return { session: { ...session }, order: _view(order) };
    });
  }

  function sessionAction (sessionId, action) {
    const order = _read().find(o => (o.sessions || []).some(s => s.id === sessionId));
    if (!order) throw _err('That slot is not on this phone', 'NOT_FOUND');
    const now = Date.now();
    _settle(order, now);

    const session = order.sessions.find(s => s.id === sessionId);
    if (!session || !OPEN.includes(session.status)) throw _err('That slot is already closed', 'SESSION_CLOSED');

    if (action === 'paid') {
      if (session.status !== 'ACTIVE') throw _err('The slot is not active yet', 'SESSION_NOT_ACTIVE');
      session.status = 'PROCESSING';
      session.processingExpiresAt = new Date(now + CONFIRM_MS).toISOString();
    } else if (action === 'observed') {
      session.status = 'OBSERVED_SUCCESS';
    } else if (action === 'failed') {
      session.status = 'FAILED';
    } else if (action === 'cancel') {
      session.status = 'CANCELLED';
    } else {
      throw _err('Unknown slot action', 'BAD_ACTION');
    }
    session.expiresAt = null;
    session.processingExpiresAt = session.status === 'PROCESSING' ? session.processingExpiresAt : null;
    _promote(order, now);
    _put(order);
    return { session: { ...session }, order: _view(order) };
  }

  // ─── STATEMENT MATCHING ───────────────────────────────────────────

  /**
   * Match pasted entries ({amountRupees, utr}) against open parts.
   * A UTR resolves equal-amount parts; without one, more than one
   * candidate is reported as ambiguous and left untouched.
   */
  function reconcile (id, entries, dryRun) {
    const book = _read();
    const order = book.find(o => o.id === id);
    if (!order) throw _err('That order is not on this phone', 'NOT_FOUND');
    if (order.cancelled) throw _err('This order is cancelled', 'ORDER_CLOSED');
    if (!Array.isArray(entries) || !entries.length) throw _err('Paste at least one statement line');

    const matched = [];
    const ambiguous = [];
    const unmatched = [];
    const taken = new Set();
    const booked = new Set();
    for (const bill of book) {
      for (const part of bill.parts) {
        if (part.status === 'RECONCILED' && part.utr) booked.add(part.utr);
      }
    }

    for (const entry of entries) {
      const rupees = Number(String(entry.amountRupees || '').replace(/,/g, ''));
      const paise = entry.amountPaise == null ? Math.round(rupees * 100) : Number(entry.amountPaise);
      if (!Number.isSafeInteger(paise) || paise <= 0) throw _err('Check the credit amount');
      const utr = entry.utr ? String(entry.utr) : '';

      if (utr && !/^\d{12}$/.test(utr)) throw _err('UTR must have 12 digits', 'INVALID_UTR');
      let candidates = order.parts.filter(p =>
        (!p.utr || !utr || p.utr === utr) &&
        (!entry.accountVpa || p.accountVpa.toLowerCase() === entry.accountVpa.trim().toLowerCase()) &&
        (p.status === 'PENDING' || p.status === 'OBSERVED') &&
        p.amountPaise === paise && !taken.has(p.partNo));

      if (candidates.length > 1 && utr) {
        const exact = candidates.filter(p => p.utr === utr);
        if (exact.length === 1) candidates = exact;
      }

      if (entry.repeatedAmount && candidates.length && !(utr && candidates[0].utr === utr)) {
        ambiguous.push({ amountPaise: paise, candidates: candidates.map(p => p.partNo), repeatedAmount: true });
        continue;
      }
      if (candidates.length === 1) {
        const part = candidates[0];
        const reference = utr || part.utr;
        if (reference && booked.has(reference)) {
          unmatched.push({ amountPaise: paise, reason: 'REFERENCE_ALREADY_USED' });
          continue;
        }
        if (reference) booked.add(reference);
        taken.add(part.partNo);
        matched.push({ partNo: part.partNo, amountPaise: part.amountPaise, utr: utr || part.utr || '' });
        if (!dryRun) {
          part.status = 'RECONCILED';
          if (utr) part.utr = utr;
          _closeSlotFor(order, part.partNo, 'OBSERVED_SUCCESS');
        }
      } else if (candidates.length > 1) {
        ambiguous.push({ amountPaise: paise, candidates: candidates.map(p => p.partNo) });
      } else {
        unmatched.push({ amountPaise: paise });
      }
    }

    if (!dryRun && matched.length) _write(book);
    const view = _view(order);
    return dryRun
      ? { matched, ambiguous, unmatched, warnings: [], order: view }
      : { matched, ambiguous, unmatched, warnings: [], order: view, reconciled: matched };
  }

  // ─── PAYER: A SCANNED LOCAL PLAN ──────────────────────────────────

  /**
   * The plan parsed out of a merchant's QR. It is applied as-is: the
   * merchant decides the parts, not the payer's local split math.
   */
  function planFromScan (localOrder, scanned) {
    if (!localOrder || !Array.isArray(localOrder.parts)) return null;
    if (scanned && scanned.pa &&
        String(scanned.pa).toLowerCase() !== String(localOrder.primaryAccount).toLowerCase()) {
      return null;
    }
    return localOrder;
  }

  return Object.freeze({
    create, list, get, observe, cancel,
    setInternet(id, link) {
      return _edit(id, order => {
        if (link && order.cancelled) throw _err('Order is cancelled', 'ORDER_CLOSED');
        order.internet = link;
        return _view(order);
      });
    },
    sessions, startSession, sessionAction, reconcile, planFromScan,
    // Test-only helpers keep the constants and settle logic honest.
    _settle, _view, ACTIVE_MS, CONFIRM_MS, OPEN,
  });
})();
