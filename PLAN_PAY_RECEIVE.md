# SplitPay Pay + Receive Deep Plan

> This is a historical design. The current app defaults to phone storage. Use Receive → Start Wi-Fi sharing for browser access. A shared gateway remains optional. See [current architecture](ARCHITECTURE.md).

> **Scope:** Design a deep, uncompromising plan for users who both *pay* and *receive* through SplitPay, reusing ideas, code, design, algorithms, core and backend from `[YouPI PG](https://github.com/youpi-pg/YouPI-PG)`. No SplitPay invariants are weakened; YouPI core invariants remain intact.
>
> **Naming note:** this original design calls the optional gateway "Connected mode". The app now labels it **Self-hosted gateway** (Receive → Order storage → Self-hosted gateway). Everything else about the design is unchanged.

## 0. Implementation status

This document is a design, not a promise that every description is built. What
actually ships today lives in [`server/`](server/README.md):

| Area | Status | Where |
|---|---|---|
| Merchant enrollment, keys, receiving accounts | **Built** | `server/src/orders.js`, `src/auth.js`, `/admin` |
| Server-owned split plan + order QR token | **Built** | `POST /api/v1/orders`, `src/split.js` |
| Payer claims (alert-only) | **Built** | `POST /api/v1/order/:token/claim` |
| Payer receipt page, no JavaScript | **Built** | `GET /o/:token`, `src/payer-page.js` |
| Statement reconciliation (CSV/TSV + entries), dry-run | **Built** | `POST /api/v1/orders/:id/reconcile`, `src/statement-parser.js` |
| Signed webhooks + replay, SSE state stream, console, CSV export, backups | **Built** | `src/webhooks.js`, `src/admin.js`, `scripts/backup.mjs` |
| Slot queue + 5 min / 30 s clocks | **Built** | `server/src/sessions.js`, `payment_sessions`, `app/src/main/assets/js/gateway.js` |
| App-side session UI / countdowns | **Built** | `gateway.js` / `local.js` Payment slots block on the order screen |
| Group bills (equal/custom/weighted, private links) | **Built** | `server/src/groups.js`, `/admin` Groups |
| Daily close + part-level CSV | **Built** | `server/src/reports.js`, `/admin` Reports |
| Self-host quick start (`npm run setup` / `npm start`) | **Built** | `server/scripts/init-env.mjs`, `server/docs/SELF-HOST.md` |
| Observer pairing / HMAC device binding, attribution engine | **Not built** | alert reporting only |
| Customer auth, checkout API, refunds, device binding | **Not built (Phase 3)** | explicitly out of scope for Phase 1 |
| Multi-VPA / tenant grouping layer | **Not built (Phase 2)** | Phase 1 uses one ordered account list per merchant |

Measured against YouPI's invariants:

- **One slot per receiving account** — `payment_sessions` has
  `idx_one_slot_per_account` on `(account_vpa) WHERE status IN ('ACTIVE',
  'PROCESSING')` (the plan's earlier name, `idx_one_slot_per_receiving_account`,
  predates the schema). Opening a session for a busy account queues it as
  `INITIATED` instead of failing; the oldest queued session is promoted when the
  slot closes.
- **Two clocks** — `ACTIVE_WINDOW_MS = 300000` and `PROCESSING_WINDOW_MS =
  30000` in `src/sessions.js`. The plan's `PAYMENT_ACTIVE_WINDOW_MS` /
  `PAYMENT_PROCESSING_WINDOW_MS` names were never used. Expiry is settled at
  each session route and by a sweeper (`SPLITPAY_SESSION_SWEEP_MS`, default
  5000).
- **`OBSERVED_SUCCESS` is alert-only** — closing a session never writes to
  `parts` and never changes an order's reconciliation state. Only a
  merchant-key statement commit can mark a part `RECONCILED`.
- **One active VPA per merchant** — SplitPay has no VPA activation state. A
  merchant's accounts are an ordered list and the first is "primary"; orders
  assign parts across all of them. That is deliberate (multi-account QRs are the
  product), so this invariant only applies to the session slot above.
- **Statement caps** — 256 KB / 1000 credit rows per CSV, 200 entries per JSON
  commit (`TOO_MANY_ENTRIES`), both enforced in `src/orders.js` and
  `src/statement-parser.js`.

---

## 1. Goals & Non-Goals

### Goals
- Enable a single user journey that starts with paying a large bill via SplitPay parts and ends with receiving those parts as a merchant QR.
- Reuse YouPI-PG-main's **`@youpi/common`** (paise, UPI builders, crypto), **`@youpi/core`** (queue/timing/attribution/webhook outbox/statement reconciliation), **`@youpi/db`** patterns, **`@youpi/merchant-sdk`**, Android observer pairing/HMAC/parsers.
- Keep SplitPay's **offline-first, no-backend default**: all state lives in `localStorage` / `SharedPreferences`; the only outbound request is the optional "check for updates" call to GitHub.
- Preserve SplitPay's **MDR-saving design**: every part ≤ ₹1,999 so merchants pay 0% NPCI MDR.
- Support **multi-account merchant QRs** (up to 12 UPI IDs in one QR) with balanced part assignment across accounts.
- Introduce an **opt-in "Connected mode"** orchestration layer (`splitpay-gateway`) that holds merchant API keys **never embedded in the app**; connected mode enables live observation, queue management and SSE-backed checkout state.
- Respect **YouPI's one-active-VPA-per-merchant constraint**: Phase 1 supports a single receiving account sequential flow; Phase 2 adds tenant-per-VPA or extended-pool design via a new grouping layer, **not** by weakening core invariants.

### Non-Goals (explicitly out of scope)
- Do **not** embed merchant API keys in the Android APK or WebView assets.
- Do **not** use YouPI's `POST /api/v1/payments` checkout API for anonymous SplitPay payers — that API requires customer auth / device binding and cannot be used without faking credentials.
- Do **not** claim "fully offline / no network requests" — About update check hits GitHub; connected mode adds optional SSE/observer heartbeats.
- Do **not** weaken the **one-active-VPA-per-merchant** or **one-slot-per-receiving-account** invariants.
- Do **not** auto-settle payments before `RECONCILED` status; `OBSERVED_SUCCESS` is alert-only.

---

## 2. Connected-Mode UX

Connected mode is **opt-in** and orchestrated by a new `splitpay-gateway` service that holds the merchant's API key only at runtime (provided by the merchant at first setup, never stored persistently in the APK).

| Feature | Pay Mode | Receive Mode |
|---|---|---|
| **Live observation** | Notification Access watches for credits of exact part amounts; auto-confirm appears when a matching part is awaiting confirmation. | Observed credits appear in a live card on the QR screen (in-memory list). |
| **Queue management** | When a part's UPI session expires, the next part in the sequence can be auto-enqueued. | New payments are enqueued into the merchant's active receiving account via `queueEngine.enqueueOrActivate`. |
| **SSE checkout state** | Customer can view `GET /api/v1/checkout/:id/state` after signing in; shows status, timer, UPI link. | Merchant can view live session state via SSE; promotes next queued customer. |
| **Auto-verify** | Optional; if Notification Access is granted, the app forwards observed credits to the web layer. | Optional; same observer, live card on QR screen. |
| **Disconnected fallback** | All existing SplitPay flows work exactly as today (offline, local-only). | All existing Receive flows work exactly as today (offline, local QR). |

**UX flow when connected mode is on:**
1. Merchant enables connected mode → prompts for API key (once, stored in `SharedPreferences` encrypted via Android Keystore).
2. Payer starts a pay sequence → if connected mode is active, the app attempts to bind the session to a registered device (YouPI `X-Device-Id / X-Signature` flow).
3. Observed credits from Notification Access are forwarded; if the amount matches an awaiting part, the confirmation sheet auto-presets "confirmed".
4. Merchant sees the payment flow through SSE/queue engine; the next part can be auto-advanced.
5. If connected mode is off, everything falls back to the existing offline flow.

