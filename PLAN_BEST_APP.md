# SplitPay — The Best-Version Plan

> For the next gateway milestones and release tests, start with the [phone-first gateway roadmap](GATEWAY_ROADMAP.md).

> The Android host, one-tap order sharing, compact returning-merchant profile and monochrome interface are implemented. Remaining validation includes camera permission changes, background timeouts and two physical phones on Wi-Fi. See [current architecture](ARCHITECTURE.md).

> **Scope.** How to take SplitPay from "a clever splitter with an optional gateway" to the
> best possible product for the two people who actually use it: the **payer** (customer
> paying a bill) and the **merchant** (user receiving money). Covers the Android app, the
> self-hosted gateway in `server/`, the trust model between them, the customer-facing web
> surface, and the work sequencing to get there.
>
> **This document does not replace** `APP.md` (how the app works today) or
> `PLAN_PAY_RECEIVE.md` (the original connected-mode design). It supersedes those *as a
> roadmap* and should be read first when deciding what to build next.

## Roadmap status

Last checked against `server/` on this branch:

| Workstream | Status | Notes |
|---|---|---|
| WS-1 · stop losing evidence | **Shipped** | payer claims carry `evidenceLevel` 1 and optional UTR/txn refs; pending-run persistence ships under WS-3 |
| WS-2 · merchant console | **Shipped (2a), partial (2b)** | `/admin` covers login, overview, orders/parts, merchants, accounts, statements, webhooks and CSV export; the app's Orders screen and today totals also ship |
| WS-3 · runs that survive | **Shipped** | `sp_run` pending-run record, resume banner, discard, and report dedupe on resume |
| WS-4 · statement import | **Shipped** | CSV/TSV aliases, ₹/commas, debits, warnings, 1000-row cap, dry-run preview, same matcher for the app and console |
| WS-5 · customer page | **Shipped** | `GET /o/:token`, server-drawn QR, claim form, receipt, `?format=json`, no JS, strict CSP |
| WS-6 · daily close and export | **Shipped** | `GET /api/v1/summary`, `GET /api/v1/export.csv` (part-level, IST range), console **Reports** page with unreconciled parts |
| Group bills · one bill, many payers | **Shipped** | 2–20 participants (equal/custom/weighted), private app-compatible payer links, group reconciliation with ambiguity guard, cancel + webhooks, console **Groups** |
| Self-host setup · PC and phone | **Shipped** | `npm run setup` writes `.env` once with a random admin token; `npm start` loads it and prints the console and LAN URLs; `server/docs/SELF-HOST.md` |
| WS-7 · order lifecycle | **Partial** | create/cancel; no expiry/void/dispute flow |
| WS-8 · merchant device pairing | **Not built** | alerts only, no HMAC pairing |
| WS-9 · polish | **Ongoing** | theme refresh and accessibility fixes land incrementally |

Because this file is a roadmap, sections below describe the *intended* contract.
`server/openapi.yaml`, `server/README.md` and `server/src/` are authoritative for what
ships.

---

## 0. The one-sentence strategy

> **SplitPay should own the *plan* and the *evidence*, never the money.**

A ₹4,500 bill is economically one payment and mechanically three. Today SplitPay makes the
three easy to perform but leaves the hard question unanswered for both sides: *did it
actually go through?*

The winning move is not more payment rails. It is making the **plan** a shared, durable
object between payer and merchant, and making **evidence** explicit, ranked and honest —
so a merchant can run a shop on it and a payer can trust what the screen says.

Everything below follows from that.

---

## 1. Who this is for, and what "best" means for each

### 1.1 The payer (customer)

They are standing in a shop, or on a call with a merchant, trying to pay ₹4,999 with a
₹5,000-per-transaction limit, or trying to avoid a card fee, or paying a freelancer.
They are *not* trying to become a payments operator.

What "best" means for them:

| Need | Today | Target |
|---|---|---|
| Know exactly what to pay next | Good — one part at a time | Keep, but survive app death mid-run |
| Know what already worked | Self-confirmed only | Self-report + observed signal + merchant confirmation, each labelled |
| Not lose a part | Re-open app and start over | Resume the interrupted run exactly where it stopped |
| Prove they paid | Share a text ledger | Share a receipt link the merchant can open |
| Pay without installing anything | Must install the app | Pay from a plain web page / any UPI app; app is an upgrade, not a gate |
| Not get flagged for fraud | Fixed by explicit intent + awaited result | Never regress this; it is the single most fragile behaviour |

### 1.2 The merchant (user)

They are a small shop, a freelancer, a tuition teacher, a café. They have one phone and
1–12 UPI IDs. They want money in the bank, not a dashboard.

What "best" means for them:

| Need | Today | Target |
|---|---|---|
| Get paid without MDR | Split parts ≤ ₹1,999 | Keep — this is the wedge, do not dilute it |
| One QR that works everywhere | `spx` QR works in any UPI app | Keep; add a printable/linkable order QR on top |
| Know who paid | Notification alerts (unverified) | Ranked evidence: claimed → observed → reconciled |
| Close the day | Nothing | Daily summary + CSV export + unmatched list |
| Chase a customer | WhatsApp the receipt manually | Share an order link that shows live status |
| Work on more than one phone | No | Read-only order view; later, paired devices |

### 1.3 The third user: the merchant's accountant

Silently the most important buyer for a "serious" version. They need a CSV with
date, order, part, amount, UTR, account, status and evidence level. If this is easy,
the merchant trusts the product with bigger bills.

---

## 2. Where the product stands (honest assessment)

Grounded in the current tree.

**Real strengths**

- The core trick works: parts are ≤ ₹1,999 (`MAX_PART` in `state.js`), whole-rupee integer
  math, no float drift, distinct random amounts (`randomSplit`), balanced multi-account
  assignment (`defaultAssign`).
- The UPI link shape is correct and deliberately conservative: `pa`, `pn`, `am`, `tn`, optional
  `mc`; no `cu`, no `tr`, no copied dynamic params (`mkLink()` in `runner.js`).
