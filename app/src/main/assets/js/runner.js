/* ═══════════════════════════════════════════════════════════════════
   SplitPay — runner.js  (v2)
   Auto-mode runner, manual-mode runner, QR overlay, finish screen.

   v2 changes:
     • DOM writes go through dom.js (setText, show, hide, etc.)
     • FSM.go() drives screen transitions instead of raw goTo()
     • EventBus emits PAY_START, PAY_PART_DONE, PAY_COMPLETE
     • Storage saves UPI + amount on sequence completion
     • Validator.splitPlan() guards startPay() pre-flight check
     • Native bridge reports events via AndroidBridge if available
   ═══════════════════════════════════════════════════════════════════ */

// ─── UPI LINK ─────────────────────────────────────────────────────

/**
 * @param part  1-based part number. The receiving UPI ID comes from
 *              payeeFor() so multi-account merchants get each part
 *              sent to its own assigned account.
 */
function mkLink(amt, part, ref) {
  const payee = payeeFor(part - 1);
  const params = new URLSearchParams();
  params.set('pa', payee);

  // Payee name: if provided, use it; otherwise use the handle from the UPI ID.
  // Never default to 'Merchant' as it triggers bank anti-spoofing flags for personal VPAs.
  const cleanName = (S.name && S.name.trim()) ? S.name.trim() : (payee.split('@')[0] || '');
  if (cleanName) {
    params.set('pn', cleanName.slice(0, 50));
  }

  // Exact 2-decimal amount. 'cu' is omitted: INR is the UPI default, and the
  // canonical link shape (UpiLinkBuilder.kt) leaves it out too.
  params.set('am', amt.toFixed(2));

  // Transaction note: strictly alphanumeric + spaces to avoid bank switch parser rejection
  const baseNote = (S.note && S.note.trim()) ? S.note.trim().replace(/[^a-zA-Z0-9 ]/g, ' ').trim() : '';
  const partSuffix = S.splits.length > 1 ? ('Part ' + part + ' of ' + S.splits.length) : '';
  const finalNote = [baseNote, partSuffix].filter(Boolean).join(' ') || ('Part ' + part);
  params.set('tn', finalNote.slice(0, 50));

  // NOTE: 'tr' (Transaction Reference) is deliberately NOT added to the upi:// link.
  // NPCI reserves 'tr' strictly for registered merchant acquirers. Passing an arbitrary
  // reference (like LGR...) causes NPCI and bank switches to reject the payment after UPI PIN entry.
  // S.refs is preserved inside SplitPay for local receipts and auditing.

  // Only preserve merchant category code (mc) if present from scanned QR.
  // NEVER copy dynamic parameters ('sign', 'mode', 'orgid', 'tid', 'tr') from a scanned QR,
  // because modifying the original QR amount invalidates the cryptographic signature.
  if (S.upiParams && S.upiParams.mc && /^\d{4}$/.test(S.upiParams.mc)) {
    params.set('mc', S.upiParams.mc);
  }

  return 'upi://pay?' + params.toString();
}

/**
 * PAY (fraud-warning fix).
 *
 * Open a UPI link through the native bridge whenever it's available.
 * The native side launches the chosen UPI app with an explicit package
 * name (when a default app is set in Settings → UPI App) and AWAITS the
 * transaction result — the exact combination Google's UPI integration
 * guide requires, and the only one that stops GPay / PhonePe / Paytm /
 * BHIM showing the red "possible fraud / third-party app" warning.
 *
 * Falls back to an <a> click in a plain browser / PWA context.
 */
function createAttemptId(part) {
  return 'sp-' + Date.now().toString(36) + '-' + part + '-' +
    Math.random().toString(36).slice(2, 8);
}

function payUpi(link, attemptId = S.activeAttemptId) {
  if (window.AndroidBridge && window.AndroidBridge.payWithUpi) {
    try { AndroidBridge.payWithUpi(link, attemptId || ''); return true; } catch (e) { /* fall through */ }
  }
  const a = Object.assign(document.createElement('a'), { href: link });
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  return false;
}

/**
 * Runner pay-button label.
 *
 * Shows the UPI app that will actually open — "Pay with Google Pay" —
 * when a default app is chosen in Settings → UPI App for Payments, and
 * the generic "Open UPI App" when set to Ask every time (the system
 * chooser decides there). Falls back silently in a browser/PWA.
 *
 * Called from runPart() (each part), startPay() (plan → runner), and
 * bridge.js after the user changes their default app in Settings so an
 * already-visible button never shows a stale app name.
 */
function refreshPayBtnLabel() {
  const el = document.getElementById('a-link-txt');
  if (!el) return;
  let name = '';
  const bridge = window.AndroidBridge;
  if (bridge && bridge.getPreferredUpiAppName) {
    try { name = bridge.getPreferredUpiAppName() || ''; } catch (e) { name = ''; }
  }
  el.textContent = name ? 'Pay with ' + name : 'Open UPI App';
}

// ─── START ────────────────────────────────────────────────────────