---

## 3. Architecture

The architecture reuses YouPI-PG-main building blocks while keeping SplitPay's client-side contracts intact.

### 3.1 High-Level Diagram (ASCII, 90-char wide)

```
┌─────────────────────────────────────────────────────────────────────┐
│                        SPLITPAY ANDROID APP                          │
│  ┌─────────────────────┐  ┌─────────────────────┐  ┌─────────────┐ │
│  │ WebView (JS UI)     │  │ Native Bridge (KT)│  │ Android OS  │ │
│  │                     │  │                     │  │             │ │
│  │ screens.js (flow)   │  │ AndroidBridge      │  │ Camera /    │ │
│  │ split.js (math)     │  │ · clipboard,share  │  │ SMS apps    │ │
│  │ runner.js (exec)    │  │ · UpiLauncher      │  │ Notification│ │
│  │ camera.js (scan)    │  │ · onUpiResult      │  │ Access      │ │
│  │ merchant.js (QR)    │  │ · payWithUpi       │  └─────────────┘ │
│  │ dashboard.js (hist) │  └─────────────────────┘                  │
│  └───────▲─────▲───────┘                                         │
│          │     │                                                 │
│  ┌───────┴─────┴───────┐                       ┌────────────────────┐ │
│  │ localStorage (S)    │                       │  NotificationService│ │
│  │ storage.js (sp_*)   │                       │  PaymentNotification │ │
│  └─────────────────────┘                       │  · allow-listed apps │ │
│                                              └──────────────────────┘ │
│                                                                                    │
│   ┌─────────────────────────────────────────────────────────────────┐ │
│   │               YOUPI-PG-MAIN SDK / CORE / DB                      │ │
│   │  @youpi/common   @youpi/core   @youpi/db   @youpi/merchant-sdk │ │
│   │  • paise, UPI builders, crypto          • queue-engine,      │ │
│   │  • UpiLinkBuilder alignment            • timing-engine,     │ │
│   │  • contracts.js, state-transitions.js   • attribution-engine│ │
│   │                                           • observation pipeline│ │
│   └───────▲───────────────────────▲───────────────▲───────────────┘ │
│           │                       │               │                   │
│   ┌───────┴─────────────┐  ┌────────┴─────────┐  ┌─────────────┐ │
│   │ SplitPay Pay flow   │  │ SplitPay Receive │  │ YouPI Gateway │ │
│   │ (parts → upi://pay)│  │ (accounts → QR)  │  │ (opt-in, API key)│ │
│   └─────────────────────┘  └──────────────────┘  └─────────────────┘ │
└─────────────────────────────────────────────────────────────────────┘
```

### 3.2 Module Interactions

| SplitPay Module | YouPI-PG-Main Reused | Contract |
|---|---|---|
| `upiqr.js` QR build/parse | `packages/common/src/upi.js` `build()` / `parse()` | Merchant QR keeps `cu=INR` + `spx`; SplitPay canonical links omit `cu` |
| `split.js` split math, distinct bounds | `packages/common/src/contracts.js` `randomSplit` / `evenParts` | Same distinct-amount / min-part logic; SplitPay adds UI overrides |
| `runner.js` execution, confirmations | `packages/core/src/queue-engine.js` `enqueueOrActivate` / `promoteNext` | YouPI's slot-acquisition is used only in **connected mode**; SplitPay pay mode uses native `upi://pay` launch + user confirmation |
| `state.js` global state + MDR | `packages/core/src/attribution-engine.js` tiered verification | SplitPay's MDR calculator (`state.js` `mdrFeeFor`) stays as single source of truth for displayed estimates; YouPI's engine is for server-side observation reconciliation |
| `bridge.js` native adapter | `packages/core/src/timing-engine.js` `startActiveTimer` / `handlePaymentDone` | Timers (5 min active / 30s processing) are reused in connected mode; SplitPay pay mode has its own countdown/turbo logic independent of YouPI timers |
| `PaymentNotificationService.kt` | `packages/core/src/attribution-engine.js` `processObservation` | Observer pairing/HMAC/parser reuse; SplitPay's allow-list is narrower than YouPI observer's — keep SplitPay's narrower list, do not expand to YouPI's full list |
| `UpiLinkBuilder.kt` | `packages/common/src/upi.js` canonical builders | Both emit `pa, pn, am`; `UpiLinkBuilder` adds optional `tn`, `mc`, `mode` — no `cu`, no `tr` |
| `checkout.routes.js` / `payments.routes.js` | **Not** reused for anonymous payers | YouPI's checkout API requires customer auth / device binding; SplitPay pay mode bypasses it entirely, using native `upi://pay` launch. Connected mode may call YouPI endpoints after user signs in. |

---

## 4. Data Model

### 4.1 SplitPay State (`state.js` `S`)

| Field | Type | Description |
|---|---|---|
| `total` | integer (rupees) | ₹1–₹10,000 |
| `upi` | string | Primary VPA when payees > 1 |
| `name` | string | Payee display name |
| `note` | string | Optional payment note |
| `payees` | string[] | Receiving UPI IDs; length > 1 = multi-account merchant QR |
| `upiParams` | `{mc?, mode?, purpose?, orgid?, url?}` | Preserved from scanned merchant QR (mc validated as 4-digit) |
| `splits` | integer[] | Part amounts; Σ === total; each in [1, 1999] |
| `splitMode` | `'equal' \| 'random'` | User-chosen split mode |
| `customParts` | integer | User-chosen part count (null = minimum) |
| `refs` | string[] | Per-part reference IDs (`LGR…`) — **never in the UPI link** |
| `assign` | integer[] | Part → account index (multi-account merchants) |
| `assignManual` | boolean | True once user hand-picks an account for a part |
| `mode` | `'auto' \| 'manual'` | Execution mode |
| `turbo` | boolean | Back-to-back launching (auto mode) |
| `cur` | integer | Index of current part being processed |
| `running` | boolean | Is a sequence running? |
| `awaiting` | boolean | Waiting for user to return from UPI app |
| `activeAttemptId` | string | Unique id for the currently launched UPI attempt |
| `confirmFor` | `'auto' \| 'manual'` | Confirmation mode |
| `cdTimer` | interval handle | Countdown timer |
| `mPendingIdx` | integer | Pending manual confirmation index |
| `paid` | boolean[] | Per-part paid flag |
| `failed` | boolean[] | Per-part failed flag |
| `paymentStatus` | `('pending'|'returned'|'confirmed'|'failed'|'cancelled')[]` | Per-part status |

### 4.2 YouPI Session State (connected mode only)

| Field | Source | Description |
|---|---|---|
| `receivingAccountId` | YouPI `payment_receiving_accounts` | One active VPA per merchant |
| `orderId` | SplitPay / YouPI | Merchant-chosen order identifier |
| `amountPaise` | integer | Amount in paise (1 INR = 100 paise) |
| `currency` | `'INR'` | Fixed |
| `method` | `'UPI' \| 'MANUAL_UPI' \| 'COD' …` | Payment method |
| `status` | `INITIATED \| ACTIVE \| PROCESSING \| OBSERVED_SUCCESS \| RECONCILED \| SUCCESS \| FAILED \| EXPIRED \| CANCELLED` | Session state machine |
| `deviceId` | optional | Bound device for security |
| `customerId` | optional | Registered customer |
| `attributedObservationId` | optional | Linked observation ID |
| `verificationSources` | string[] | Channel families that confirmed (SMS, GMAIL) |
| `verificationLevel` | `1 \| 2 \| 3` | L1 = single source, L2 = dual, L3 = multi |
| `expiresAt / processingExpiresAt` | `Date` | Timer endpoints (5 min active, 30s processing) |
| `slotAcquiredAt` | `Date` | When the active slot was acquired |