- The fraud-warning fix is real: explicit package + awaited `ActivityResultLauncher`
  (`MainActivity.upiPaymentLauncher`), not a fire-and-forget intent.
- The self-hosted gateway (called Connected mode in this doc) already has the right security posture: HTTPS-only, key in Android Keystore
  (`SecretStore`), key never enters the WebView (`GatewayClient`), payer paths need only the
  order token.
- The gateway's trust model is the correct one: `OBSERVED` is an alert, `RECONCILED` is a
  statement match, and webhooks say `settlementState: NOT_RECONCILED`.
- Zero dependencies on the server side (`node:sqlite`), single file DB, WAL, durable webhook
  outbox with byte-identical resends. This is genuinely good infrastructure hygiene.

**The five things that hold it back**

1. **Evidence is thrown away.** `UpiResponseParser` extracts `txnId` and `approvalRef`, and
   `MainActivity` passes them to JS as a 4th argument — but `bridge.js`'s `onUpiResult`
   signature is `(status, raw, attemptId)`. The details are dropped on the floor. Every part
   confirmation is therefore anonymous even when the UPI app told us its reference.
2. **A claim is indistinguishable from a fact.** `Gateway.claimPart` records `OBSERVED` for
   any well-formed claim. A leaked QR lets a stranger mark parts. The UI does label it
   "alert only", but the status column cannot tell a payer tap from a merchant alert from a
   statement match.
3. **Nothing survives interruption.** `S` lives in memory; `storage.js` only logs finished
   runs. Kill the app mid-sequence and the payer must reconstruct which parts are done.
4. **The merchant has no console.** Enrollment is `curl`. Orders can only be watched on the
   phone that created them. `gatewayListOrders` exists in Kotlin and is never called from JS.
5. **The customer is assumed to have the app.** A merchant cannot send a link that a payer
   without SplitPay can open.

Everything else — timers, queues, WhatsApp OTP, Gmail observers — is optional decoration
relative to these five.

---

## 3. Product principles (non-negotiable)

These are the invariants every future change is checked against.

| # | Principle | Consequence |
|---|---|---|
| P1 | **Never claim money arrived without evidence, and label the evidence.** | Four distinct states, never collapsed into "Paid". |
| P2 | **Offline-first stays the default.** | No gateway configured → every flow still works, no network call. |
| P3 | **The merchant key never enters the WebView, the APK, or a log.** | Keystore only; redact `spk_…` everywhere. |
| P4 | **SplitPay never holds, routes or settles funds.** | No custody, no escrow, no refund API. |
| P5 | **Every part ≤ ₹1,999; the MDR-free property is the product.** | Server splits, app splits and QR all enforce it. |
| P6 | **The QR must remain payable by any ordinary UPI app.** | Extra params stay harmless (`spx`, `spl`); never replace `pa`. |
| P7 | **No PII we do not need.** | No payer name/email/phone required; notification text never leaves the device. |
| P8 | **A plan is immutable once shared.** | Editing a shared order creates a new version, never a silent mutation. |
| P9 | **Every screen must answer "what do I do next?" in one sentence.** | No dashboards for their own sake. |
| P10 | **Any change that could break the fraud-warning fix needs on-device proof.** | Real GPay/PhonePe/Paytm, not an emulator. |

---

## 4. The architecture bet: three layers, one object

```
                    ┌──────────────────────────────┐
                    │        THE PLAN              │  one order, N parts,
                    │  (server-owned once shared)  │  fixed accounts
                    └──────────────┬───────────────┘
                                   │
              ┌────────────────────┼────────────────────┐
              ▼                    ▼                    ▼
      ┌───────────────┐   ┌────────────────┐   ┌────────────────┐
      │  EVIDENCE     │   │   MEMORY       │   │  DELIVERY      │
      │ claim / alert │   │ ledger, export │   │ QR, link, page │
      │ / statement   │   │ receipts       │   │ WhatsApp share │
      └───────────────┘   └────────────────┘   └────────────────┘
```

- **Plan** already exists (`server/src/orders.js`). Needs immutability, expiry, metadata.
- **Evidence** is the new core. One row per signal, not one status field.
- **Memory** is what makes it a business tool: export, receipts, daily close.
- **Delivery** is how a customer who does not have the app still pays and still gets proof.

### 4.1 Why not copy YouPI's queue and timers

YouPI's single-slot FIFO exists because many unknown payers hit one VPA simultaneously and
alerts cannot be attributed. SplitPay's order model removes that premise: parts belong to a
named order, and the merchant chose which parts. Adding a queue would add states, an
expiry sweeper, clock-skew logic and starvation risk to solve a problem SplitPay does not
have. Take the *evidence ranking* idea from YouPI; leave the queue behind.

---

## 5. The evidence model (the heart of v2)

### 5.1 Four levels, never merged

| Level | Name | Producer | What it proves | Trust |
|---|---|---|---|---|
| **L0** | `PENDING` | — | Nothing happened yet | — |
| **L1** | `CLAIMED` | Payer app or payer web page | Someone with the order link says they paid | Low. Can be wrong or malicious. |
| **L2** | `OBSERVED` | Merchant's own device (Notification Access) | A credit matching the amount (and ideally the UTR) appeared on the merchant's phone | Medium. Can be spoofed, delayed, or an unrelated credit. |
| **L3** | `RECONCILED` | Merchant-imported statement entry | The merchant attests a bank line matches this part | High for accounting, still not cryptographic proof |

Rules:

- UI **must** show the level, not just a colour: "Reported by payer", "Seen on this phone",
  "Matched in your statement".
- The per-part state machine gains `CLAIMED` between `PENDING` and `OBSERVED`.
- The **order-level** status keeps its current vocabulary (`CREATED`, `PARTIALLY_OBSERVED`,
  `OBSERVED`, `RECONCILED`, `CANCELLED`) so every shipped app build keeps working. Do not
  rename them. The nuance lives in `parts.evidenceLevel`; the rollup means "the weakest
  part is at least this far", and the console shows the claimed/observed/reconciled counts
  side by side instead of pretending one word says it all.
- `RECONCILED` still does not mean "the bank told us". The merchant's statement import is
  trusted operator input. Say that in the app's words, not just the docs.