function startPay() {
  const r = Validator.splitPlan(S.splits, S.total, S.splitMode);
  if (!r.ok) { toast(r.msg, true); return; }

  // Connected-mode order: never run a plan that has drifted from the
  // merchant's server-side parts — those are the transactions they will
  // be reconciling against a bank statement.
  if (S.order && Array.isArray(S.order.parts)) {
    const expected = S.order.parts.map(p => Math.round(p.amountPaise / 100)).join(',');
    if (expected !== S.splits.join(',')) {
      toast('This merchant order changed — scan its QR again', true);
      return;
    }
  }
  if (!FSM.can(S.mode === 'auto' ? FSM.ST.AUTO : FSM.ST.MANUAL)) {
    toast('Sequence already running', true); return;
  }

  syncAssign();                       // multi-account: guarantee a valid part → account map
  haptic('heavy');
  S.turbo    = $('turbo-chk')?.checked ?? true;
  S.cur      = 0;
  S.running  = true;
  S.awaiting = false;
  S.activeAttemptId = '';
  S.paid     = S.splits.map(() => false);
  S.failed   = S.splits.map(() => false);
  S.paymentStatus = S.splits.map(() => 'pending');
  S.refs     = S.splits.map((_, i) => makeRef(i + 1));
  S.evidence = S.splits.map(() => null);   // fresh run, fresh evidence
  S.resumeLock = false;                    // a new run owns its plan
  persistRun();                            // survives a force-stop (WS-3)

  EventBus.emit(EV.PAY_START, {
    total: S.total, parts: S.splits.length, mode: S.mode,
  });

  // Notify native layer
  if (window.AndroidBridge?.onPaymentStarted) {
    try { AndroidBridge.onPaymentStarted(S.total, S.splits.length, S.mode); }
    catch (_) {}
  }

  if (S.mode === 'auto') {
    setText('a-lbl', S.turbo ? 'Turbo Sequence' : 'Auto Progress');
    FSM.go(FSM.ST.AUTO);
    buildDots('a-dots');
    refreshPayBtnLabel();
    runPart(0);
  } else {
    FSM.go(FSM.ST.MANUAL);
    buildDots('m-dots');
    buildManualList();
    setText('mr-count', '0/' + S.splits.length);
  }
}

// ─── RUN PERSISTENCE (WS-3) ───────────────────────────────────────
//
// One unfinished run is kept in localStorage. The record is a snapshot of
// the plan plus each part's outcome and evidence — never a secret. It is
// written on every transition and cleared when the run ends or is cancelled.

/** A saved run older than this is treated as abandoned. */
const RUN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Snapshot the current run for storage. */
function runRecord() {
  const prev = Storage.pendingRun;
  return {
    version: 1,
    id: (prev && prev.id) || 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    ts: (prev && prev.ts) || Date.now(),
    updatedAt: Date.now(),
    orderId: S.order && S.order.id ? S.order.id : '',
    orderToken: S.order && S.order.token ? S.order.token : '',
    upi: S.upi, name: S.name, note: S.note,
    total: S.total,
    splits: S.splits.slice(),
    assign: S.assign.slice(),
    payees: S.payees.slice(),
    refs: S.refs.slice(),
    splitMode: S.splitMode,
    mode: S.mode,
    parts: S.splits.map((amt, i) => ({
      amount: amt,
      status: S.paid[i] ? 'paid' : S.failed[i] ? 'failed' :
        ['launched','returned'].includes(S.paymentStatus[i]) ? 'review' : 'pending',
      to: S.payees.length > 1 ? payeeFor(i) : null,
      txnRef: (S.evidence[i] && S.evidence[i].txnRef) || null,
      approvalRef: (S.evidence[i] && S.evidence[i].approvalRef) || null,
      at: (S.evidence[i] && S.evidence[i].at) || null,
    })),
  };
}

/** Write the current run. No-op when no sequence is running. */
function persistRun() {
  if (!S.running || !S.splits.length) return;
  try { Storage.pendingRun = runRecord(); } catch (_) { /* quota / private mode */ }
}

function clearPersistedRun() {
  try { Storage.clearPendingRun(); } catch (_) {}
}

/** Shape, age and at-least-one-open-part check. */
function runIsResumable(rec) {
  if (!rec || rec.version !== 1) return false;
  if (!Number.isInteger(rec.total) || rec.total <= 0 || rec.total > AMT_MAX) return false;
  if (!Array.isArray(rec.splits) || !rec.splits.length) return false;
  if (!rec.splits.every(a => Number.isInteger(a) && a >= 1 && a <= MAX_PART)) return false;
  if (rec.splits.reduce((a, v) => a + v, 0) !== rec.total) return false;
  if (!Array.isArray(rec.parts) || rec.parts.length !== rec.splits.length) return false;
  if (!rec.parts.some(p => p && p.status !== 'paid' && p.status !== 'failed')) return false;
  const age = Date.now() - Number(rec.updatedAt || rec.ts || 0);
  return Number.isFinite(age) && age >= 0 && age < RUN_MAX_AGE_MS;
}

/** Index of the first part that is neither paid nor failed. */
function firstOpenPart(rec) {
  return rec.parts.findIndex(p => !p || (p.status !== 'paid' && p.status !== 'failed'));
}

function _runPaidCount(rec) {
  return rec.parts.filter(p => p && p.status === 'paid').length;
}