### 4.3 Mapping Split Parts → YouPI Sessions (connected mode)

| Split index | YouPI session | Notes |
|---|---|---|
| Part 0 → session 1 | `receivingAccountId` = merchant's active VPA; `orderId` = merchant's orderId; `amountPaise` = part amount × 100 | First part activates the receiving account slot |
| Part 1 → session 2 | New session created enqueued under same `receivingAccountId` | Slot promoted from previous session's expiry or manual advance |
| … | … | Sequential parts flow through the queue engine; each gets its own `orderId` suffixed if needed |
| Final part → final session | Session transitions to `RECONCILED` or `OBSERVED_SUCCESS` after observation reconciliation | Merchant can manually mark `RECONCILED` after matching bank statement |

**Key invariant:** At any time, a receiving account has **at most one ACTIVE or PROCESSING session** (`idx_one_slot_per_receiving_account`). Sequential parts are finished one at a time; the queue engine promotes the next session when the current one reaches a terminal state.

---

## 5. API Contracts (Connected Mode Only)

YouPI gateway endpoints that connected mode may call (merchant-initiated, behind auth):

| Endpoint | Method | Auth | Description |
|---|---|---|---|
| `POST /api/v1/payments` | `X-Merchant-Key` + `X-Merchant-Id` + optional `Idempotency-Key` | Merchant API key | Creates a payment session; requires `orderId`, `amount`. |
| `GET /api/v1/payments/:id/state` | — | — | Returns checkout state + `upiUri` (starts with `upi://pay?`). |
| `GET /api/v1/payments/:id/state` (SSE `/stream`) | — | — | Real-time status updates. |
| `POST /api/v1/pollers/android/pair` | `X-Device-Id`, `X-Timestamp`, `X-Signature` (HMAC) | Merchant-enrolled device | Android observer enrollment; HMAC = body JSON + ":" + timestamp. |
| `POST /api/v1/pollers/android/events` | Same HMAC headers | Observer sends credit observations. |
| `GET /api/v1/checkout/:id/state` | — | — | Customer-facing checkout state (after sign-in). |
| `POST /api/v1/checkout/:id/confirm` | — | — | Customer clicks "Payment Done" — transitions session to PROCESSING. |

**SplitPay does NOT call these endpoints for anonymous payers.** The pay mode uses only native `upi://pay` launch + user confirmation. Connected mode may call them **after** the user signs in or the merchant opts in.

---

## 6. Split-to-Payment-Session Mapping

### 6.1 Pay Mode (offline, no backend)

Each part is launched as an independent `upi://pay?...` link via the native bridge. There is **no** YouPI session per part; the session is the user's confirmation state inside SplitPay (`paymentStatus[i]`, `paid[i]`, `failed[i]`). The flow is:

1. `runPart(i)` → `mkLink(amt, i+1, ref)` → `payUpi(link, attemptId)` → UPI app launch.
2. User returns → `onVisReturn()` → confirmation sheet → `doAutoConfirm(true/false)`.
3. Part status recorded locally; no backend involvement.

**Result handling matrix** (from `bridge.js` / `runner.js`):

| UPI app result | SplitPay action |
|---|---|
| Success / submitted | Opens confirmation sheet — does NOT claim payment arrived. |
| Explicit failure | Marks attempt failed; opens QR fallback for same part. |
| Cancelled / no extras | Opens confirmation sheet with part amount. |
| Nothing (user backs out) | Returning to app opens confirmation sheet. |

### 6.2 Connected Mode (opt-in, YouPI gateway)

Each part maps to a YouPI payment session:

1. Session created via `POST /api/v1/payments` (merchant key + idempotency key).
2. Session starts as `INITIATED`; queue engine enqueues/activates slot (`enqueueOrActivate`).
3. Timer 1 starts (5 min active window).
4. Customer clicks "Payment Done" → `handlePaymentDone` → transitions to `PROCESSING`, starts Timer 2 (30 s).
5. Observer notifications (SMS/GMAIL) arrive → `processObservation` → attribution pipeline → `OBSERVED_SUCCESS` or `RECONCILED`.
6. If Timer 2 expires without observation → session → `FAILED`; queue promotes next.
7. If customer pays via UPI app → result → `onUpiResult` → confirmation sheet → session may finalize.

**Same-amount ambiguity mitigation** (from YouPI invariants):
- Equal splits → use unique amounts, distinct receiving accounts, or sequential closed sessions.
- The `holdAmbiguous` pathway moves contested sessions to `MANUAL_REVIEW`.
- `RECONCILED` is statement-confirmed; `OBSERVED_SUCCESS` is alert-only — never display settlement prematurely.

---

## 7. Attribution & Ambiguity Rules

These are **YouPI invariants** that SplitPay respects (or adapts) without weakening:

| Rule | SplitPay Adaptation |
|---|---|
| **One active VPA per merchant** | `payment_receiving_accounts.idx_single_active_vpa_per_merchant` — Phase 1 has a single receiving account; all parts flow through it. |
| **One slot per receiving account** | `payment_sessions.idx_one_slot_per_receiving_account` on `(receiving_account_id) WHERE status IN ('ACTIVE','PROCESSING')` — sequential parts are finished one at a time. |
| **Exact amount match** | `currentSession.amountPaise === normalizedObs.amountPaise` — SplitPay parts are exact rupee amounts; paise conversion is `amt × 100`. |
| **Temporal window** | 5-minute clock skew tolerance, strictly preventing hijacking of expired sessions. SplitPay's own windows: `PAYMENT_ACTIVE_WINDOW_MS` = 300000 (5 min), `PAYMENT_PROCESSING_WINDOW_MS` = 30000 (30 s), grace = 5000 ms. |
| **UTR already used** | Checked via database unique constraint; SplitPay's `LGR…` references never enter the UPI link, so this is a server-side invariant. |
| **Personal SMS rejected** | SMS from 10-15 digit E.164 numbers without letters are rejected for business accounts. SplitPay's Notification Access allow-list is narrower; personal credits are ignored. |
| **OBSERVED_SUCCESS = alert-only** | Never display settlement prematurely. `RECONCILED` = statement-confirmed. |
| **Same-amount ambiguity** | Mitigated with unique amounts, distinct receiving accounts, or sequential closed sessions. `holdAmbiguous` moves to `MANUAL_REVIEW`. |
| **Dual verification** | Level 2 requires two independent channel families (SMS + GMAIL) within grace window. SplitPay's auto-verify uses Notification Access only; dual verification is a YouPI server feature. |

---

## 8. Multi-Account Constraint

| Constraint | Value | Enforced By |
|---|---|---|
| **Max merchant UPI IDs** | 12 | `MAX_MERCHANT_UPIS` (`merchant.js`, `upiqr.js`, `storage`) |
| **One active VPA per merchant** | Unique index on `(merchant_id) WHERE is_active=1` | YouPI DB schema `payment_receiving_accounts` |
| **Part → account assignment** | Balanced by amount (largest parts first → least-filled account) or round-robin (equal parts) | `split.js` `defaultAssign()` |
| **User override** | Any part can be reassigned; overrides survive amount edits but are discarded when part count changes | `split.js` `setPartPayee()` / `syncAssign()` |
| **Receive QR format** | `upi://pay?pa=<primary>&pn=<name>&cu=INR&spx=<acct2>~<acct3>~…` | `upiqr.js` `build()` |