### 5.2 Per-part fields (additive, backwards compatible)

```
evidenceLevel  0..3
claimedVia     'payer_app' | 'payer_web' | 'merchant_device'
txnRef         UPI app's txnId / approvalRef (12–35 chars, free text, escaped)
observedFrom   package name of the alert source (e.g. com.phonepe.app) — optional
disputeState   null | 'OPEN' | 'RESOLVED' | 'WRONG'
attempts       how many launches were reported for this part
lastAttemptAt  ISO timestamp
```

Nothing here is required for an order to work. Absent evidence means L0.

### 5.3 The honest sentence

Every confirmation sheet, receipt and web page must use one of these exact formulations:

- L0 → "Not reported yet."
- L1 → "You marked this paid. Your bank is the only proof."
- L2 → "Your phone saw a matching credit alert. Confirm in your bank app."
- L3 → "You matched this to a bank statement line."

No green check without a level. No "Payment successful" anywhere.

---

## 6. What to build — nine workstreams

Each is independently shippable. Ordered by value per unit of risk.

### WS-1 · Stop losing evidence (app, small, highest ROI)

**Problem:** `txnId` / `approvalRef` are parsed and discarded.

**Change set**

| File | Change |
|---|---|
| `app/src/main/assets/js/bridge.js` | `onUpiResult(status, raw, attemptId, detailsJson)` — parse the 4th arg, store `S.evidence[idx] = { txnRef, approvalRef, status, at }`, keep the existing confirm-sheet behaviour. |
| `app/src/main/assets/js/state.js` | Add `evidence: []`, `runId: ''`, `resume: null` to `S` and `resetState()`. |
| `app/src/main/assets/js/runner.js` | In `doAutoConfirm` / `doManualConfirm`, pass evidence into `Gateway.reportPart`. Persist the run on every part transition (WS-3). |
| `app/src/main/assets/js/gateway.js` | `reportPart(partNo, utr, evidence)` → `claimPart(token, partNo, utr, evidence)`. |
| `app/src/main/kotlin/.../net/GatewayClient.kt` | `gatewayClaimPart(requestId, token, partNo, utr, txnRef)` — validate `txnRef` length/charset server-side too. |
| `server/src/orders.js` | `claimPart` accepts `txnRef`, `approvalRef`, `claimedVia`; store, never trust; set `evidenceLevel = max(existing, 1)`. |

**Acceptance**

- A successful GPay/PhonePe return records a txn reference that appears on the merchant's
  order screen and in the webhook payload.
- A failed/cancelled return never records evidence.
- No change to the fraud-warning behaviour (verified on a real device with the default app
  both set and unset).

**Effort:** 1–2 days. **Risk:** low. **Do this first.**

---

### WS-2 · A merchant console that is actually usable (server + app)

**Problem:** enrollment and order management are `curl`-only in practice.