function _runAge(rec) {
  const mins = Math.max(0, Math.round(
    (Date.now() - Number(rec.updatedAt || rec.ts || Date.now())) / 60000));
  if (mins < 1)  return 'just now';
  if (mins < 60) return mins + ' min ago';
  return Math.round(mins / 60) + ' h ago';
}

function _showResumeBanner(rec) {
  const el = $('resume-banner');
  if (!el) return;
  setText('resume-sub', _runPaidCount(rec) + ' of ' + rec.parts.length +
    ' parts already marked paid · ₹' + rec.total.toLocaleString('en-IN') +
    ' · saved ' + _runAge(rec));
  el.style.display = '';
}

function _hideResumeBanner() {
  const el = $('resume-banner');
  if (el) el.style.display = 'none';
}

/**
 * Restore a saved plan into the normal screens and show the banner. The
 * sequence is NOT started: the payer chooses Resume or Discard.
 */
function restoreRunPlan(rec) {
  resetState();
  S.total      = rec.total;
  S.upi        = String(rec.upi || '');
  S.name       = String(rec.name || '');
  S.note       = String(rec.note || '');
  S.payees     = Array.isArray(rec.payees) && rec.payees.length ? rec.payees.slice() : [S.upi];
  S.splits     = rec.splits.slice();
  S.assign     = Array.isArray(rec.assign) && rec.assign.length === S.splits.length
    ? rec.assign.slice() : [];
  S.assignManual = S.assign.length === S.splits.length;
  S.refs       = Array.isArray(rec.refs) && rec.refs.length === S.splits.length
    ? rec.refs.slice() : S.splits.map((_, i) => makeRef(i + 1));
  S.splitMode  = rec.splitMode === 'random' ? 'random' : 'equal';
  S.customParts = S.splits.length;
  S.mode       = rec.mode === 'manual' ? 'manual' : 'auto';
  S.resumeLock = true;
  syncAssign();

  // A connected-mode order keeps its lock and token; the parts are rebuilt
  // from the saved amounts so startPay()'s drift check still applies.
  if (rec.orderId && rec.orderToken) {
    S.order = {
      id: rec.orderId,
      token: rec.orderToken,
      status: 'CREATED',
      merchantName: S.name,
      parts: S.splits.map((amt, i) => ({
        partNo: i + 1,
        amountPaise: amt * 100,
        accountVpa: payeeFor(i),
        status: 'PENDING',
      })),
    };
  }

  // Make the payee / amount / plan screens agree with the restored plan.
  setValue('iupi', S.upi);
  setValue('iname', S.name);
  setValue('iamt', String(S.total));
  setValue('inote', S.note);
  const tc = $('turbo-chk');
  if (tc) tc.checked = Storage.turboDefault;
  upiTab('type');
  renderPayeeNote();
  pickMode(S.mode);
  toggleClass('st-eq',  'on', S.splitMode === 'equal');
  toggleClass('st-rnd', 'on', S.splitMode === 'random');
  toggleVis('reshuffle-btn', S.splitMode === 'random');
  setText('sc-val', String(S.customParts));
  renderPreview();
  _showResumeBanner(rec);

  if (FSM.state === FSM.ST.PAYEE)  FSM.go(FSM.ST.AMOUNT);
  if (FSM.state === FSM.ST.AMOUNT) FSM.go(FSM.ST.PLAN);
  goTo(FSM.screen);
}

/** Called once at boot from index.html. */
function bootPendingRun() {
  let rec = null;
  try { rec = Storage.pendingRun; } catch (_) { return false; }
  if (!rec) return false;
  if (!runIsResumable(rec)) { clearPersistedRun(); return false; }
  restoreRunPlan(rec);
  return true;
}