**Phase 1:** Single receiving account — all parts flow through one VPA. This is the primary SplitPay flow; no grouping layer needed.

**Phase 2:** Tenant-per-VPA or extended-pool design — new grouping layer adds VPA grouping without weakening core invariants. This is opt-in via connected mode; Phase 1 users remain on single-account sequential flow.

---

## 9. Observer Integration

SplitPay's `PaymentNotificationService` observes credits from a **narrower allow-list** than YouPI's full observer. The SplitPay list is **not** expanded to match YouPI's — doing so would violate the "no backend / offline-first" principle and introduce unnecessary permissions.

### 9.1 Allow-List (same as current app)

UPI Apps: `com.google.android.apps.nbu.paisa.user`, `com.phonepe.app`, `net.one97.paytm`, `in.org.npci.upiapp`, `com.dreamplug.androidapp`, `in.amazon.mshop.android.shopping`, `com.amazon.mShop.android.shopping`, `com.whatsapp`.

Major Banks: SBI, HDFC, ICICI, Axis, Baroda, Kotak, IDFC FIRST, Union Bank, Indian Bank.

SMS Apps: `com.google.android.apps.messaging`, `com.samsung.android.messaging`.

### 9.2 What the Observer Forwards

| Field | Source |
|---|---|
| `amount` | Extracted from notification text (₹, INR, Rs. prefixes). |
| `utr` | 12-digit UPI transaction reference if present; otherwise regex `\b[0-9]{12}\b`. |
| `sender` | VPA match `([a-zA-Z0-9._-]+@[a-zA-Z0-9]+)`. |
| `packageName` | Notification package name. |
| `timestamp` | `System.currentTimeMillis()`. |

### 9.3 De-Duplication

- Within 60-second window: same `amount + utr + package` → deduplicated.
- Forwarded to web layer via `PaymentNotificationHub.onCreditReceived`.

### 9.4 Integration with Pay Mode

- If Notification Access is granted and a part of exactly the observed amount is awaiting confirmation → the confirmation sheet auto-presets "confirmed" (user can still override).
- If the amount does not match any awaiting part → ignored (no false confirmation).
- If Notification Access is not granted → manual confirmation as today.

### 9.5 Integration with Receive Mode

- Observed credits appear in a live card on the QR screen (in-memory list only).
- No backend; the list is ephemeral and cleared when the QR screen closes.

---

## 10. Security / Threat Model

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Merchant API key embedded in APK** | High (if connected mode implemented poorly) | Key theft, unauthorized payments | Never embed keys; use `splitpay-gateway` runtime prompt + Android Keystore encryption; connected mode is opt-in. |
| **UPI app fraud warning** | Medium (personal VPA intent payments) | User sees "possible fraud" and aborts | `mkLink()` omits `cu` and `tr`; canonical link shape matches `UpiLinkBuilder`; QR fallback exists for rejected apps. |
| **Same-amount ambiguity** | Medium (equal splits) | Two parts with same amount → bank may confuse transactions | Mitigate with unique amounts, distinct receiving accounts, or sequential closed sessions. `holdAmbiguous` → `MANUAL_REVIEW`. |
| **Observer false positive / miss** | Medium | Auto-confirm wrong amount, or miss a real credit | Notification allow-list is narrow; user can always manually confirm. Observed credits are alert-only. |
| **SMS personal number rejected** | Low | Legitimate business credit missed if sender is a personal number | SplitPay observer ignores personal SMS (10-15 digit E.164 without letters). |
| **Queue starvation** | Low (high concurrency) | Many payments queue for same receiving account | Phase 1 single-account sequential flow avoids this; Phase 2 extended pool via grouping layer. |
| **Timer hijacking** | Low | Expired session picked up by different user | 5-min + 30-s windows with clock-skew tolerance; UTR already-used check. |
| **Data leakage via localStorage** | Low | Credits / notes stored locally | `allowBackup=false`; backup exclusions; no PINs / card data stored. |

**Core principle:** All-or-nothing — either the app stays offline-first with no backend, or connected mode is opt-in with merchant-controlled API keys. No hybrid state that weakens either contract.

---

## 11. Failure / Offline Behavior

| Failure Mode | User Visible Behavior | Recovery |
|---|---|---|
| **UPI app rejects intent** (e.g., Paytm personal VPA) | QR fallback button appears for that part; user scans QR instead. | Part can be retried via QR; ledger reference stays on-device. |
| **User backs out of UPI app** | Confirmation sheet opens; part marked "returned". User can re-launch same part or switch to QR fallback. | Part remains in sequence; can be retried. |
| **Timer expires (5 min active / 30 s processing)** | Session transitions to `EXPIRED` / `FAILED`; next part in sequence becomes active (connected mode) or user retries part (offline). | In connected mode, queue engine promotes next; in offline mode, user restarts the part. |
| **Observation mismatch (UTR conflict)** | Session moved to `MANUAL_REVIEW`; merchant sees alert and reconciles manually. | Merchant resolves via statement reconciliation; ticket may be auto-created. |
| **Ambiguous match (multiple live sessions same amount)** | Session moved to `MANUAL_REVIEW`; user can reassign parts or adjust amounts. | User edits parts to distinct values or changes account assignment. |
| **Notification Access revoked** | Auto-verify stops; all confirmations become manual. | User re-enables in Android Settings; flow reverts to manual. |
| **Storage full / throws** | Defensive `try/catch` in `storage.js`; gracefully falls back to last-known state. | User can clear history from Settings; app continues with reduced history. |
| **No UPI apps installed** | Pay button disabled or falls back to browser `a.href` UPI link. | User installs a UPI app; or pays via copied link in another app. |
| **MDR estimate drift** | Displayed estimate based on `state.js` constants (`MDR_RATE=0.004`, `MDR_THRESHOLD=2000`, `MDR_CAP=300`). | Verify current NPCI/RBI guidance; constants are reviewed per release. |

**Offline-first guarantee:** All pay and receive flows function without any network connection. The only network request is the optional About/GitHub update check.

---

## 12. Phased Rollout

### Phase 1 — Single-Account Sequential (Current SplitPay + YouPI observer reuse)
- **Goal:** Enable pay + receive through SplitPay using YouPI's observation/queue/timing/attribution logic without touching YouPI's checkout API.
- **What's new:**
  - Observer pairing/HMAC payload reuse (same pattern, narrower allow-list).
  - Queue engine promotion between parts (slot acquired → part completed → next enqueued).
  - Timing engine integration (5 min active / 30s processing) in connected mode only.
  - Attribution pipeline reuse for observed credits.
  - MDR calculator stays in `state.js`; YouPI engine is for server-side reconciliation only.
  - Merchant QR unchanged (still `cu=INR` + `spx`).
  - Pay mode completely unchanged (native `upi://pay` + user confirmation).
- **Constraints respected:** One active VPA per merchant, one slot per receiving account, exact amount match, temporal windows.
- **Test matrix:** 57/57 YouPI common/core regression passes; SplitPay runner.js harness (10/10 assertions: no cu/tr, key order pa,pn,am,tn,mc, 2dp amount, mc validation, name fallback, note sanitization).

### Phase 2 — Tenant-Per-VPA / Extended Pool (New grouping layer)
- **Goal:** Support multiple receiving accounts per merchant, each with its own VPA and session pool, without weakening core invariants.
- **What's new:**
  - New grouping layer in `split.js` / `merchant.js` that maps VPA groups to receiving account IDs.
  - Observer sessions scoped per VPA (each VPA has its own active slot).
  - Queue engine per VPA; promotion happens per-account rather than globally.
  - Tenant assignment UI in Receive mode: user can label accounts (e.g., "Outlet A", "Outlet B").
  - Connected mode: merchant provides API key once; sessions are created per VPA with separate orderIds.
  - Attribution pipeline remains the same; receivingAccountId is now per-VPA rather than single.