**Phase 2a — server-rendered console, zero build step** (consistent with the repo's ethos)

- New directory `server/public/` served by `server/src/app.js`:
  `index.html`, `app.css`, `app.js` — vanilla, no framework, no bundler.
- Routes under `/admin/*`, auth via the existing `SPLITPAY_ADMIN_TOKEN`:
  - `GET /admin` → login form (token) → `HttpOnly`, `SameSite=Strict` session cookie
    (random 32-byte id, in-memory map with 12 h TTL; restart logs everyone out — acceptable
    for self-hosted v1).
  - `GET /admin/orders` → table: time, order, amount, parts, claimed/observed/reconciled,
    status, actions.
  - `GET /admin/orders/:id` → the same view the app shows, plus an event timeline.
  - `GET /admin/accounts` → add/reorder/remove VPAs.
  - `GET /admin/webhooks` → recent deliveries, last error, "replay" button.
  - `GET /admin/statements` → paste/upload → preview matches → commit.
- CSRF: double-submit token on every mutating form.
- Everything server-rendered with an `escapeHtml()` helper; no user string ever interpolated
  raw (the same rule as the WebView).

**Phase 2b — app polish that removes the console for daily use**

- `gateway.js`: add `renderOrderList()` on a new merchant screen `m4` ("Orders"),
  calling the already-existing-but-unused `gatewayListOrders`.
- Merchant home shows: today's total claimed / observed / reconciled, and one "Open orders"
  row. That is the entire dashboard a shop needs.

**Acceptance**

- A merchant can enroll, add accounts, create an order, see claims, import a statement and
  export a CSV without touching a terminal.
- Console works with JavaScript disabled for read-only pages (progressive enhancement).

**Effort:** 4–6 days. **Risk:** medium (auth surface).

---

### WS-3 · Runs that survive (app)

**Problem:** `S` is memory-only; an interrupted sequence is lost.

**Change set**

- `storage.js` gains `get pendingRun()` / `set pendingRun` under `sp_run`, capped at one.
- Persist on: `startPay()`, every part confirmation, every failure/skip, `cancelAll()`.
  Shape:
  ```js
  {
    id, ts, orderToken, upi, name, note, total, splits, assign, payees,
    splitMode, mode, parts: [{ amount, status, to, txnRef, at }],
    version: 1
  }
  ```
- App boot: if a run has any non-terminal part and is < 24 h old, show a non-blocking
  banner on the plan screen: "You have an unfinished run — resume / discard."
- Resume restores `S`, jumps to the first `pending` part, and re-locks the plan.
- Never auto-launch a UPI app on resume. Ever.

**Acceptance**

- Force-stop mid-run at part 2 of 4 → relaunch → banner → resume → part 3 is current,
  parts 1–2 keep their evidence and show as done.
- A resumed run reports only the parts not already reported (the `_reported` set must be
  rebuilt from the persisted record, not from memory).

**Effort:** 2 days. **Risk:** low-medium (state restoration bugs).

---

### WS-4 · Statement import that handles a real bank file (server + app)

**Problem:** `parseStatement` accepts `"amount [utr]"` lines only. Real merchants have a CSV.

**Server**

- `server/src/statement-parser.js`:
  - CSV/TSV with a header row; auto-detect columns by aliases
    (`amount|credit|cr|deposit`, `utr|ref|rrn|transaction id`, `date|value date`, `narration|description`).
  - Handles quoted fields, `₹`/`INR`/commas, `1,234.50`, `1234.5`, `-` for debits (skip).
  - Returns `{ entries, warnings }`; never silently drops a row.
- `POST /api/v1/orders/:id/reconcile` gains `dryRun: true` → `{ matched, ambiguous, unmatched }`.
- Matching: exact paise amount; UTR breaks ties; a UTR already used on another part is a
  hard conflict; ambiguous entries stay untouched (existing behaviour, keep it).
- `POST /api/v1/orders/:id/reconcile` accepts `entries` OR `csv` (≤ 256 KB) — same code path.

**App**

- `merchant.js`: reconcile sheet gets a file picker (`<input type=file accept=".csv,text/csv">`)
  read as text, plus the existing paste box. Preview table before commit: green = will match,
  amber = ambiguous, grey = unmatched.

**Acceptance**

- A real HDFC/ICICI-style statement CSV with header, ₹ symbols and quoted narration imports
  with zero warnings on the happy path.
- A duplicated UTR cannot reconcile two parts.
- `dryRun` never mutates.

**Effort:** 3 days. **Risk:** medium (parser edge cases; cover with fixtures).

---

### WS-5 · The customer page (server, public)

**Problem:** a customer without the app cannot see the plan or the receipt.

**Route:** `GET /o/:token` — server-rendered HTML, no JS required.

Contents:

- Merchant name, amount, part list with each part's **evidence level** and status.
- The QR (`upi://pay?…` as both a scannable image and a tap-to-open link).
- "Open in SplitPay" deep link (`splitpay://order/<token>`) — hidden if not on Android.
- "Paid already?" → the claim form (WS-1 evidence fields), rate-limited.
- No payer account. No cookies. No analytics. `Referrer-Policy: no-referrer`,
  `Content-Security-Policy: default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'`.

**Receipt:** after an order reaches `OBSERVED` or `RECONCILED`, the same page renders a
receipt block (order id, parts, UTRs, evidence labels, timestamp) and a `?format=json`
variant for machines.

**QR image:** generate server-side without a dependency. Two options:
(a) ship a tiny QR encoder as a local module (MIT), or (b) render the QR in the page with
the app's existing client-side encoder (`qrcode` already vendored for the WebView). Prefer
(b): no new server code, and the page degrades to a copyable link if JS is off.

**Acceptance**

- On a desktop browser with no app: open link → see plan → scan QR with a phone → claim →
  merchant sees L1 evidence.
- Page loads with JS disabled and remains readable.
- Token brute force is impractical (128-bit) and rate-limited (30 req/min/IP).

**Effort:** 3 days. **Risk:** low. **This is the single biggest reach unlock.**

---

### WS-6 · Daily close and export (server)

- `GET /api/v1/summary?from=YYYY-MM-DD&to=YYYY-MM-DD` →
  `{ orders, claimedPaise, observedPaise, reconciledPaise, unmatchedParts, mdrSavedPaise }`.
- `GET /api/v1/export.csv?from&to` → one row per part:
  `date, orderId, merchantOrderId, partNo, amount, accountVpa, status, evidenceLevel, utr, txnRef, claimedAt, reconciledAt`.
- CSV injection guard: prefix cells starting with `= + - @` with `'`.
- App: "Today" card on the merchant home; "Export" action in the Dashboard receive tab.

**Acceptance**

- Totals reconcile to the order table; export opens in Excel/Numbers without mangling.
- `mdrSavedPaise` equals the sum of `mdrFeeFor(total)` for orders that day — same rule as
  `state.js`, duplicated deliberately and tested against it.

**Effort:** 2 days. **Risk:** low.

---

### WS-7 · Order lifecycle: expiry, void, dispute (server + app)

Today an order lives forever and can be cancelled but not expired, and a wrong claim cannot
be flagged.

- `orders.expires_at` (default: created + 24 h, configurable per order, max 7 days).
- Lazy expiry on read + a 60 s sweeper in `index.js`: `CREATED`/`PARTIALLY_*` with
  `expires_at < now` → `EXPIRED` (new status). Expired orders reject claims; reconciliation
  still allowed (money may have moved).
- `POST /api/v1/orders/:id/void` — merchant-only, only when nothing is reconciled; keeps the
  row, marks `VOID`.
- `POST /api/v1/orders/:id/parts/:partNo/dispute` — `{ reason }`, merchant-only. Sets the
  part `disputeState = OPEN`; the payer sees "Merchant has a question about this part" on
  the order page; a note field lets them add a UTR.
- App: order card shows expiry countdown; dispute button on each observed part.

**Acceptance**

- An expired order's QR still opens but says "This request expired" and cannot be claimed.
- A disputed part can still be reconciled; dispute state is surfaced in webhooks.

**Effort:** 3 days. **Risk:** medium (state machine growth).

---

### WS-8 · Merchant device pairing (server + app, later)

Only worth doing when the merchant uses more than one phone or wants their alerts to reach
the server without the merchant key.

- Device generates an EC P-256 key pair in the Keystore on first pair.
- `POST /api/v1/devices/pair` with a one-time 6-digit code shown in the app (TTL 5 min,
  attempt-limited) → server stores public key + device id.
- Every observation: `POST /api/v1/devices/observe` with
  `X-Device-Id`, `X-Timestamp`, `X-Signature = HMAC/ECDSA over body + ":" + timestamp`,
  ±60 s window, `nonce` cache to reject replays.
- Observation payload: `{ orderId?, amountPaise, utr?, channel: 'notification', at }` —
  **never** the notification text, sender VPA, or any other content.

**Acceptance**

- A stolen request replay is rejected.
- An observation with no matching order is stored as `unmatched` for review, not discarded.

**Effort:** 5 days. **Risk:** high (crypto + pairing UX). Do not start before WS-1..7 are
live.

---

### WS-9 · Accessibility, i18n, and the small stuff that makes it feel finished

- Content descriptions on every icon-only button; the manual ledger rows are currently a
  div soup — make them a list with accessible names.
- `prefers-reduced-motion`: disable slide/turbo animations.
- TalkBack pass on all three flows; hardware-back pass (already partially done in
  `onAppBack`).
- Hindi + Hinglish strings for the 40 most visible labels (`strings.xml` + a JS string table).
  Do not machine-translate the trust wording — those sentences must be reviewed.
- Empty states with an action, not a shrug ("No orders yet → Create one").
- 48 dp minimum touch targets on the part stepper.

**Effort:** 3 days. **Risk:** low.

---

## 7. API v2 contract (concrete)

Base: HTTPS only. All JSON. `Cache-Control: no-store`. Errors:
`{ error, code }` with stable `code` strings.

### 7.1 Merchant routes (`X-Merchant-Key: spk_<12hex>_<32hex>`)

| Method | Path | Purpose | New? |
|---|---|---|---|
| GET | `/api/v1/merchant` | Profile + accounts | |
| PUT | `/api/v1/merchant/accounts` | Replace accounts | |
| PUT | `/api/v1/merchant/webhook` | Set URL / rotate secret | |
| POST | `/api/v1/orders` | Create order | |
| GET | `/api/v1/orders` | List (limit, cursor) | |
| GET | `/api/v1/orders/:id` | Full order | |
| PATCH | `/api/v1/orders/:id` | Note / metadata (pre-first-claim only) | **new** |
| POST | `/api/v1/orders/:id/cancel` | Cancel | |
| POST | `/api/v1/orders/:id/void` | Void after expiry, before recon | **new** |
| POST | `/api/v1/orders/:id/observe` | Merchant-device alert | |
| POST | `/api/v1/orders/:id/reconcile` | Entries or CSV, `dryRun` | **extended** |
| POST | `/api/v1/orders/:id/parts/:n/dispute` | Flag a claim | **new** |
| GET | `/api/v1/orders/:id/events` | Append-only timeline | **new** |
| GET | `/api/v1/orders/:id/stream` | SSE | |
| GET | `/api/v1/summary` | Daily totals | **new** |
| GET | `/api/v1/export.csv` | Accountant export | **new** |
| POST | `/api/v1/webhook-deliveries/:id/replay` | Requeue | **new** |

### 7.2 Payer routes (order token only)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/order/:token` | Public order view |
| POST | `/api/v1/order/:token/claim` | `{ partNo, utr?, txnRef?, approvalRef?, via }` |
| GET | `/o/:token` | Human HTML page (**new**) |
| GET | `/o/:token?format=json` | Machine view (**new**) |

### 7.3 Create order request/response

```json
POST /api/v1/orders
{
  "amountRupees": "4500",
  "note": "Order 118",
  "merchantOrderId": "INV-118",
  "partCount": 3,
  "expiresInMinutes": 1440,
  "metadata": { "table": "7", "staff": "Asha" }
}
```

```json
201 {
  "id": "ord_1a2b3c4d5e6f7a8b",
  "token": "…32 hex…",
  "status": "CREATED",
  "amountPaise": 450000,
  "amount": "4500.00",
  "parts": [
    { "partNo": 1, "amountPaise": 150000, "amount": "1500.00",
      "accountVpa": "shop@okhdfcbank", "status": "PENDING",
      "evidenceLevel": 0, "utr": null }
  ],
  "orderUri": "upi://pay?pa=shop@okhdfcbank&pn=Sharma%20Traders&cu=INR&spx=shop2@okicici&spl=…",
  "expiresAt": "2026-11-29T10:00:00.000Z",
  "createdAt": "2026-11-28T10:00:00.000Z"
}
```

### 7.4 Error codes (stable, testable)

`INVALID_AMOUNT`, `WHOLE_RUPEES_REQUIRED`, `TOO_FEW_PARTS`, `TOO_MANY_PARTS`,
`PART_TOO_LARGE`, `NO_ACCOUNTS`, `INVALID_VPA`, `ORDER_NOT_FOUND`, `ORDER_CANCELLED`,
`ORDER_EXPIRED`, `ORDER_IMMUTABLE`, `PART_NOT_FOUND`, `INVALID_UTR`,
`REFERENCE_ALREADY_USED`, `PART_ALREADY_RECONCILED`, `CLAIM_RATE_LIMITED`,
`INVALID_ENTRIES`, `UNAUTHORIZED`, `RATE_LIMITED`, `INTERNAL`.

---

## 8. Data model changes

Additive migrations only. Introduce `schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT)`
and run numbered SQL in `openDatabase()`; the current `CREATE TABLE IF NOT EXISTS` blob stays as
migration 1 so existing deployments upgrade in place.

```sql
-- 2: evidence + lifecycle
ALTER TABLE parts ADD COLUMN txn_ref        TEXT;
ALTER TABLE parts ADD COLUMN approval_ref   TEXT;
ALTER TABLE parts ADD COLUMN claimed_via    TEXT;
ALTER TABLE parts ADD COLUMN evidence_level INTEGER NOT NULL DEFAULT 0;
ALTER TABLE parts ADD COLUMN dispute_state  TEXT;
ALTER TABLE parts ADD COLUMN disputed_at    TEXT;
ALTER TABLE parts ADD COLUMN dispute_note   TEXT;
ALTER TABLE parts ADD COLUMN attempts       INTEGER NOT NULL DEFAULT 0;
ALTER TABLE parts ADD COLUMN last_attempt_at TEXT;

ALTER TABLE orders ADD COLUMN expires_at    TEXT;
ALTER TABLE orders ADD COLUMN metadata_json TEXT;
ALTER TABLE orders ADD COLUMN cancelled_at  TEXT;
ALTER TABLE orders ADD COLUMN version       INTEGER NOT NULL DEFAULT 1;

-- 3: observability
CREATE TABLE events (
  id         TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL,
  type       TEXT NOT NULL,
  actor      TEXT NOT NULL,       -- merchant | payer | device | system
  payload    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_events_order ON events(order_id, created_at);

CREATE TABLE observations (
  id          TEXT PRIMARY KEY,
  order_id    TEXT,
  part_no     INTEGER,
  channel     TEXT NOT NULL,      -- notification | manual
  amount_paise INTEGER NOT NULL,
  utr         TEXT,
  source_pkg  TEXT,
  observed_at TEXT NOT NULL,
  status      TEXT NOT NULL,      -- matched | unmatched | ambiguous
  dedup_hash  TEXT NOT NULL UNIQUE
);

-- 4: devices (WS-8)
CREATE TABLE devices (
  id         TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  public_key TEXT NOT NULL,
  paired_at  TEXT NOT NULL,
  last_seen  TEXT
);
```

Notes:

- `attempts` lets the merchant see "this part was opened 3 times" — a strong signal for
  support conversations.
- `dedup_hash = sha256(orderId|partNo|amount|utr|minuteBucket)` prevents double-recording
  the same alert at the source.
- Keep `parts.status` exactly as is (`PENDING|OBSERVED|RECONCILED`) so existing app builds
  keep working; `evidence_level` carries the nuance.

---

## 9. Merchant web console (visual spec)

One page, three tabs. No sidebar, no charts that do not answer a question.

```
┌─────────────────────────────────────────────────────────────┐
│ Sharma Traders            Today  ₹8,450        [Export CSV] │
│ ● 4 open orders   ● 2 need review                           │
├─────────────────────────────────────────────────────────────┤
│ Orders │ Accounts │ Webhooks                                │
├─────────────────────────────────────────────────────────────┤
│ 10:42  INV-118  ₹4,500  3 parts   ▓▓▓ 2 claimed 1 seen      │
│ 10:15  INV-117  ₹1,200  1 part    ▓▓▓ matched in statement  │
│ 09:58  INV-116  ₹2,900  2 parts   ▓░░ 1 claimed · 1 pending │
└─────────────────────────────────────────────────────────────┘
```

Order detail:

- Header: amount, created, expires in, QR link, "Copy WhatsApp message".
- Parts table: # · amount · account · evidence chip · UTR · actions (dispute, reconcile).
- Timeline (from `events`): created, claimed by payer, seen on phone, statement matched.
- Footer: "Only statement matches count as settled."

Mobile: the same markup, stacked, because the merchant will open this from the phone.

---

## 10. Payer UX changes (screen by screen)

| Screen | Today | Change |
|---|---|---|
| Payee | scan / type | Show a detected SplitPay order as a card ("Order from Sharma Traders · ₹4,500 · 3 parts") before jumping into the flow. |
| Amount | prefilled last amount | If an order token is attached, amount is locked and the field shows why. |
| Plan | equal/random, editable | Locked for orders (already), plus a per-part evidence chip that begins at "Not reported". |
| Auto run | one part at a time | On return, the sheet says what was captured: "GPay returned ref 1234…". |
| Manual | ledger | Row chip changes Pending → Reported → Seen → Matched. |
| Done | receipt + MDR | Add "Share receipt link" when connected; keep the text ledger offline. |
| Resume banner | none | "Unfinished run: 2 of 4 parts done — Resume / Discard". |

Copy rule: the confirm sheet's primary button stays "Yes, paid" / "No" — never "Confirm
payment received", because the user cannot know that.

---

## 11. Security & privacy

### 11.1 Threat table (new/changed items only)

| Threat | Vector | Mitigation |
|---|---|---|
| Claim spam / poisoning | Leaked `spl` token | Claims are L1 only; 10 claims/min/token; max 3 attempts per part; merchant can dispute; audit event per claim |
| Token enumeration | `/api/v1/order/:token` | 128-bit token; 30 req/min/IP; constant-shape 404 |
| SSRF via webhook URL | Merchant sets `http://169.254.169.254` | Resolve and reject private/loopback/link-local ranges; HTTPS required when `SPLITPAY_REQUIRE_HTTPS=1`; `redirect: 'error'` in fetch |
| API key leak in logs | Debug logging | Central `redact()` on every log line; never log headers; tests assert `spk_` never appears in output |
| Webhook replay confusion | Attacker replays an old signed body | `deliveryId` + timestamp-bound V2 signature (already), documented dedup |
| CSV formula injection | Merchant export | Prefix `= + - @` with `'` |
| XSS on `/o/:token` | Merchant name, note, UTR | Escape helper, CSP, no inline event handlers |
| Session fixation (console) | Admin login | New session id per login, `HttpOnly`, `SameSite=Strict`, 12 h TTL |
| Notification over-collection | Listener reading all apps | Allow-list only, no raw text leaves the device, no `RECEIVE_SMS` permission |
| Deep link hijack | `splitpay://order/…` | Never auto-pay; confirm token shape; show merchant name from server before any action |

### 11.2 Deployment hardening checklist

- [ ] Reverse proxy with TLS; HSTS.
- [ ] `SPLITPAY_ADMIN_TOKEN` set (server warns loudly if not — keep that warning).
- [ ] DB file `0600`, data dir `0700`, backups encrypted.
- [ ] `SPLITPAY_TRUST_PROXY=1` only behind a proxy (rate limiting keys on the real IP).
- [ ] Logs to stdout with redaction; no request bodies.
- [ ] Nightly `VACUUM INTO` backup + restore test documented in `server/README.md`.
- [ ] `GET /healthz` (liveness) and `GET /readyz` (DB reachable) for uptime checks.

### 11.3 Privacy posture (keep and document)

- No analytics SDK, no crash reporter that uploads payloads, no ad ID.
- Notification content never leaves the device; only amount/UTR/channel if the merchant
  opts into device pairing.
- No payer identity stored. A merchant may type a name into `metadata`; that is their data,
  not ours.
- Data deletion: `DELETE /api/v1/merchant` (cascade) documented as irreversible.

---

## 12. Reliability

| Concern | Current | Target |
|---|---|---|
| Crash safety | WAL + IMMEDIATE transactions | Keep; add migration transaction |
| Duplicate claim | Idempotent per part+UTR | Keep; add dedup_hash for observations |
| Duplicate webhook | One delivery row per event | Keep; add replay endpoint that reuses the row |
| Crash mid-webhook | Outbox persists | Keep; add `attempts` + last_error in console |
| Clock skew | Not handled | Store both `observed_at` (device) and `received_at` (server); never trust device time for ordering |
| DB growth | Unbounded | Retention policy: events 90 days, deliveries 30 days, `VACUUM` job weekly |
| Upgrade | `CREATE IF NOT EXISTS` | Numbered migrations, forward-only, tested from v1 fixture |
| Offline | Gateway optional | Assert in tests: no gateway → zero outbound requests |

SLOs for a self-hosted instance (documented, not enforced):

- Order create p99 < 150 ms on a ₹5 VPS.
- Claim p99 < 200 ms.
- Webhook first attempt < 5 s after event; 95% delivered within 60 s.
- `/o/:token` p99 < 300 ms.

---

## 13. Testing strategy

Today: 1 Kotlin test, 4 server test files, no JS suite. That is the biggest quality gap
after evidence.

### 13.1 Server (`node --test`)

| Suite | Cases |
|---|---|
| `money.test.js` | paise conversion, rounding refusal, caps, injection-shaped input |
| `split.test.js` (exists) | extend: every total 1..10000 produces valid parts; no part > 1999 |
| `orders.test.js` | create idempotency, immutability after claim, void rules, expiry, UTR reuse, dispute transitions |
| `claim-evidence.test.js` (**new**) | L1 fields stored, invalid txnRef rejected, rate limit, duplicate claim no-op |
| `statement.test.js` (**new**) | 6 real bank CSV fixtures, quoted fields, ₹, CR/DR, ambiguous, dryRun |
| `webhooks.test.js` | signature v1/v2, retry schedule, replay, `spk_` never in logs |
| `ssrf.test.js` (**new**) | private IPs, redirects, non-HTTPS |
| `contract.test.js` | every route's error code; response shape snapshots |
| `migrations.test.js` (**new**) | v1 DB upgrades to current without data loss |

### 13.2 App JS (`node:vm`, no browser)

- `split.js`: property test — for 500 random totals and counts, sum equals total, bounds hold,
  random parts distinct.
- `gateway.js` pure helpers: `parseStatement`, `_statusLabel`, evidence mapping.
- `runner.js` `mkLink`: the existing 10 assertions, kept as a committed test.

### 13.3 Kotlin

- `UpiResponseParserTest` (exists) — add: extras-only, data-URI-only, no extras, garbage.
- New: `GatewayClient` argument validation (token/id/key regexes) with a fake prefs/secret store.

### 13.4 Device matrix (manual, every release)

| Device | Why |
|---|---|
| Android 7 Go, 1 GB RAM | minSdk, WebView memory |
| Android 12 mid-range | notification listener behaviour |
| Android 15 Pixel | targetSdk behaviour, predictive back |
| GPay default / PhonePe default / Ask every time | fraud warning + result extras |

Script: pay 1 part with each app; kill app mid-run; revoke notification access; deny camera;
airplane mode.

### 13.5 Load

`scripts/load.js` (built-in `fetch`, no deps): 50 concurrent clients for 60 s against order
create + claim; assert p99 and zero 500s. Run before each release, not in CI.

---

## 14. Sequencing

Effort is engineer-days for one experienced developer, including tests and docs.

### Phase 0 — Trust fixes (week 1, ~6 days)

1. WS-1 evidence capture end-to-end.
2. WS-3 resume.
3. Server `schema_migrations` + `events` table (needed by everything later).
4. Tests: claim-evidence, money, migrations.
5. Fix: `gateway.js` never calls `gatewayListOrders` — either wire it or delete the method.

**Exit:** a merchant can see a UTR per part; a killed app resumes correctly; tests cover both.

### Phase 1 — Merchant close-the-day (weeks 2–3, ~10 days)

1. WS-4 CSV import + dry run.
2. WS-6 summary + export.
3. WS-7 expiry + dispute (void can slip).
4. Merchant home "Today" card.

**Exit:** a merchant can open, check and export a day without a terminal.

### Phase 2 — Reach (weeks 4–5, ~9 days)

1. WS-5 `/o/:token` page + receipt.
2. WhatsApp share message template from server.
3. Deep link `splitpay://order/<token>` → app opens the order (read-only until confirmed).
4. WS-9 accessibility pass (start; finish in Phase 3).

**Exit:** a payer with no app completes a payment from a link and the merchant sees L1.

### Phase 3 — Console (weeks 6–8, ~14 days)

1. WS-2 server-rendered console + session auth + CSRF.
2. SSE live updates in the console (same endpoint).
3. i18n for the 40 strings.

**Exit:** no `curl` required for any daily task.

### Phase 4 — Multi-device (week 9+, ~12 days)

1. WS-8 pairing + signed observations.
2. Read-only staff links (signed, expiring).
3. Retention jobs + backup runbook.

**Exit:** a second phone can contribute evidence; a staff member can watch orders without the
merchant key.

### Do-not-build list (deliberate)

- Fund custody, escrow, refunds, settlements — SplitPay is not a PSP.
- Customer accounts/KYC — not needed to pay a bill.
- Unofficial WhatsApp automation (Baileys-style) — fragile and against terms.
- Bank website/email scraping — a privacy and reliability trap.
- A queue of concurrent customers per VPA — the order model removes the need.
- A native rewrite — the WebView + bridge is not the bottleneck.

---

## 15. Metrics (local-first, no telemetry)

The app stores counters locally and shows them in Settings → "How SplitPay is doing".
Nothing is uploaded. The merchant console can compute the same numbers server-side.

| Metric | Definition | Why |
|---|---|---|
| Run completion | runs where all parts terminal / started runs | Is the flow survivable? |
| Parts per run | mean | Is splitting usable or annoying? |
| Claim→observe latency | median seconds | How fast does the merchant learn? |
| Reconcile rate | reconciled parts / observed parts | Does the merchant actually close the loop? |
| Dispute rate | disputes / observed parts | Are claims trustworthy? |
| Resume rate | resumed runs / interrupted runs | Does WS-3 work? |
| Crash-free sessions | sessions without a JS error | Quality |
| MDR saved | Σ `mdrFeeFor(total)` | The value proposition, quantified |

Targets after Phase 2: completion ≥ 85%, resume success ≥ 95%, claim→observe median < 60 s,
dispute < 2%.

---

## 16. Risks and their early warnings

| Risk | Signal | Response |
|---|---|---|
| UPI app changes result extras | txnRef capture rate drops | WS-1 stores raw response too; parser is one file |
| Notification access denied/ignored | L2 rate near zero | Do not gate any flow on L2; lead with L1 + statement |
| Bank CSV formats diverge | parse warnings > 5% | Fixture per bank; warnings surfaced, never silent |
| Claim poisoning from a shared QR | disputes rise, claims with no observation | Rate limits + dispute workflow + "claims are not proof" copy |
| Console auth bug | 401 rate anomaly | Session TTL, CSRF, no state-changing GETs |
| Gateway abandoned mid-setup | orders created but never reconciled | Console nags "3 orders need review" |
| Scope creep into aggregator territory | feature requests for refunds/settlement | P4 principle; say no in writing |

---

## 17. Open decisions (need a human answer before Phase 1)

1. **Hosted or self-hosted only?** A hosted instance makes the product usable by a shop that
   cannot run Node. It also makes us a data processor. Recommendation: self-hosted remains
   the default; offer a hosted "one order at a time" trial later, jurisdiction-dependent.
2. **Who may create orders?** Today any merchant key holder. Should a second staff member
   share the key? Recommendation: Phase 3 adds read-only staff links; keys stay single-owner.
3. **Should L2 auto-advance the confirm sheet?** Current behaviour auto-confirms in pay mode
   on a matching notification. Recommendation: keep, but show "Seen on your phone — still
   verify" and never auto-finish the run.
4. **Hindi first or English first?** Recommendation: English UI, Hindi trust sentences, both
   reviewed by a native speaker before release.
5. **Is ₹10,000 still the right cap?** It keeps runs short (≤ 6 parts). Raising it increases
   abandonment. Recommendation: keep, make it a setting only if users ask.

---

## 18. The first 30 days, concretely

| Day | Work |
|---|---|
| 1 | WS-1: pass `details` from `onUpiResult`; store evidence in `S`; unit-test the JS mapping |
| 2 | WS-1: `GatewayClient.gatewayClaimPart` + server `claimPart` evidence fields + test |
| 3 | WS-3: persist run on every transition; boot banner; resume path |
| 4 | WS-3: tests for resume, partial run, discard; manual kill-app test |
| 5 | Migrations + `events` table + `GET /orders/:id/events`; migration test |
| 6 | Buffer: fix anything the first five days exposed; release `v1.2.0-beta1` |
| 7 | WS-4: `statement-parser.js` + 3 bank fixtures |
| 8 | WS-4: `dryRun`, CSV upload path, UTR conflict tests |
| 9 | WS-4: app file picker + preview sheet |
| 10 | WS-6: summary endpoint + tests |
| 11 | WS-6: export.csv + CSV injection guard + app export action |
| 12 | WS-7: expiry (lazy + sweeper) + tests |
| 13 | WS-7: dispute endpoints + app affordance |
| 14 | Buffer + `v1.2.0-beta2`; run the device matrix |
| 15 | WS-5: `/o/:token` HTML, escaping, CSP, rate limit |
| 16 | WS-5: claim form + receipt block + JSON view |
| 17 | WS-5: deep link + "Open in SplitPay"; test on desktop + Android |
| 18 | WhatsApp share template + copy polish |
| 19 | WS-9: accessibility sweep on the three flows |
| 20 | WS-9: reduced motion, touch targets, empty states |
| 21 | Docs: update `APP.md`, `server/README.md`, new `docs/GATEWAY_OPERATIONS.md` |
| 22 | Full regression: server `npm test`, JS harness, Kotlin tests, device matrix |
| 23 | Release `v1.2.0`; tag; write the release notes with the evidence vocabulary |
| 24–30 | Start Phase 3 console: static shell, login, orders list (no mutations yet) |

---

## 19. Definition of done for "best"

A merchant can say all of these without hedging:

1. "I made a ₹4,500 request in ten seconds and sent it on WhatsApp."
2. "I can see which parts the customer says they paid, which my phone saw, and which I
   matched in my statement — and they are not the same thing."
3. "My accountant gets a CSV that opens cleanly."
4. "I closed yesterday in under a minute."
5. "Nothing in the app ever told me money arrived when it hadn't."

And a payer can say:

6. "I paid from a link without installing anything."
7. "It picked up exactly where it stopped when my phone killed the app."
8. "The receipt shows a reference the shop could check."

If a proposed feature does not move one of those eight sentences, it is not in scope for
v1.2–v1.4.

---

## 20. Appendix — file map for the work

```
app/src/main/assets/js/
  bridge.js      onUpiResult 4th arg → evidence            (WS-1)
  state.js       evidence[], runId, resume                 (WS-1, WS-3)
  runner.js      evidence into reportPart; persist run     (WS-1, WS-3)
  gateway.js     claim evidence; order list screen; CSV    (WS-1, WS-2, WS-4)
  merchant.js    file picker + preview; Today card         (WS-4, WS-6)
  storage.js     pendingRun accessor                       (WS-3)
  nav.js         screen m4 registration                    (WS-2)

app/src/main/kotlin/com/splitpay/app/
  net/GatewayClient.kt     claim signature, device pairing (WS-1, WS-8)
  MainActivity.kt          deep link → JS                  (WS-5)
  util/UpiResponseParser.kt (no change; already parses refs)

server/src/
  app.js          new routes, /o/:token, /admin, /readyz   (WS-2,5,6,7)
  orders.js       evidence, expiry, dispute, events        (WS-1,6,7)
  db.js           migrations, new tables                   (all)
  statement-parser.js  (new)                               (WS-4)
  export.js       (new)                                    (WS-6)
  events.js       (new) append-only audit                  (WS-7)
  public/         (new) console shell                      (WS-2)
  test/           new suites per §13                       (all)
```

---

*End of plan. Keep this document singular: when a phase lands, update §14 and §18 rather
than starting a new roadmap file.*