/** Paint saved outcomes onto the manual ledger rows. */
function _restoreManualRows() {
  S.splits.forEach((_, i) => {
    const item = $('mi' + i);
    if (!item) return;
    item.className = 'mi';
    if (S.paid[i] || S.failed[i]) setHtml('mia' + i, '');
    if (S.paid[i]) {
      item.classList.add('ok');
      setHtml('mn' + i, '<svg class="icn icn-sm" style="display:inline-block;"><use href="#ic-check"></use></svg>');
    } else if (S.failed[i]) {
      item.classList.add('fail');
      setHtml('mn' + i, '<svg class="icn icn-sm" style="display:inline-block;"><use href="#ic-x"></use></svg>');
    }
  });
  const idx = S.cur;
  const ni  = $('mi' + idx);
  if (ni) {
    ni.classList.add('cur');
    ni.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  setHtml('mia' + idx, _mActions(idx, mkLink(S.splits[idx], idx + 1, S.refs[idx])));
}

/**
 * Resume from the banner. Restores outcomes and opens the runner at the
 * first open part. It NEVER launches a UPI app: the payer taps Pay.
 */
function resumeRun() {
  let rec = null;
  try { rec = Storage.pendingRun; } catch (_) {}
  if (!rec || !runIsResumable(rec)) {
    _hideResumeBanner();
    toast('That saved run is no longer available', true);
    reset();
    return;
  }
  haptic('medium');
  _hideResumeBanner();

  const idx = firstOpenPart(rec);
  S.paid          = rec.parts.map(p => !!(p && p.status === 'paid'));
  S.failed        = rec.parts.map(p => !!(p && p.status === 'failed'));
  S.paymentStatus = rec.parts.map(p =>
    p && p.status === 'paid' ? 'confirmed' : p && p.status === 'failed' ? 'failed' : 'pending');
  S.evidence = rec.parts.map(p => (p && (p.txnRef || p.approvalRef))
    ? { txnRef: p.txnRef || '', approvalRef: p.approvalRef || '', status: 'SUCCESS', at: p.at || rec.ts }
    : null);
  S.cur = idx;
  S.running = true;
  S.awaiting = false;
  S.activeAttemptId = '';
  S.mPendingIdx = -1;

  // Only parts the old session never reported may be claimed now.
  if (S.order && typeof Gateway !== 'undefined' && Gateway.seedReported) {
    Gateway.seedReported(S.order, S.paid.map((ok, i) => (ok ? i + 1 : 0)).filter(Boolean));
  }
  persistRun();

  if (S.mode === 'manual') {
    FSM.go(FSM.ST.MANUAL);
    buildDots('m-dots');
    buildManualList();
    _restoreManualRows();
    setText('mr-count', S.paid.filter(Boolean).length + '/' + S.splits.length);
  } else {
    FSM.go(FSM.ST.AUTO);
    buildDots('a-dots');
    refreshPayBtnLabel();
    runPart(idx);          // populates the screen; does not open a UPI app
  }
  if (rec.parts[idx].status === 'review' || S.evidence[idx]) {
    S.paymentStatus[idx] = 'returned';
    if (S.mode === 'manual') S.mPendingIdx = idx;
    persistRun();
    showConfirmSheet('Check part ' + (idx + 1), 'Check ₹' + S.splits[idx].toLocaleString('en-IN') +
      ' to ' + payeeFor(idx) + ' in your bank history. If pending, wait before retrying.', S.mode);
  } else toast('Resumed at part ' + (idx + 1) + ' of ' + S.splits.length);
}

/** Throw the saved run away and start over. */
function discardRun() {
  haptic('light');
  clearPersistedRun();
  S.resumeLock = false;
  _hideResumeBanner();
  reset();
  toast('Saved run discarded');
}

// ─── DOT PROGRESS ─────────────────────────────────────────────────

function buildDots(id) {
  const c = $(id);
  if (!c) return;
  c.innerHTML = '';
  const frag = document.createDocumentFragment();
  S.splits.forEach((_, i) => {
    const d = document.createElement('div');
    d.className = 'dot' + (i === 0 ? ' cur' : '');
    d.id = id + '-d' + i;
    frag.appendChild(d);
  });
  c.appendChild(frag);
}

function refreshDots(id) {
  S.splits.forEach((_, i) => {
    const d = $(id + '-d' + i);
    if (!d) return;
    d.className = 'dot';
    if      (S.paid[i])   d.classList.add('ok');
    else if (S.failed[i]) d.classList.add('fail');
    else if (i === S.cur)  d.classList.add('cur');
  });
}

// ─── QR ───────────────────────────────────────────────────────────

let _currentQrLink = '';
let _currentQrUpi = '';
let _currentQrPart = 0;

function drawQR(link) {
  const box = $('qr-box');
  if (!box) return;
  _currentQrLink = link;
  box.innerHTML = '';
  new QRCode(box, {
    text: link, width: 200, height: 200,
    colorDark: '#000000', colorLight: '#ffffff',
    correctLevel: QRCode.CorrectLevel.M,
  });
  openModal('qr-modal');
}

function qrPngData() {
  const box = $('qr-box');
  const canvas = box && box.querySelector('canvas');
  const image = box && box.querySelector('img');
  if (!canvas && !image) return '';

  const qrSize = 520;
  const poster = document.createElement('canvas');
  poster.width = 720;
  poster.height = 900;
  const ctx = poster.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, poster.width, poster.height);
  ctx.fillStyle = '#191d25';
  ctx.textAlign = 'center';
  ctx.font = '700 38px Georgia, serif';
  ctx.fillText('SplitPay Payment', poster.width / 2, 58);

  const amount = S.splits[_currentQrPart];
  ctx.font = '700 52px Georgia, serif';
  ctx.fillText(amount != null ? '₹' + amount.toLocaleString('en-IN') : 'UPI Payment', poster.width / 2, 124);
  ctx.fillStyle = '#596273';
  ctx.font = '400 24px Arial, sans-serif';
  ctx.fillText('Scan this QR with any UPI app', poster.width / 2, 164);

  const drawQr = source => {
    const size = source.width || source.naturalWidth || 200;
    const height = source.height || source.naturalHeight || 200;
    const scale = Math.min(qrSize / size, qrSize / height);
    const w = size * scale;
    const h = height * scale;
    ctx.drawImage(source, (poster.width - w) / 2, 190, w, h);
  };
  drawQr(canvas || image);

  const rows = [
    ['Payee', S.name || 'Merchant'],
    ['UPI ID', _currentQrUpi || payeeFor(_currentQrPart)],
    ['Part', S.splits.length > 1 ? `${_currentQrPart + 1} of ${S.splits.length}` : 'Single payment'],
    ['Reference', S.refs[_currentQrPart] || ''],
    ['Note', S.note || ''],
  ].filter(([, value]) => value);
  let y = 770;
  ctx.textAlign = 'left';
  ctx.font = '600 20px Arial, sans-serif';
  rows.forEach(([label, value]) => {
    ctx.fillStyle = '#596273';
    ctx.fillText(label, 48, y);
    ctx.fillStyle = '#191d25';
    ctx.font = '400 20px Arial, sans-serif';
    const text = String(value).slice(0, 62);
    ctx.fillText(text, 190, y);
    ctx.font = '600 20px Arial, sans-serif';
    y += 27;
  });
  return poster.toDataURL('image/png');
}