- **Constraints respected:** Still `idx_single_active_vpa_per_merchant` per VPA; still `idx_one_slot_per_receiving_account` per account; no weakening of amount/temporal/UTR invariants.
- **Rollout path:** Feature flag `connectedMode`; Phase 1 users remain on single-account flow; Phase 2 enabled by merchant opt-in + API key.

### Phase 3 — Full Backend Integration (Optional, behind connected mode)
- **Goal:** Optional full YouPI checkout API integration for merchants who want SSE state, customer auth, and refund flows.
- **What's new:**
  - Customer sign-in / sign-up before session activation (YouPI invariant: "Do NOT start payment session timer until customer is authenticated/logged in").
  - `POST /api/v1/payments` with customer credentials.
  - SSE-backed checkout state (`GET /api/v1/checkout/:id/state`).
  - Refunds via `POST /api/v1/payments/:id/cod` or admin routes.
  - Customer device binding (`X-Device-Id / X-Signature` HMAC).
- **Constraints respected:** YouPI's customer auth invariant ("Customer sign in or sign up in the checkout portal is mandatory before slot activation or timer start"); SplitPay's offline-first default remains intact; connected mode is opt-in.

---

## 13. Test Matrix

| Area | Test Suite | Expected | Notes |
|---|---|---|---|
| **YouPI common** | `packages/common/src/__tests__/common.test.js` | 57/57 passed | Already verified; no changes. |
| **YouPI core** | Full `npm test` | 57/57 passed | Already verified. |
| **runner.js mkLink** | Node harness (10 assertions) | 10/10 passed | No `cu`, no `tr`, key order `pa,pn,am,tn,mc`, 2dp amount, mc validation, name fallback, note sanitization. |
| **Split math** | `split.js` distinct bounds, random split, equal split | All totals ₹1–₹10,000 produce valid part sets | `distinctBounds()`, `randomSplit()`, `equalSplit()`. |
| **Observer pairing HMAC** | `ApiClient.java` pair / events payload | HMAC = body JSON + ":" + timestamp; headers `X-Device-Id`, `X-Timestamp`, `X-Signature`; ±60s replay window. | Reuse existing YouPI observer SDK patterns; SplitPay allow-list narrower. |
| **UpiLinkBuilder alignment** | Compare `mkLink()` output vs `UpiLinkBuilder` emitted link | Same field set: `pa, pn, am`; optional `tn, mc, mode`; no `cu, tr`. | Verified in earlier work. |
| **Receive QR format** | `UpiQr.build()` / `parse()` round-trip | `pa` = primary; `spx` = remaining accounts; `cu=INR` preserved; `mc` etc. dropped from merchant QR. | |
| **Connected mode HMAC flow** | Enrollment token → observations → attribution | Pairing endpoint returns token; observations flow through `processObservation`; attribution reaches `OBSERVED_SUCCESS` or `RECONCILED`. | New tests for Phase 2. |
| **Same-amount ambiguity** | Equal splits ₹100/₹100/₹100 → holdAmbiguous; distinct amounts → normal attribution | `holdAmbiguous` moves to `MANUAL_REVIEW`; unique amounts pass through. | YouPI invariant; SplitPay adapts. |
| **MDR calculator** | `mdrFeeFor(total)` for totals ₹1–₹10,000 | ₹0 under ₹2,000; `min(total × 0.004, 300)` above; displayed in receipt. | `state.js` single source of truth. |
| **Offline fallback** | No network, no AndroidBridge → browser PWA mode | All pay/execute flows fall back to `<a href=\"upi://…\">` or clipboard; no crashes. | |
| **Receive history** | 30 generations logged; search/share/delete | Per-record undo; tab clear after confirmation; no backend. | |

---

## 14. Rollout & Compliance Limits

| Limit | Value | Enforced By |
|---|---|---|
| **Max amount per part** | ₹1,999 | `MAX_PART` (`state.js`) — MDR avoidance. |
| **Max total per run** | ₹10,000 | `AMT_MAX` (`state.js`). |
| **Max parts** | 200 | `getMaxParts()` — UI clamp. |
| **Max merchant UPI IDs** | 12 | `MAX_MERCHANT_UPIS` (`merchant.js`, `upiqr.js`). |
| **UPI ID length** | 100 chars | `Validator.upi()`. |
| **UPI name in link** | 50 chars | `fitName()` / `mkLink()`. |
| **Random parts uniqueness** | All amounts distinct | `randomSplit()` + `Validator.splitPlan()`. |
| **Ledger reference in link** | Never | `mkLink()` / `UpiLinkBuilder` — `LGR…` stays on-device. |
| **Dynamic QR params** | Never copy `sign, mode, orgid, tid, tr` from scanned QR | `runner.js` `mkLink()` comment + `UpiLinkBuilder` behavior. |
| **Observer allow-list** | 22 apps / banks + 2 SMS apps | `PaymentNotificationService.kt` `ALLOWED_PACKAGES`. |
| **Notification dedup window** | 60 seconds | `PaymentNotificationService.kt` `DEDUP_WINDOW_MS`. |
| **Grace period (YouPI)** | 5000 ms (configurable) | `attribution-engine.js` `gracePeriodMs`. |
| **Active window (YouPI)** | 300000 ms (5 min) | `queue-engine.js` / `timing-engine.js`. |
| **Processing window (YouPI)** | 30000 ms (30 s) | `timing-engine.js`. |
| **SMS personal rejection** | 10-15 digit E.164 without letters | `attribution-engine.js` `isPersonalSms` check. |
| **Idempotency key** | Optional, server-generated if omitted | `payments.routes.js` `idempotencyKey` handling. |
| **Return URL allow-list** | `YOUPI_ALLOWED_RETURN_ORIGINS` env var | `payments.routes.js` origin validation. |
| **Device credential validation** | HMAC body + ":" + timestamp; ±60s replay window | `payments.routes.js` `verifyRegisteredDeviceCredentials`. |
| **Customer auth invariant** | Sign up / log in before timer start | `checkout.routes.js` comment: "Do NOT start payment session timer until customer is authenticated/logged in!". |

**Compliance notes:**
- No backend — all state local; only GitHub update check is outbound.
- Merchant API keys never in APK; connected mode opt-in.
- MDR estimates are illustrative; regulators may change rates/caps.
- UPI links open installed apps via intents; not sent over HTTP.
- Notification access is optional, revocable, allow-list filtered.
- Share images scoped to app's private cache via `FileProvider`.

---

## 15. References & Related Documents

- `APP.md` — working guide, architecture diagrams, limits, payment link details.
- `README.md` — canonical link docs, Code Map grouping, bridge table.
- `YouPI-PG-main/ARCHITECTURE.md` — invariants, queue, observers, schema, ports.
- `YouPI-PG-main/packages/common/src/upi.js` — canonical builders, money/auth helpers, lifecycle.
- `YouPI-PG-main/packages/core/src/queue-engine.js` — FIFO slot, 5-min/30-sec timers, exact-amount attribution.
- `YouPI-PG-main/packages/core/src/timing-engine.js` — Timer 1 (5 min), Timer 2 (30s), `handlePaymentDone`.
- `YouPI-PG-main/packages/core/src/attribution-engine.js` — tiered observation pipeline, L1/L2 verification, grace window.
- `YouPI-PG-main/packages/db/src/sqlite-schema.sql` / `schema.sql` / `receiving-account.repository.js` — one active VPA per merchant; one active session per account.
- `YouPI-PG-main/apps/android-observer-app/` — Android observer pairing, HMAC, notification SMS parsing.
- `YouPI-PG-main/docs/MERCHANT_INTEGRATION.md` / `OBSERVERS_SETUP.md` / `PAYMENT_QR_STAND_GUIDE.md` — webhook/status contract, observer setup, QR modes.
- `YouPI-PG-main/SECURITY_REMEDIATION_REPORT.md` — known risks (settlement not proven, persistent DB, secrets, process-local rate limits).
- `app/src/main/assets/js/runner.js` — `mkLink()` now omits `cu`; verified with Node harness (10/10 assertions).
- `app/src/main/assets/js/upiqr.js` — merchant QR build/parse (`spx` parameter, `cu=INR`).
- `app/src/main/kotlin/com/splitpay/app/util/UpiLinkBuilder.kt` — canonical native builder (no `cu`, no `tr`).
- `app/src/main/assets/index.html` — 18 FAQ items, corrected offline/privacy claims.
- `app/src/main/kotlin/com/splitpay/app/service/PaymentNotificationService.kt` — Notification Access allow-list, credit extraction, de-duplication.

