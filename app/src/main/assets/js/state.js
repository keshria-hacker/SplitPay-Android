/* ═══════════════════════════════════════════════════════════════════
   SplitPay — state.js
   Single source of truth: all mutable state + app-wide constants.
   Other modules READ from S and call resetState() to wipe it.
   ═══════════════════════════════════════════════════════════════════ */

/** Maximum allowed amount per single UPI part (MDR threshold). */
const MAX_PART = 1999;

/** Hard cap per transaction (product decision; keeps sequences short). */
const AMT_MAX = 10000;

/** Max UPI IDs a merchant can bundle into one SplitPay QR. */
const MAX_MERCHANT_UPIS = 12;

/**
 * Global application state (S).
 * Mutated in-place across modules; never replaced by reference.
 */
const S = {
  // ── Payment target ─────────────────────────────────────────────
  total:     0,       // integer rupees
  upi:       '',      // validated UPI ID (primary account when payees > 1)
  name:      '',      // payee display name
  note:      '',      // optional payment note
  payees:    [],      // every receiving UPI ID (length > 1 = multi-account merchant QR)
  upiParams: {},      // standard merchant fields preserved from a scanned UPI QR

  // ── Split plan ─────────────────────────────────────────────────
  splits:      [],    // integer rupee amounts (Σ === total)
  splitMode:   'equal',
  customParts: null,  // user-chosen part count (null = use minimum)
  refs:        [],    // reference IDs per part
  assign:      [],    // payee index per part (multi-account merchants)
  assignManual: false, // true once the user hand-picks an account for a part
  order:       null,  // connected-mode merchant order {id, token, status, parts}

  // ── Execution ─────────────────────────────────────────────────
  mode:      'auto',
  turbo:     true,
  cur:       0,       // index of current part being processed
  running:   false,
  awaiting:  false,   // waiting for user to return from UPI app
  activeAttemptId: '', // unique id for the currently launched UPI attempt
  evidence:    [],    // per-part UPI return evidence {txnRef, approvalRef, status, at}
  resumeLock:  false, // true while the plan belongs to a restored run

  // ── Confirmation ──────────────────────────────────────────────
  confirmFor:   'auto',     // 'auto' | 'manual'
  cdTimer:      null,       // countdown interval handle
  mPendingIdx:  -1,         // pending manual confirmation index

  // ── Outcome ───────────────────────────────────────────────────
  paid:   [],   // boolean per part
  failed: [],   // boolean per part
  paymentStatus: [], // pending | returned | confirmed | failed | cancelled
};

/** Minimum number of parts to keep every part ≤ MAX_PART. */
function getMin(total) {
  return Math.max(1, Math.ceil(total / MAX_PART));
}

/** Maximum number of parts (floor of total, capped at 200). */
function getMaxParts(total) {
  return Math.max(1, Math.min(200, Math.floor(total)));
}

// ── MDR savings rule (single source of truth) ────────────────────
// NPCI: merchants pay ~0.4% MDR on UPI above ₹2,000 (capped at ₹300), so
// keeping every part ≤ ₹1,999 avoids the fee entirely. These constants and
// mdrFeeFor() are shared by the receipt (runner.js) and the About
// calculator (about.js) so the two figures can never drift apart.
const MDR_RATE      = 0.004;
const MDR_THRESHOLD = 2000;
const MDR_CAP       = 300;

/** Estimated MDR fee a payment of `total` would incur (0 under ₹2,000). */
function mdrFeeFor(total) {
  const t = Number(total) || 0;
  return t <= MDR_THRESHOLD ? 0 : Math.min(t * MDR_RATE, MDR_CAP);
}

/**
 * Wipe state back to defaults without replacing the S reference
 * (other modules hold a direct reference to the object).
 */
function resetState() {
  Object.assign(S, {
    total: 0, upi: '', name: '', note: '', payees: [], upiParams: {},
    splits: [], splitMode: 'equal', customParts: null, refs: [],
    assign: [], assignManual: false, order: null,
    mode: 'auto', turbo: true, cur: 0, running: false, awaiting: false,
    activeAttemptId: '', evidence: [], resumeLock: false,
    confirmFor: 'auto', cdTimer: null, mPendingIdx: -1,
    paid: [], failed: [], paymentStatus: [],
  });
}