function qrFileName() {
  return 'splitpay-payment-' + (S.refs[_currentQrPart] || 'qr') + '.png';
}

function shareCurrentQR() {
  haptic('light');
  const data = qrPngData();
  if (!data) { toast('QR is not ready yet', true); return; }
  const name = qrFileName();
  if (window.AndroidBridge?.shareImage) {
    try { AndroidBridge.shareImage(data.split(',')[1], name); return; } catch (_) {}
  }
  toast('Use Save QR to share the image', true);
}

function saveCurrentQR() {
  haptic('light');
  const data = qrPngData();
  if (!data) { toast('QR is not ready yet', true); return; }
  const name = qrFileName();
  if (window.AndroidBridge?.saveImage) {
    try { AndroidBridge.saveImage(data.split(',')[1], name); return; } catch (_) {}
  }
  const a = Object.assign(document.createElement('a'), { href: data, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  toast('QR image saved');
}

function copyCurrentUpi() {
  haptic('light');
  const upi = _currentQrUpi || payeeFor(S.cur);
  try {
    if (window.AndroidBridge?.copyToClipboard) {
      AndroidBridge.copyToClipboard(upi);
      toast('UPI ID copied');
      return;
    }
    navigator.clipboard.writeText(upi).then(
      () => toast('UPI ID copied'),
      () => toast('Could not copy UPI ID', true)
    );
  } catch (_) {
    toast('Could not copy UPI ID', true);
  }
}

function openCurQR() {
  haptic('light');
  _currentQrPart = S.cur;
  _currentQrUpi = payeeFor(S.cur);
  drawQR(mkLink(S.splits[S.cur], S.cur + 1, S.refs[S.cur]));
}
function showManualQR(i) {
  haptic('light');
  _currentQrPart = i;
  _currentQrUpi = payeeFor(i);
  drawQR(mkLink(S.splits[i], i + 1, S.refs[i]));
}

// ─── AUTO MODE ────────────────────────────────────────────────────

function runPart(i) {
  if (i >= S.splits.length) { finish(); return; }
  S.cur = i;
  const amt = S.splits[i];
  const ref = S.refs[i];

  setTexts({
    'a-count': (i + 1) + '/' + S.splits.length,
    'a-ppart': 'Part ' + (i + 1) + ' of ' + S.splits.length,
    'a-pamt':  '₹' + amt.toLocaleString('en-IN'),
    'a-psub':  'of ₹' + S.total.toLocaleString('en-IN') + ' total',
  });
  setHref('a-link', mkLink(amt, i + 1, ref));
  toggleVis('a-pto', S.payees.length > 1);
  setText('a-pto-val', payeeFor(i));
  refreshPayBtnLabel();

  show('a-paybig'); hide('a-retry'); hide('a-cd'); hide('a-ts');
  refreshDots('a-dots');
  S.awaiting = false;
  S.activeAttemptId = '';
  S.paymentStatus[i] = 'pending';
}

// A rendered button is not a payment attempt. Arm exactly once per handoff.
function beginAttempt(i) {
  if (!S.running || S.awaiting || i !== S.cur || S.paid[i] || !S.splits[i]) return false;
  if (S.paymentStatus[i] === 'returned') {
    showConfirmSheet('Check part ' + (i + 1), 'Check ₹' + S.splits[i].toLocaleString('en-IN') +
      ' to ' + payeeFor(i) + ' in your bank history. Only retry a failed transfer.', S.mode);
    return false;
  }
  S.failed[i] = false;
  S.activeAttemptId = createAttemptId(i + 1);
  S.awaiting = true;
  S.paymentStatus[i] = 'launched';
  S.evidence[i] = null;
  if (S.mode === 'manual') S.mPendingIdx = i;
  persistRun();
  return true;
}

function onOpen(event) {
  event?.preventDefault();
  if (!beginAttempt(S.cur)) return;
  haptic('light');
  payUpi(mkLink(S.splits[S.cur], S.cur + 1, S.refs[S.cur]));
}
function markCurDone() { haptic('medium'); doAutoConfirm(true); }
function retryCur() { onOpen(); }

/** Returning focus is never evidence of success. Give the native result priority. */
function onVisReturn() {
  if (!S.awaiting || !S.running) return;
  const attempt = S.activeAttemptId;
  const idx = S.mode === 'manual' ? S.mPendingIdx : S.cur;
  if (idx < 0) return;
  setTimeout(() => {
    if (!S.running || !S.awaiting || S.activeAttemptId !== attempt || S.paid[idx]) return;
    S.awaiting = false;
    S.paymentStatus[idx] = 'returned';
    persistRun();
    showConfirmSheet('Check part ' + (idx + 1),
      'Verify ₹' + S.splits[idx].toLocaleString('en-IN') + ' to ' + payeeFor(idx) +
      ' in your bank history. If pending, wait before retrying.', S.mode);
  }, 500);
}

// Passive listeners for maximum scroll performance
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') onVisReturn(); else closeCam();
}, { passive: true });
window.addEventListener('focus', onVisReturn, { passive: true });