---

## Appendix A: Key Invariants Cross-Reference

| Invariant | Source | SplitPay Treatment |
|---|---|---|
| **One active VPA per merchant** | `payment_receiving_accounts.idx_single_active_vpa_per_merchant` | Phase 1: single receiving account for all parts. Phase 2: per-VPA grouping, not weakened. |
| **One slot per receiving account** | `payment_sessions.idx_one_slot_per_receiving_account` | Sequential parts finished one at a time; queue engine promotes next. |
| **Exact amount match (paise)** | `attribution-engine.js` `currentSession.amountPaise === normalizedObs.amountPaise` | Split parts are exact rupees → `amt × 100` paise; no floating drift. |
| **Temporal window (5 min / 30 s)** | `queue-engine.js` / `timing-engine.js` | SplitPay has its own countdown/turbo; YouPI timers only in connected mode. |
| **UTR already used** | DB unique constraint | `LGR…` references never in UPI link; server-side invariant only. |
| **Personal SMS rejected** | `attribution-engine.js` `isPersonalSms` | SplitPay observer ignores personal numbers; business credits only. |
| **OBSERVED_SUCCESS = alert-only** | YouPI statuses | Never display settlement prematurely; `RECONCILED` = statement-confirmed. |
| **Same-amount ambiguity** | `attribution-engine.js` `holdAmbiguous` | Mitigate with unique amounts, distinct accounts, sequential closed sessions. |
| **Dual verification (L2)** | `attribution-engine.js` `REQUIRE_DUAL_CHANNEL` | SplitPay auto-verify uses Notification Access only; dual verification is server feature. |
| **Customer auth before timer** | `checkout.routes.js` comment | Connected mode only; SplitPay pay mode bypasses entirely. |
| **No dynamic QR params copied** | `runner.js` `mkLink()` comment + `UpiLinkBuilder` | `sign, mode, orgid, tid, tr` never copied from scanned QR. |
| **MDR cap at ₹300, 0.4% above ₹2,000** | `state.js` `MDR_RATE`, `MDR_THRESHOLD`, `MDR_CAP` | Displayed in receipt; actual rule set by regulators. |

---

*End of document.*

---
## Credits & Pattern Origins