function doAutoConfirm(ok) {
  const i = S.cur;
  if (!S.running || S.paid[i]) return;
  S.awaiting = false;
  S.activeAttemptId = '';
  S.paymentStatus[i] = ok ? 'confirmed' : 'failed';
  S.paid[i]   = ok;
  S.failed[i] = !ok;
  persistRun();

  EventBus.emit(EV.PAY_PART_DONE, { idx: i, amount: S.splits[i], success: ok });
  if (window.AndroidBridge?.onPartResult) {
    try { AndroidBridge.onPartResult(i, S.splits[i], ok); } catch (_) {}
  }

  // Connected-mode orders: tell the gateway this part was paid. The
  // gateway records an OBSERVED alert, never settlement.
  if (ok && typeof Gateway !== 'undefined') {
    Gateway.reportPart(i + 1, '', S.evidence[i]);
  }

  if (!ok) {
    show('a-retry', 'flex');
    toast('Marked as failed', true); haptic('error'); return;
  }
  haptic('medium');
  refreshDots('a-dots');
  const n = i + 1;
  if (n >= S.splits.length) { finish(); return; }
  if (S.turbo) launchTurbo(n); else startCountdown(n);
}

let turboTimer = null;
function launchTurbo(nextI) {
  hide('a-paybig');
  show('a-ts');
  setText('ts-ttl', 'Part ' + (nextI + 1) + ' launching');
  const fill = $('ts-fill');
  if (fill) { fill.style.animation = 'none'; fill.offsetHeight; fill.style.animation = ''; }
  clearTimeout(turboTimer);
  turboTimer = setTimeout(() => {
    if (!S.running || S.cur !== nextI - 1 || S.paid[nextI]) return;
    runPart(nextI);
    if (!document.hidden) onOpen();
  }, 850);
}

function startCountdown(nextI) {
  hide('a-paybig'); show('a-cd');
  let v = 3;
  setText('a-cdnum', String(v));
  S.cdTimer = setInterval(() => {
    v--;
    setText('a-cdnum', String(v));
    if (v <= 0) { clearInterval(S.cdTimer); runPart(nextI); }
  }, 1000);
}

function pauseAuto() {
  haptic('light'); clearInterval(S.cdTimer);
  clearTimeout(turboTimer);
  const next = S.paid[S.cur] || S.failed[S.cur] ? S.cur + 1 : S.cur;
  runPart(next);
  toast('Sequence paused');
}

// ─── MANUAL MODE ──────────────────────────────────────────────────

function buildManualList() {
  const list = $('mlist');
  if (!list) return;
  const frag = document.createDocumentFragment();
  S.splits.forEach((amt, i) => {
    const div = document.createElement('div');
    div.className = 'mi' + (i === 0 ? ' cur' : '');
    div.id = 'mi' + i;
    div.style.setProperty('--i', Math.min(i, 10));
    const link = mkLink(amt, i + 1, S.refs[i]);
    div.innerHTML = `
      <div class="mi-num" id="mn${i}">${i + 1}</div>
      <div class="mi-body">
        <div class="mi-amt">₹${amt.toLocaleString('en-IN')}</div>
        ${S.payees.length > 1 ? `<div class="mi-to">→ ${esc(payeeFor(i))}</div>` : ''}
        <div class="mi-ref">Ref: ${esc(S.refs[i])}</div>
      </div>
      <div id="mia${i}" class="mi-actions">
        ${i === 0 ? _mActions(i, link) : '<span class="manual-wait">Wait</span>'}
      </div>`;
    frag.appendChild(div);
  });
  list.innerHTML = '';
  list.appendChild(frag);
}

function _mActions(i, link) {
  return `<button class="btn btn-ghost btn-sm manual-action" onclick="showManualQR(${i})">
    <svg class="icn icn-sm" style="display:inline-block;"><use href="#ic-qr"></use></svg>
  </button>
  <a href="${link}" class="btn btn-pri btn-sm manual-pay" onclick="mPayLink(event, ${i})">Pay</a>
  <button class="btn btn-ghost btn-sm btn-success manual-action" onclick="mDone(${i})">
    <svg class="icn icn-sm" style="display:inline-block;"><use href="#ic-check"></use></svg>
  </button>`;
}

/**
 * Manual-mode Pay tap.
 * FIX (fraud warning): the old <a href="upi://…"> fired an implicit,
 * unawaited intent — the exact pattern that triggers the fraud warning
 * in GPay/PhonePe/Paytm/BHIM. Intercept the tap and hand the SAME link
 * to the native bridge so it launches explicitly + awaits the result.
 */
function mPayLink(ev, i) {
  if (ev) ev.preventDefault();
  if (!beginAttempt(i)) return;
  haptic('light');
  payUpi(mkLink(S.splits[i], i + 1, S.refs[i]));
}

function mDone(i) { haptic('medium'); S.mPendingIdx = i; doManualConfirm(true); }