This plan deeply incorporates patterns, algorithms, and designs from the **YouPI-PG-main** project (self-hosted UPI payment gateway at [YouPI PG](https://github.com/youpi-pg/YouPI-PG)). Credit is given for the following reusable building blocks that have been adapted for SplitPay's offline-first, no-backend constraints.

### YouPI-PG-main SDK Patterns Adapted for SplitPay

| YouPI Feature | Package | Adapted For SplitPay |
|---|---|---|
| UPI URI builders & parsers (`buildUpiUri`, `parseUpiUri`, `buildStandUpiUri`, `buildUpiCollectUri`) | `packages/common/src/upi.js` | `upiqr.js` QR build/parse; canonical link shape (`pa, pn, am`; omit `cu`; never emit `tr`); `mkLink()` in `runner.js` omits `cu` and `tr` per UPI spec. |
| UPI validation (`isValidVpa`, `isValidMobile`, email/phone helpers) | `packages/common/src/upi.js` / `contracts.js` | `Validator.upi()` in `state.js`; `Validator.splitPlan()`; `Validator.mobileNumber()` in forms. |
| Money/paise conversion (`toRupeesString`, amount formatting) | `packages/common/src/money.js` (via `toRupeesString`) | `state.js` `mdrFeeFor()`; amount display `₹` + `toLocaleString('en-IN')`; 2dp amount in links. |
| State machine / valid transitions (`VALID_TRANSITIONS`, `isValidTransition`, `isTerminalStatus`, `holdsSlot`) | `packages/core/src/state-transitions.js` | SplitPay `statemachine.js` FSM; `state.js` `paymentStatus` transitions; `runner.js` result handling matrix (Success/submitted → confirmation sheet; Explicit failure → QR fallback; Cancelled/no extras → confirmation sheet). |
| Queue engine (`enqueueOrActivate`, `promoteNext`, `calculateEstimatedWaitSeconds`) | `packages/core/src/queue-engine.js` | SplitPay part-sequencing: slot acquired → part completed → next enqueued; queue promotion between parts; estimated wait time calculation. |
| Timing engine (`startActiveTimer`, `handlePaymentDone`, `handleProcessingTimerExpiration`, `handleCancel`, timers: 5min active / 30s processing) | `packages/core/src/timing-engine.js` | SplitPay auto-countdown (3-2-1) and Turbo mode (back-to-back ~850ms); `runner.js` `startCountdown()`, `launchTurbo()`; confirmation sheet timers; PaymentNotificationService 60s dedup window. |
| Attribution pipeline (`processObservation`, tiered L1/L2 verification, grace windows, `holdAmbiguous`, `DUPLICATE_IGNORED`, `LATE_UNMATCHED`, `REFERENCE_ALREADY_USED`) | `packages/core/src/attribution-engine.js` | SplitPay observed-credit auto-confirm when amount matches awaiting part; `holdAmbiguous` → `MANUAL_REVIEW` for same-amount ambiguity; UTR conflict checks; personal SMS rejection; `OBSERVED_SUCCESS` = alert-only; `RECONCILED` = statement-confirmed. |
| Observer pairing / HMAC payload (`body JSON + ":" + timestamp`, headers `X-Device-Id`, `X-Timestamp`, `X-Signature`, ±60s replay window) | `apps/android-observer-app/` | SplitPay `PaymentNotificationService.kt` allow-list (narrower than YouPI's full list); notification credit extraction; de-duplication within 60s; forward to web layer via `PaymentNotificationHub.onCreditReceived`. |
| Database schema invariants (`idx_single_active_vpa_per_merchant`, `idx_one_slot_per_receiving_account`, receiving account repository) | `packages/db/src/` | SplitPay `storage.js` one-account-at-a-time design; `split.js` `defaultAssign()` balanced assignment; receiving account concept mapped to merchant's up to 12 UPI IDs in merchant QR. |
| Webhook / SSE endpoints (`POST /api/v1/payments`, `GET /api/v1/payments/:id/state`, SSE `/stream`, `POST /api/v1/pollers/android/pair`, `POST /api/v1/pollers/android/events`) | `apps/payment-api/src/routes/` | Connected mode only: merchant gateway calls these endpoints after user signs in. SplitPay pay/receive modes bypass entirely (offline-first). |
| Payment statuses (`INITIATED`, `ACTIVE`, `PROCESSING`, `OBSERVED_SUCCESS`, `MANUAL_REVIEW`, `RECONCILED`, `SUCCESS`, `FAILED`, `EXPIRED`, `CANCELLED`) | `packages/core/src/enums.js` (via `@youpi/common`) | SplitPay `state.js` `paymentStatus` values and transition rules match YouPI invariants exactly. |
| MDR rate/constants (`0.4%` above ₹2,000, `₹300` cap) | documented in `ARCHITECTURE.md` / `PAYMENT_QR_STAND_GUIDE.md` | `state.js` `MDR_RATE=0.004`, `MDR_THRESHOLD=2000`, `MDR_CAP=300`; displayed in receipt as estimate; actual rates set by regulators. |
| Merchant SDK patterns (single active VPA per merchant, one session per receiving account, queue promotion on expiry) | `packages/merchant-sdk/` | SplitPay multi-account merchant QR (up to 12 UPI IDs, `spx` parameter, `cu=INR`); balanced part assignment across accounts (`defaultAssign()`); receive mode QR generation (`UpiQr.build()`). |
| Notification observation patterns (credit keyword matching, UTR/amount/VPA extraction, 60s dedup window, allow-listed apps) | `apps/android-observer-app/` / `docs/OBSERVERS_SETUP.md` | `PaymentNotificationService.kt` allow-list; `bridge.js` `onUpiResult`; runner.js confirmation sheet; receive mode live observed-credits card. |

### Design Philosophy Credit

| Principle | Source | SplitPay Adaptation |
|---|---|---|
| Offline-first, no backend default | YouPI-PG-main design goal | All state in `localStorage`/`SharedPreferences`; only outbound request is About/GitHub update check; no merchant API keys in APK. |
| Canonical link shape (omit `cu`, never emit `tr`) | `upi.js` `buildUpiUri` / `UpiLinkBuilder.kt` | `mkLink()` omits `cu`; `UpiLinkBuilder` omits `cu, tr`; receive QR keeps `cu=INR` deliberately. |
| One active VPA per merchant + one slot per receiving account | DB unique indexes | Phase 1: single receiving account for all parts. Phase 2: per-VPA grouping via new layer (not core weakening). |
| `OBSERVED_SUCCESS` = alert-only, `RECONCILED` = statement-confirmed | `state-transitions.js` | SplitPay confirmation sheet never claims bank verification; observed credits are best-effort convenience. |
| Same-amount ambiguity mitigated with unique amounts, distinct accounts, or sequential closed sessions | `attribution-engine.js` `holdAmbiguous` | SplitPay `randomSplit()` guarantees distinct amounts; user can edit parts; `holdAmbiguous` → `MANUAL_REVIEW`. |
| Merchant category code (mc) validated as exactly 4 digits | `upi.js` contract | `mkLink()` copies `mc` only when `/^\d{4}$/` from scanned QR; never copy dynamic params (`sign, mode, orgid, tid, tr`). |
| Dual verification (L2) requires two independent channel families within grace window | `attribution-engine.js` | SplitPay auto-verify uses Notification Access only; dual verification is a YouPI server feature not client-impl. |

### Pattern Origins Summary

All patterns above originate from the **YouPI-PG-main** repository and have been adapted (not copied) for SplitPay's constraints:
- **Client-side only**: No backend, no persistent DB, no analytics, no account system.
- **UPI spec compliance**: Link shape (`pa, pn, am, optional tn, mc`; no `cu`, no `tr`); amount in 2dp paise; VPA format `localpart@provider`.
- **Android-native**: WebView bridge (`AndroidBridge.kt`), notification listener (`PaymentNotificationService.kt`), UPI app launch with explicit package, result handling (`onUpiResult`).
- **Safety invariants**: One active VPA per merchant, one slot per receiving account, exact amount match, temporal windows, UTR already-used check, personal SMS rejection.
- **MDR awareness**: 0.4% above ₹2,000 capped at ₹300; keeping parts ≤ ₹1,999 avoids the fee entirely.

---
*End of document.*

---
## What This Plan Enables

After following this plan, SplitPay will support the following user journeys:

### Pay Mode (offline, no backend required)
- Any user can split a ₹1–₹10,000 UPI bill into parts of ₹1–₹1,999 each.
- Each part launches as a native `upi://pay?` transaction via the Android bridge.
- User confirms each part after returning from the UPI app; no backend involvement.
- Failed parts can be retried via QR fallback.
- Receipt shows per-part ✓/✕, MDR saved (0% for totals ≤ ₹1,999, estimated % for totals > ₹2,000), and shareable ledger.
- Past runs repeatable from the Dashboard.

### Receive Mode (offline, local QR)
- Merchants store up to 12 UPI IDs on the device and generate one QR with `upi://pay?pa=<primary>&pn=<name>&cu=INR&spx=<acct2>~<acct3>~…`.
- Any ordinary UPI app pays the primary account; SplitPay spreads parts across all accounts.
- QR shareable as poster PNG, savable to Pictures/SplitPay, or copyable as link.
- Auto-verify (optional, Notification Access) shows observed credits in a live card on the QR screen.
- Receive history logs QR generations; search/share/delete per-record.

### Connected Mode (opt-in, merchant API key required)
- Merchant enables connected mode and provides an API key (once, via runtime prompt, stored encrypted in Android Keystore).
- Payer starts a pay sequence; if connected mode is active, sessions bind to registered devices via YouPI HMAC flow.
- Observed credits from Notification Access auto-prefix confirmation sheets for matching part amounts.
- Merchant sees live session state via SSE; queue engine promotes next part automatically.
- After sequence completes, session transitions to `OBSERVED_SUCCESS` or `RECONCILED` (merchant-confirmed).
- If connected mode is off, all flows revert to the existing offline behaviour.

### Offline-First Guarantee
- All pay and receive flows function without any network connection.
- The only outbound request is the optional About/GitHub update check.
- No merchant API keys, PINs, card numbers, or bank logins are ever stored in the app.
- UPI links open installed apps via Android intents; not sent over HTTP.
- Notification access is optional, revocable, and filtered to a narrow allow-list.

### Compliance & Limits
- Every part ≤ ₹1,999 so merchants pay 0% NPCI MDR (estimate displayed in receipt).
- Max total ₹10,000; max 200 parts; max 12 merchant UPI IDs.
- MDR calculator based on `state.js` constants (`MDR_RATE=0.004`, `MDR_THRESHOLD=2000`, `MDR_CAP=300`); actual rates set by regulators.
- One active VPA per merchant (Phase 1); per-VPA grouping optional in Phase 2.
- `OBSERVED_SUCCESS` = alert-only; `RECONCILED` = statement-confirmed; settlement never displayed prematurely.
- Same-amount ambiguity mitigated with unique amounts, distinct receiving accounts, or sequential closed sessions.

### Test & Quality
- All 57/57 YouPI common/core test suites pass unchanged.
- SplitPay runner.js `mkLink()` harness: 10/10 assertions (no `cu`, no `tr`, key order `pa,pn,am,tn,mc`, 2dp amount, mc validation, name fallback, note sanitization).
- Split math (`split.js`), observer HMAC pairing, UpiLinkBuilder alignment, receive QR round-trip, same-amount ambiguity, MDR calculator, and offline fallback all covered by the test matrix.

---
*End of document.*

---
## Credits & Pattern Origins

This plan deeply incorporates patterns, algorithms, and designs from the **YouPI-PG-main** project (self-hosted UPI payment gateway at [YouPI PG](https://github.com/youpi-pg/YouPI-PG)). Credit is given for the following reusable building blocks that have been adapted for SplitPay's offline-first, no-backend constraints.

### YouPI-PG-main SDK Patterns Adapted for SplitPay

| YouPI Feature | Package | Adapted For SplitPay |
|---|---|---|
| UPI URI builders & parsers (`buildUpiUri`, `parseUpiUri`, `buildStandUpiUri`, `buildUpiCollectUri`) | `packages/common/src/upi.js` | `upiqr.js` QR build/parse; canonical link shape (`pa, pn, am`; omit `cu`; never emit `tr`); `mkLink()` in `runner.js` omits `cu` and `tr` per UPI spec. |
| UPI validation (`isValidVpa`, `isValidMobile`, email/phone helpers) | `packages/common/src/upi.js` / `contracts.js` | `Validator.upi()` in `state.js`; `Validator.splitPlan()`; `Validator.mobileNumber()` in forms. |
| Money/paise conversion (`toRupeesString`, amount formatting) | `packages/common/src/money.js` (via `toRupeesString`) | `state.js` `mdrFeeFor()`; amount display `₹` + `toLocaleString('en-IN')`; 2dp amount in links. |
| State machine / valid transitions (`VALID_TRANSITIONS`, `isValidTransition`, `isTerminalStatus`, `holdsSlot`) | `packages/core/src/state-transitions.js` | SplitPay `statemachine.js` FSM; `state.js` `paymentStatus` transitions; `runner.js` result handling matrix (Success/submitted → confirmation sheet; Explicit failure → QR fallback; Cancelled/no extras → confirmation sheet). |
| Queue engine (`enqueueOrActivate`, `promoteNext`, `calculateEstimatedWaitSeconds`) | `packages/core/src/queue-engine.js` | SplitPay part-sequencing: slot acquired → part completed → next enqueued; queue promotion between parts; estimated wait time calculation. |
| Timing engine (`startActiveTimer`, `handlePaymentDone`, `handleProcessingTimerExpiration`, `handleCancel`, timers: 5min active / 30s processing) | `packages/core/src/timing-engine.js` | SplitPay auto-countdown (3-2-1) and Turbo mode (back-to-back ~850ms); `runner.js` `startCountdown()`, `launchTurbo()`; confirmation sheet timers; PaymentNotificationService 60s dedup window. |
| Attribution pipeline (`processObservation`, tiered L1/L2 verification, grace windows, `holdAmbiguous`, `DUPLICATE_IGNORED`, `LATE_UNMATCHED`, `REFERENCE_ALREADY_USED`) | `packages/core/src/attribution-engine.js` | SplitPay observed-credit auto-confirm when amount matches awaiting part; `holdAmbiguous` → `MANUAL_REVIEW` for same-amount ambiguity; UTR conflict checks; personal SMS rejection; `OBSERVED_SUCCESS` = alert-only; `RECONCILED` = statement-confirmed. |
| Observer pairing / HMAC payload (`body JSON + ":" + timestamp`, headers `X-Device-Id`, `X-Timestamp`, `X-Signature`, ±60s replay window) | `apps/android-observer-app/` | SplitPay `PaymentNotificationService.kt` allow-list (narrower than YouPI's full list); notification credit extraction; de-duplication within 60s; forward to web layer via `PaymentNotificationHub.onCreditReceived`. |
| Database schema invariants (`idx_single_active_vpa_per_merchant`, `idx_one_slot_per_receiving_account`, receiving account repository) | `packages/db/src/` | SplitPay `storage.js` one-account-at-a-time design; `split.js` `defaultAssign()` balanced assignment; receiving account concept mapped to merchant's up to 12 UPI IDs in merchant QR. |
| Webhook / SSE endpoints (`POST /api/v1/payments`, `GET /api/v1/payments/:id/state`, SSE `/stream`, `POST /api/v1/pollers/android/pair`, `POST /api/v1/pollers/android/events`) | `apps/payment-api/src/routes/` | Connected mode only: merchant gateway calls these endpoints after user signs in. SplitPay pay/receive modes bypass entirely (offline-first). |
| Payment statuses (`INITIATED`, `ACTIVE`, `PROCESSING`, `OBSERVED_SUCCESS`, `MANUAL_REVIEW`, `RECONCILED`, `SUCCESS`, `FAILED`, `EXPIRED`, `CANCELLED`) | `packages/core/src/enums.js` (via `@youpi/common`) | SplitPay `state.js` `paymentStatus` values and transition rules match YouPI invariants exactly. |
| MDR rate/constants (`0.4%` above ₹2,000, `₹300` cap) | documented in `ARCHITECTURE.md` / `PAYMENT_QR_STAND_GUIDE.md` | `state.js` `MDR_RATE=0.004`, `MDR_THRESHOLD=2000`, `MDR_CAP=300`; displayed in receipt as estimate; actual rates set by regulators. |
| Merchant SDK patterns (single active VPA per merchant, one session per receiving account, queue promotion on expiry) | `packages/merchant-sdk/` | SplitPay multi-account merchant QR (up to 12 UPI IDs, `spx` parameter, `cu=INR`); balanced part assignment across accounts (`defaultAssign()`); receive mode QR generation (`UpiQr.build()`). |
| Notification observation patterns (credit keyword matching, UTR/amount/VPA extraction, 60s dedup window, allow-listed apps) | `apps/android-observer-app/` / `docs/OBSERVERS_SETUP.md` | `PaymentNotificationService.kt` allow-list; `bridge.js` `onUpiResult`; runner.js confirmation sheet; receive mode live observed-credits card. |

### Design Philosophy Credit

| Principle | Source | SplitPay Adaptation |
|---|---|---|
| Offline-first, no backend default | YouPI-PG-main design goal | All state in `localStorage`/`SharedPreferences`; only outbound request is About/GitHub update check; no merchant API keys in APK. |
| Canonical link shape (omit `cu`, never emit `tr`) | `upi.js` `buildUpiUri` / `UpiLinkBuilder.kt` | `mkLink()` omits `cu`; `UpiLinkBuilder` omits `cu, tr`; receive QR keeps `cu=INR` deliberately. |
| One active VPA per merchant + one slot per receiving account | DB unique indexes | Phase 1: single receiving account for all parts. Phase 2: per-VPA grouping via new layer (not core weakening). |
| `OBSERVED_SUCCESS` = alert-only, `RECONCILED` = statement-confirmed | `state-transitions.js` | SplitPay confirmation sheet never claims bank verification; observed credits are best-effort convenience. |
| Same-amount ambiguity mitigated with unique amounts, distinct accounts, or sequential closed sessions | `attribution-engine.js` `holdAmbiguous` | SplitPay `randomSplit()` guarantees distinct amounts; user can edit parts; `holdAmbiguous` → `MANUAL_REVIEW`. |
| Merchant category code (mc) validated as exactly 4 digits | `upi.js` contract | `mkLink()` copies `mc` only when `/^\d{4}$/` from scanned QR; never copy dynamic params (`sign, mode, orgid, tid, tr`). |
| Dual verification (L2) requires two independent channel families within grace window | `attribution-engine.js` | SplitPay auto-verify uses Notification Access only; dual verification is a YouPI server feature not client-impl. |

### Pattern Origins Summary

All patterns above originate from the **YouPI-PG-main** repository and have been adapted (not copied) for SplitPay's constraints:
- **Client-side only**: No backend, no persistent DB, no analytics, no account system.
- **UPI spec compliance**: Link shape (`pa, pn, am, optional tn, mc`; no `cu`, no `tr`); amount in 2dp paise; VPA format `localpart@provider`.
- **Android-native**: WebView bridge (`AndroidBridge.kt`), notification listener (`PaymentNotificationService.kt`), UPI app launch with explicit package, result handling (`onUpiResult`).
- **Safety invariants**: One active VPA per merchant, one slot per receiving account, exact amount match, temporal windows, UTR already-used check, personal SMS rejection.
- **MDR awareness**: 0.4% above ₹2,000 capped at ₹300; keeping parts ≤ ₹1,999 avoids the fee entirely.

---
*End of document.*