function doManualConfirm(ok) {
  const i = S.mPendingIdx >= 0 ? S.mPendingIdx : S.cur;
  if (!S.running || S.paid[i] || i !== S.cur) return;
  S.awaiting = false;
  S.activeAttemptId = '';
  S.mPendingIdx = -1;
  setHtml('mia' + i, '');
  S.paid[i]   = ok;
  S.failed[i] = !ok;
  S.paymentStatus[i] = ok ? 'confirmed' : 'failed';
  persistRun();
  haptic(ok ? 'medium' : 'error');

  EventBus.emit(EV.PAY_PART_DONE, { idx: i, amount: S.splits[i], success: ok });

  if (ok && typeof Gateway !== 'undefined') {
    Gateway.reportPart(i + 1, '', S.evidence[i]);
  }

  const item   = $('mi' + i);
  const numEl  = $('mn' + i);
  if (item) { item.classList.remove('cur'); item.classList.add(ok ? 'ok' : 'fail'); }
  if (numEl) setHtml('mn' + i, ok
    ? '<svg class="icn icn-sm" style="display:inline-block;"><use href="#ic-check"></use></svg>'
    : '<svg class="icn icn-sm" style="display:inline-block;"><use href="#ic-x"></use></svg>');

  const done = S.paid.filter(Boolean).length;
  // FIX: this and the setText() call above used to target id="m-count",
  // which was ALSO the id of the "Receiving accounts" count badge in the
  // Receive-mode markup (merchant.js). Two elements sharing one id means
  // getElementById() always returns whichever comes first in the document
  // — the Manual Ledger progress counter in this screen — so merchant.js's
  // own setText('m-count', ...) was silently writing into this progress
  // counter instead of the Receive-mode badge, which then never updated
  // past its static "0 / 12" placeholder. Renamed to the unique id
  // "mr-count" ("manual runner count") here; merchant.js keeps "m-count".
  setText('mr-count', done + '/' + S.splits.length);
  refreshDots('m-dots');

  const next = i + 1;
  if (next >= S.splits.length) { finish(); return; }
  S.cur = next;

  const ni = $('mi' + next);
  if (ni) { ni.classList.add('cur'); ni.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
  const nl = mkLink(S.splits[next], next + 1, S.refs[next]);
  setHtml('mia' + next, _mActions(next, nl));
  toast(ok ? 'Next unlocked' : 'Marked failed', !ok);
}

// ─── SKIP & CANCEL ────────────────────────────────────────────────

async function skipCur() {
  const part = S.cur;
  if (S.paid[part] || S.awaiting) return;
  const ok = window.appConfirm
    ? await appConfirm('Skip Part', 'Skip part ' + (S.cur + 1) + '?', 'Skip', 'Keep')
    : confirm('Skip part ' + (S.cur + 1) + '?');
  if (!ok || !S.running || S.paid[S.cur] || part !== S.cur) return;
  clearTimeout(turboTimer);
  S.failed[S.cur] = true; S.awaiting = false;
  persistRun();
  clearInterval(S.cdTimer);
  const n = S.cur + 1;
  if (n >= S.splits.length) finish();
  else if (S.turbo) launchTurbo(n); else runPart(n);
}

async function cancelAll() {
  if (S.paid[S.cur] && S.cur + 1 < S.splits.length) pauseAuto();
  const ok = window.appConfirm
    ? await appConfirm('Cancel Sequence', 'Cancel the entire payment sequence?', 'Cancel', 'Keep Going')
    : confirm('Cancel entire sequence?');
  if (!ok) return;
  S.running = false; S.awaiting = false; S.activeAttemptId = '';
  S.resumeLock = false;
  clearPersistedRun();
  clearInterval(S.cdTimer);
  clearTimeout(turboTimer);
  EventBus.emit(EV.PAY_CANCEL);
  FSM.go(FSM.ST.PLAN);
}

function onAppBack() {
  try {
    if ($('cam-modal') && !$('cam-modal').classList.contains('hide')) { closeCam(); return true; }
    if ($('qr-modal') && !$('qr-modal').classList.contains('hide'))  { closeModal('qr-modal'); return true; }
    if ($('confirm-modal') && !$('confirm-modal').classList.contains('hide')) { closeModal('confirm-modal'); return true; }
    if (typeof dashBack === 'function' && dashBack()) return true;
    // FIX: the About modal was never closed by hardware back — pressing
    // back while it was open triggered the native exit dialog instead.
    const aboutM = $('about-modal');
    if (aboutM && !aboutM.classList.contains('hide')) { closeAbout(); return true; }
    // Settings modal — same treatment as About (hardware back closes it).
    const settingsM = $('settings-modal');
    if (settingsM && !settingsM.classList.contains('hide')) { closeSettings(); return true; }
    if (typeof merchantBack === 'function' && merchantBack()) return true;
    if (S.running) { if (S.mode === 'manual' || S.awaiting) { cancelAll(); return true; } return false; }
    return false;
  } catch { return false; }
}

// ─── FINISH ───────────────────────────────────────────────────────

/** MDR fee a merchant avoids by keeping every part ≤ ₹1,999 (see state.js). */
function calcMdrSavings(total) {
  return mdrFeeFor(total);
}

function finish() {
  haptic('heavy');
  S.running = false; S.awaiting = false;
  S.resumeLock = false;
  clearPersistedRun();
  clearInterval(S.cdTimer);

  const pn = S.paid.filter(Boolean).length;
  const pa = S.splits.filter((_, i) => S.paid[i]).reduce((a, v) => a + v, 0);
  const fn = S.failed.filter(Boolean).length;

  setTexts({
    'd-total': '₹' + pa.toLocaleString('en-IN'),
    'd-parts': pn + '/' + S.splits.length,
    'd-title': pn === S.splits.length ? 'Payment Complete' : 'Partial Payment',
    'd-sub':   pn === S.splits.length
      ? 'Sequence finished successfully.'
      : pn + ' of ' + S.splits.length + ' parts completed.',
  });

  const savings = calcMdrSavings(S.total);
  toggleVis('d-savings-card', savings > 0);
  if (savings > 0) setText('d-savings-val', '₹' + savings.toFixed(2));

  // Persist UPI + amount for future autocomplete
  if (S.upi) Storage.addUpi(S.upi, S.name);
  if (S.total) Storage.addAmount(S.total);
  Storage.incrementPaymentCount();

  // Log this run for the Dashboard's Pay tab. Recorded whether the run
  // finished clean or partial — a failed/partial run is still useful
  // to see later, e.g. to know which parts still need retrying.
  Storage.addPayRecord({
    id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    ts: Date.now(),
    upi: S.upi,
    name: S.name,
    total: S.total,
    note: S.note,               // restored by the Dashboard's "Repeat" action
    runMode: S.mode,            // 'auto' | 'manual'
    splitMode: S.splitMode,     // 'equal' | 'random'
    multiAccount: S.payees.length > 1,
    partsPlanned: S.splits.length,
    partsPaid: pn,
    partsFailed: fn,
    partsPaidAmount: pa,
    mdrSaved: savings,
    parts: S.splits.map((amt, i) => ({
      amount: amt,
      status: S.paid[i] ? 'paid' : S.failed[i] ? 'failed' :
        ['launched','returned'].includes(S.paymentStatus[i]) ? 'review' : 'pending',
      to: S.payees.length > 1 ? payeeFor(i) : null,
      // Whatever the UPI app returned, kept locally as evidence.
      txnRef: (S.evidence[i] && S.evidence[i].txnRef) || null,
      approvalRef: (S.evidence[i] && S.evidence[i].approvalRef) || null,
    })),
  });

  // Emit events
  EventBus.emit(EV.PAY_COMPLETE, { paid: pn, failed: fn, totalPaid: pa });
  if (window.AndroidBridge?.onSequenceFinished) {
    try { AndroidBridge.onSequenceFinished(pn, fn, pa); } catch (_) {}
  }

  // Defer receipt HTML to idle time
  const buildReceipt = () => {
    setHtml('d-receipt',
      `<div class="receipt-row"><span class="label">Payee</span><span class="val">${esc(S.name || S.upi)}</span></div>
       ${S.order ? `<div class="receipt-row"><span class="label">Merchant order</span><span class="val">${esc(S.order.id)}</span></div>` : ''}
       <div class="receipt-row"><span class="label">Total</span><span class="val">₹${S.total.toLocaleString('en-IN')}</span></div>
       ${S.splits.map((a, i) =>
         `<div class="receipt-row"><span class="label">Part ${i + 1}${S.payees.length > 1
              ? `<span class="receipt-to">→ ${esc(payeeFor(i))}</span>` : ''}</span>
          <span class="val">₹${a.toLocaleString('en-IN')}&thinsp;${S.paid[i] ? '✓' : S.failed[i] ? '✕' : '—'}</span></div>`
       ).join('')}`
    );
  };
  if (window.requestIdleCallback) requestIdleCallback(buildReceipt, { timeout: 400 });
  else setTimeout(buildReceipt, 0);

  FSM.go(FSM.ST.DONE);
}

// ─── RECEIPT / SHARE ──────────────────────────────────────────────

function buildReceiptText() {
  const pn = S.paid.filter(Boolean).length;
  return `SplitPay Ledger\n───────────────\n` +
    `Payee: ${S.name || S.upi}\n` +
    (S.order ? `Merchant order: ${S.order.id}\n` : '') +
    (S.payees.length > 1 ? `Accounts: ${S.payees.length}\n` : `UPI: ${S.upi}\n`) +
    `Total: ₹${S.total.toLocaleString('en-IN')}\n` +
    `Parts: ${pn}/${S.splits.length}\n` +
    S.splits.map((a, i) =>
      ` [${i + 1}] ₹${a.toLocaleString('en-IN')} ${S.paid[i] ? '✓' : S.failed[i] ? '✕' : '—'}` +
      (S.payees.length > 1 ? ` → ${payeeFor(i)}` : '')
    ).join('\n') + '\n───────────────';
}

function shareWA() {
  const txt = S.total > 0 ? buildReceiptText() : 'SplitPay — Smart UPI Installment Splitter';
  window.open('https://wa.me/?text=' + encodeURIComponent(txt), '_blank');
}

function copyReceipt() {
  const text = buildReceiptText();
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(() => toast('Record copied')).catch(() => toast('Copy failed', true));
  } else { toast('Copy not supported', true); }
}
