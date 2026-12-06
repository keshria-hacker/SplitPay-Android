# SplitPay — How the App Works

> A working guide to what SplitPay does, how a payment moves through it, and where the limits are.
> For feature marketing, screenshots and build instructions see [README.md](README.md); for the threat model see [SECURITY.md](SECURITY.md).

SplitPay is an Android UPI utility with two modes:

| Mode | Who it is for | What it produces |
|---|---|---|
| **Pay** | Anyone paying a large UPI bill | A guided sequence of small `upi://pay` transactions, each ≤ ₹1,999 |
| **Receive** | A merchant or anyone collecting money | One QR code that encodes up to 12 UPI accounts |

Everything runs on the device. There is no account, no analytics and no SplitPay-operated server; the only outbound requests are the optional "check for updates" call to GitHub in About and — only if a merchant deliberately enables Connected mode — calls to the gateway URL they configured themselves.

---

## 1. The problem it solves

NPCI charges merchants an MDR of roughly **0.4% on UPI payments above ₹2,000**, capped at ₹300. A payment of ₹1,999 or less attracts none. SplitPay takes one large total and turns it into several separate UPI transactions, each at or below ₹1,999, so the merchant keeps the full amount.

Consequences worth understanding before using it:

- These are **several real transactions**, not one. Your bank's daily count/amount limits and anti-fraud rules apply to each.
- The saving belongs to the **merchant**, not the payer. A payer splitting a bill does not personally receive the 0.4%.
- SplitPay estimates the saving; the actual MDR rule is set by regulators and can change. The ₹300 cap and 0.4% rate are constants in `state.js` (`MDR_RATE`, `MDR_THRESHOLD`, `MDR_CAP`).
- No part can repair a failed payment. If a part fails, the app records it and lets you retry or finish partially. Always check the UPI app's transaction history.

---

## 2. What the app can do

### Pay mode

- Scan a UPI QR with the camera, import one from the gallery/photo, paste a UPI link, or type a UPI ID.
- Recognise a **SplitPay merchant QR** and pick up every account inside it.
- Split any amount from ₹1 to **₹10,000** into parts of **₹1–₹1,999**.
- Choose **Equal** parts or **Random** parts where no two parts share the same amount.
- Edit individual parts, add or remove parts, and re-randomise.
- Assign each part to a different account when the payee is a multi-account merchant.
- Run the sequence in **Auto** mode (with **Turbo** back-to-back launching or a 3-second countdown between parts) or in **Manual** mode (one row at a time).
- Pause, skip, retry, mark done, or cancel at any point.
- Fall back to a **payment QR** for a part when a UPI app rejects the direct intent.
- Confirm each part yourself after returning from the UPI app.
- See a receipt with per-part ✓/✕, the MDR saved, and share or copy it.
- Repeat any past payment from the Dashboard.

### Receive mode

- Store a business name and up to **12 UPI IDs** on the device.
- Add accounts by typing, pasting several at once, or scanning an existing QR.
- Reorder accounts so any one is the **primary** account.
- Generate **one QR** that contains every account.
- Share the QR as a print-ready PNG poster, save it to `Pictures/SplitPay`, or copy the underlying link.
- Optionally enable **Auto-Verify** (Android Notification Access) to detect incoming bank/UPI credit notifications and show a live list of observed credits.
- **Connected mode (optional):** connect a self-hosted gateway (`server/`), create a server-side order for an amount, show its QR, watch reported parts live, run the gateway's **payment slots** (one attempt at a time per receiving account, with 5-minute / 30-second countdowns), and reconcile them against a real bank statement — upload the CSV/TSV export (or paste `amount UTR` lines), preview what will match, then commit. A second screen lists recent orders and today's **Claimed / Reported / Reconciled** totals. The merchant key lives in the Android Keystore; the WebView never receives it.

### Dashboard

- **Pay history** — the last 50 completed runs, including partial and failed ones, with per-part status, destination account and MDR saved.
- **Receive history** — the last 30 merchant QRs *generated* on this device. This is a creation log, not proof of payment.
- Search by name, UPI ID, note or amount; share a plain-text summary; delete one record with **Undo**; clear a whole tab after confirmation.

### Settings & About

- Choose a **default UPI app** (Google Pay, PhonePe, Paytm, BHIM, Amazon Pay, MobiKwik, Freecharge, CRED, Airtel Thanks, WhatsApp UPI) or leave it on "Ask every time".
- Clear all local data while deliberately keeping the chosen UPI app.
- Read the About/How/FAQ/Privacy tabs, use the MDR savings calculator, check GitHub for a newer APK, and open the repository.
- Switch between light and dark themes (follows the system by default).

### Payment verification (optional)

When Notification Access is granted, a native `NotificationListenerService` watches notifications from a fixed allow-list of UPI apps, banks and messaging apps. It looks for credit wording, extracts the amount, UTR and sender VPA, de-duplicates repeats within 60 seconds, and forwards the result to the web layer.

- In **Receive** mode, observed credits appear in a live card on the QR screen (the list is in memory only).
- In **Pay** mode, if a part of exactly that amount is awaiting confirmation, the app auto-confirms it.
- This is a convenience, not bank-grade verification: it can miss a payment, misread an amount, or fire on an unrelated credit.

---

## 3. Vocabulary

| Term | Meaning |
|---|---|
| **VPA / UPI ID** | A payment address like `name@bank`. Validated as `localpart@provider`, max 100 characters. |
| **Payee** | The person or merchant being paid. |
| **Part** | One transaction in the sequence, always between ₹1 and ₹1,999. |
| **Plan** | The list of parts plus their total, mode and account assignment. |
| **Run / sequence** | Executing the plan in Auto or Manual mode. |
| **Primary account** | The first account in a merchant QR; every non-SplitPay UPI app pays this one. |
| **Turbo** | Auto mode without the 3-2-1 countdown, launching the next part after ~850 ms. |
| **Ledger reference** | A local `LGR…` id per part, kept for receipts. It is never put into the UPI link. |

---

## 4. Pay mode, step by step

```
PAYEE ──▶ AMOUNT ──▶ PLAN ──▶ AUTO or MANUAL ──▶ DONE
scan/type   ₹1–10,000  split     pay each part      receipt
```

A finite state machine (`statemachine.js`) enforces this order. Illegal jumps — starting a second run, jumping back into a running sequence — are refused rather than half-applied.

### Step 1 — Payee

- **Scan:** camera frames are downscaled to 480 px and decoded with jsQR at roughly 8 fps. A torch toggle appears only if the device supports it. Gallery/photo import uses the same decoder.
- **Parse:** `UpiQr.parse()` accepts a `upi://` link, a bare VPA, or a VPA buried in free text. It extracts `pa`, `pn`, `am`, a multi-account `spx` list, and a small set of harmless merchant fields (`mc`, `mode`, `purpose`, `orgid`, `url`).
- **Fill:** a scanned amount is pre-filled, the payee name is pre-filled, and a multi-account merchant QR fills the account list.
- **History:** the last 10 used UPI IDs appear as an autocomplete list, selectable by tap or keyboard.
- **Manual edits:** typing a different UPI ID discards the scanned merchant metadata, so an old QR's parameters can never be attached to a new payee.

### Step 2 — Amount

- Integer rupees only, ₹1 to ₹10,000 (`AMT_MAX`). Paise are floored to avoid rounding drift.
- Quick chips: ₹2,000 / ₹3,000 / ₹5,000 / ₹7,500 / ₹10,000.
- The last used amount is pre-filled; the field has a clear (×) button.
- A debounced hint shows how many parts the amount needs and the MDR fee avoided.
- Enter advances to the plan.

### Step 3 — Plan

- The minimum part count is `ceil(total / 1999)`; the maximum is 200 or the total in rupees, whichever is smaller.
- **Equal** splits distribute leftover rupees over the first parts (₹100 → 34, 33, 33).
- **Random** splits guarantee distinct amounts: parts are constructed strictly increasing and then shuffled. Some totals cannot produce enough distinct parts inside the ₹1–1,999 band; the app clamps the part count to a feasible range (`distinctBounds()`).
- Any part can be edited. Editing adjusts the tail part so the sum can still match; the plan is only accepted when `Σ parts === total` and every part is in `[₹1, ₹1,999]`. Random mode additionally requires all amounts to be unique.
- **Multi-account payee:** each part gets a destination account. The default is greedy balance — largest parts first, each onto the account that has received the least so far. Any part can be overridden. Changing the part count resets overrides to the balanced default.

### Step 4 — Execute

**Auto mode**

1. `runPart(i)` builds the link for part `i` and points the "Pay" control at it.
2. Tapping Pay either hands the link to `payWithUpi(link, attemptId)` on the native bridge (Manual mode, Turbo chaining) or lets the WebView's `upi://` navigation be intercepted by `SplitPayWebViewClient`.
3. Both routes end in `UpiLauncher`, which opens the UPI app with an **explicit package** (if a default is set) and **awaits the result**.
4. On return, the app shows a confirmation sheet. After the first part, Turbo marks each part done automatically once you return, unless the UPI app reported an explicit result (that still opens the sheet); non-turbo runs a 3-second countdown before the next part.
5. You can Pause, Skip, Mark Done, Retry, or Show QR for the current part at any time.

**Manual mode**

- Every part is listed with its amount, destination account and reference. Only the current row has actions: Pay, Show QR, Done.
- Marking a part paid or failed unlocks the next row.
- Cancelling returns to the plan without deleting it.

**Result handling**

| UPI app returns | SplitPay does |
|---|---|
| Success / submitted | Opens the confirmation sheet. It does **not** claim the money arrived. |
| Explicit failure | Marks that attempt failed and opens the QR fallback for the same part. |
| Cancelled / no extras | Opens the confirmation sheet with the part's amount. |
| Nothing (user backs out) | Returning to the app also opens the confirmation sheet. |

**QR fallback**

Any part's link can be rendered as a QR (`qrcode.min.js`), copied, saved as a PNG (Android 10+), or shared through the native share sheet. This exists for cases where a UPI app refuses an intent payment to a personal VPA, notably some Paytm flows.

### Step 5 — Done

- The receipt lists every part with ✓/✕ and, for a multi-account payee, the account it was sent to.
- The estimated MDR saving is shown when the total is above ₹2,000.
- The run is written to pay history (complete, partial or failed), UPI and amount history are updated, and the payment counter increments.
- Copy the ledger or share it (WhatsApp / system share sheet).

---

## 5. Receive mode, step by step

```
ACCOUNTS ──▶ QR ──▶ share / print
name + up to 12 UPI IDs
```

1. Enter a business name. Long or non-Latin names are shortened inside the QR (`fitName()`) so the code stays scannable; the screen says when that happened.
2. Add UPI IDs one at a time, paste several separated by spaces/commas/semicolons, or scan an existing QR. Duplicates are ignored case-insensitively; invalid IDs are rejected; the 12-account cap is enforced in the editor, storage and QR builder.
3. Mark any account as primary (it moves to the top).
4. Generate the QR. The payload is:

```
upi://pay?pa=<primary>&pn=<name>&cu=INR&spx=<account2>~<account3>~…
```

- Any ordinary UPI app sees a normal payment link and pays `pa`, ignoring `spx`.
- SplitPay reads `pa` plus every `spx` entry, then spreads a payer's parts across those accounts.
- The account list is capped at 12 and validated before it is encoded.
- A very dense QR (69+ modules) shows a warning suggesting fewer/shorter IDs or printing the shared image larger.

5. Share the QR as a poster PNG (business name, QR, caption), save it to `Pictures/SplitPay`, or copy the link.
6. If Notification Access is granted, observed credits appear in a live list while the QR screen is open.

Every generated QR is logged to Receive history as a **creation** event. An offline QR has no backend behind it, so the app cannot know whether anyone scanned or paid it. Connected-mode orders are different: their reported/reconciled state lives on the gateway and is shown on the order screen.

#### Connected mode

1. **Receive → Connected mode** saves the gateway URL, merchant ID and API key. The key is encrypted with the Android Keystore and used only by native code; the WebView sees `{url, merchantId, connected}`.
2. The merchant home shows **today's Claimed / Reported / Reconciled** totals (today in the device's timezone, cached for a minute, with a **Refresh today** button) plus the business name and account editor.
3. **Payment request → Create order QR** asks the gateway for an order: the server plans the parts (₹1–₹1,999 each, ≤ ₹10,000), assigns them across the receiving accounts and returns one QR carrying the order token.
4. **Orders** lists recent orders (amount, time, reconciled parts, status). Opening one shows its parts with their evidence level, UTR and transaction reference, its **Payment slots**, and refreshes while it is on screen.
5. **Reconcile from a bank statement** lives on that order screen: choose the bank's CSV/TSV export (read locally, 256 KB limit) or paste `amount UTR` lines, tap **Preview matches**, and see green/amber/grey rows — will match, ambiguous (with the candidate part numbers), unmatched — plus a count of unreadable rows. Only **Match N parts** writes anything.
6. The same operations, plus enrollment, account editing, a webhook delivery log with replay, and a CSV export, are available in the gateway's server-rendered console at `/admin` — no terminal needed.
7. The order QR's token also opens a **payer page** on the gateway (`/o/<token>`): the plan, a claim form and, after claiming, a receipt. It is server-rendered, needs no JavaScript, and is for a payer who does not have SplitPay installed. Those claims are the same alert-level evidence as in-app claims.

##### Using payment slots

A session is one customer's attempt at one part. The gateway allows **one open session per receiving account**, so the order screen shows them as a queue: a part either holds its account's slot or waits behind the part that does. Slots are optional — a part can be paid without one — but they stop two equal-amount parts from landing on the same account at the same moment, which is what makes the statement ambiguous later.

1. **Open the request.** Receive → **Orders** → tap an order. Under its parts, **Payment slots** lists every part with the amount, destination account, state and countdown.
2. **Start slot** when the customer is ready for that part. A free account makes the slot `ACTIVE` with a 5-minute clock; a busy account leaves it `INITIATED` ("Queued behind the active slot") and starts it automatically when the account frees up.
3. **Customer paid** moves the active slot to `PROCESSING` and starts the 30-second confirmation window. A bank alert on the part closes it as `OBSERVED_SUCCESS` without a tap.
4. **Cancel** closes a slot you no longer need. Closing a slot — by observation, failure, cancellation or expiry — promotes the oldest queued part for that account.

| State | Shown as | Clock | Frees the account |
| --- | --- | --- | --- |
| `INITIATED` | Queued behind the active slot | — | — |
| `ACTIVE` | Active · m:ss left | 5 minutes | on expiry |
| `PROCESSING` | Customer says paid · m:ss to confirm | 30 seconds | on failure or observation |
| `OBSERVED_SUCCESS` | Observed — alert only | — | yes |
| `EXPIRED` / `FAILED` / `CANCELLED` | terminal label | — | yes |

Countdowns tick locally once a second and re-read the gateway when they reach `0:00`, because the server settles expiry on read. Cancelling the whole request cancels the slots it was holding, so the account is not blocked for the rest of the 5 minutes. `OBSERVED_SUCCESS` is still an alert: sessions never write to the order's parts, and only statement reconciliation marks a part `RECONCILED`.

---

## 6. The payment link, precisely

The web runner (`runner.js` → `mkLink()`) currently builds:

```
upi://pay?pa=<VPA>&pn=<name>&am=<amount>&tn=<note>[&mc=<4-digit MCC>]
```

- `pa` is required; `pn` falls back to the local part of the VPA rather than the word "Merchant", which can trigger anti-spoofing warnings.
- `am` is sent with two decimals.
- `cu` is omitted. INR is the UPI default under NPCI spec v1.1 §4, and the native `UpiLinkBuilder` omits it too, so both paths now emit the same field set.
- `tn` is stripped to letters, digits and spaces and capped at 50 characters. A part suffix is appended when there is more than one part.
- `mc` is copied from a scanned merchant QR only when it is exactly four digits.
- Dynamic fields from a scanned QR — `sign`, `mode`, `orgid`, `tid`, `tr` — are **never** copied, because changing the amount invalidates the QR's signature.
- `tr` is never emitted. NPCI reserves the transaction reference for registered merchant acquirers; an arbitrary value can make bank switches reject the payment after PIN entry. SplitPay's `LGR…` references stay on-device.

The native `openUpiPayment` bridge method uses `UpiLinkBuilder` and emits only `pa`, `pn`, `am`, plus optional `tn`, `mc` and `mode` — no `cu`, no `tr`. The live runner path builds the same field set in `mkLink()` and hands the link to `payWithUpi`, which validates `pa` and launches it; it does not rebuild the link. The Receive-mode merchant QR is the deliberate exception: it keeps `cu=INR` because it is meant to be read by any UPI app.

---

## 7. How the pieces fit

### WebView modules

```
┌───────────────────────────── WebView (local HTTPS origin) ─────────────────────────────┐
│                                                                                        │
│  screen modules                             core services                              │
│  ┌──────────────────────────────────────┐   ┌───────────────────────────────────────┐  │
│  │ screens.js   steps 1–3               │   │ events.js       EventBus + EV         │  │
│  │ split.js     split + assign          │   │ state.js        S + limits            │  │
│  │ runner.js    auto/manual             │   │ statemachine.js FSM                   │  │
│  │ camera.js    scan                    │   │ dom.js          DOM helpers           │  │
│  │ merchant.js  receive QR              │   │ validator.js    UPI/amount            │  │
│  │ gateway.js   orders/claims/imports   │   │                                       │  │
│  │ dashboard.js history                 │   │ utils.js        toast/esc/ref         │  │
│  │ settings.js  app prefs               │   │ nav.js          goTo + modals         │  │
│  │ about.js     About/MDR/update        │   └───────────────────────────────────────┘  │
│  └──────────────────────────────────────┘                                              │
│                                                                                        │
│  data                                       vendored QR libraries                      │
│  ┌──────────────────────────────────────┐   jsQR.min.js     decode                     │
│  │ storage.js   localStorage sp_*       │   qrcode.min.js   encode                     │
│  │ upiqr.js     QR build/parse (+ spx)  │                                              │
│  └──────────────────────────────────────┘                                              │
│                                                                                        │
│  bridge.js  native adapter: AndroidBridge wrappers · appConfirm/appPrompt              │
│             onUpiResult · onPaymentReceived · clipboard/share/download fallbacks       │
└────────────────────────────────────┬───────────────────────────────────────────────────┘
                                    │ window.AndroidBridge (@JavascriptInterface)
                                    ▼
```

Scripts are plain `<script>` tags with no bundler, so load order matters. `index.html` loads the core first (`events.js`, `dom.js`, `state.js`, `validator.js`, `upiqr.js`, `storage.js`, `statemachine.js`, `utils.js`, `nav.js`), then the screens (`split.js`, `screens.js`, `runner.js`, `camera.js`, `merchant.js`, `gateway.js`, `dashboard.js`, `settings.js`, `about.js`), and `bridge.js` last so it can wrap the finished globals.

### Native layer

```
┌─────────────────────────── Native Android (single Activity) ───────────────────────────┐
│                                                                                        │
│  MainActivity   WebView setup · insets · splash · back routing · ActivityResult        │
│      │                                                                                 │
│      ├── AndroidBridge          clipboard, share text/PNG, save QR, prefs, dialogs,    │
│      │                           installed UPI apps, notification-access status        │
│      ├── SplitPayWebViewClient  serves assets; intercepts upi:// / intent://           │
│      ├── UpiLauncher            explicit package, else picker/chooser; awaits result   │
│      ├── UpiAppCatalog · PreferenceManager · UpiLinkBuilder · UpiResponseParser        │
│      └── PaymentNotificationService   optional Notification Access; allow-listed       │
│                                       bank / UPI / SMS apps → PaymentCredit            │
│                                                                                        │
│  SharedPreferences: theme · turbo · payment count · preferred UPI app                  │
└────────────────┬───────────────────────────────────┬───────────────────────────────────┘
                │ ACTION_VIEW upi://…               │ credit notification
                ▼                                   ▼
        installed UPI app                     bank / UPI app notification
                └───────── result ──────────────────┴──▶ onUpiResult / onPaymentReceived
```

Both return arrows land back in `bridge.js`: `onUpiResult(status, raw, attemptId)` for a payment result, and `onPaymentReceived(amount, utr, sender, pkg)` for an observed credit. Anchor navigation to `upi://` is caught by `SplitPayWebViewClient`, so the bridge path and the plain-link path both end in the same `UpiLauncher`.

### Live paths

1. **Pay** — `screens.js` (payee, amount) → `split.js` (plan) → `runner.js` → `mkLink()` → `payWithUpi()` (Manual/Turbo) or an `<a href="upi://…">` navigation → `SplitPayWebViewClient` → `UpiLauncher` → UPI app → result → `onUpiResult` → confirmation sheet → `finish()` → `storage.js`.
2. **Receive** — `merchant.js` → `UpiQr.build()` → qrcodejs matrix → canvas/poster/share; with Notification Access, `PaymentNotificationService` → `onPaymentReceived` → live observed-credits card. In Connected mode, `gateway.js` asks the gateway for an order and renders its QR, parts and payment slots instead; credits on the open order are reported as alerts and close that part's slot, and the order screen previews and commits statement imports.
3. **Data** — `storage.js` writes history and preferences; `settings.js` writes the UPI app choice through the bridge. `about.js`'s GitHub release check is the only outbound request in the offline app; `gateway.js` adds calls to a merchant-configured gateway only in Connected mode.
4. **Browser mode** — without `window.AndroidBridge`, `bridge.js` falls back to `navigator.clipboard`, `navigator.share`, `<a download>` and native `confirm`/`prompt`.

- **UI:** vanilla HTML/CSS/JS with no build step, served from bundled assets. It also runs in a normal browser, where `bridge.js` falls back to `navigator.clipboard`, `navigator.share`, `<a download>` and native `confirm`/`prompt`.
- **Native bridge:** clipboard, sharing text/images, saving QR images, installed UPI app list, default app preference, notification-access status/settings, native dialogs, theme/turbo prefs, payment lifecycle events, and toast feedback.
- **UPI launch:** `UpiLauncher` prefers the user's default app with `setPackage`, otherwise offers a native app picker if several are installed, otherwise falls back to the system chooser. Every path awaits the result.
- **Payment state:** `state.js` holds the single mutable `S` object; `statemachine.js` guards screen transitions; `screens.js`/`split.js`/`runner.js` drive the flow.
- **Storage:** `storage.js` wraps `localStorage` under the `sp_` prefix. Keys include theme, turbo default, split mode, last amount, UPI history, payment count, merchant profile, pay history and receive history. All reads are defensive because storage can throw in restricted WebViews.

### Guardrails

| Rule | Value | Where |
|---|---|---|
| Max amount per part | ₹1,999 | `MAX_PART` (`state.js`) |
| Max total per run | ₹10,000 | `AMT_MAX` (`state.js`) |
| Max parts | 200 | `getMaxParts()` |
| Max merchant accounts | 12 | `MAX_MERCHANT_UPIS` |
| UPI ID length | 100 chars | `Validator.upi()` |
| UPI name length | 50 chars in the link | `mkLink()` / `fitName()` |
| Random parts | all amounts unique | `randomSplit()` + `Validator.splitPlan()` |
| Ledger reference in link | never | `mkLink()` / `UpiLinkBuilder` |
| Unvalidated launch | blocked | `payWithUpi` checks `pa` natively |

---

## 8. Data, privacy and offline behavior

- All app data lives in the WebView's `localStorage` on the device. History can be cleared from Settings or per-record from the Dashboard.
- Native preferences live in `SharedPreferences` (`theme`, `turbo`, payment count) and `upi_settings` (the chosen UPI app).
- `allowBackup=false` and backup/data-extraction exclusions keep the local data out of cloud backups.
- No UPI credentials, PINs, card numbers or bank logins are ever requested or stored.
- UPI links open installed apps through Android intents; they are not sent over HTTP by SplitPay.
- In the offline app the only outbound request is the About tab's GitHub release check. It fails gracefully and offers a manual Releases link.
- **Connected mode:** every gateway call is made by native code over HTTPS; the merchant key is Keystore-encrypted and never enters the WebView. A payer's part report — in the app or on the gateway's `/o/<token>` payer page — is an alert, not settlement; only statement reconciliation marks a part reconciled.
- **Connected mode moves data to your own server.** Orders, parts and reconciliation state live in the gateway's SQLite file, and the statement text you import is used there to match amounts and UTRs. Back that file up and treat it as a financial record (`server/docs/DEPLOYMENT.md`).
- Notification access is optional, can be revoked in Android settings, and only notifications from the built-in allow-list are read.
- Share images are written to the app's private cache and exposed one file at a time through a scoped `FileProvider`.

---

## 9. Limits and known behavior

- **Android only.** No iOS or web deployment; the UI runs in a browser for development only.
- **No backend by default.** Without Connected mode the app cannot see whether a merchant QR was paid or reconcile settlements. Even with a gateway, the app cannot issue refunds or move money.
- **No payment confirmation guarantee.** A UPI success response is shown as "returned", not "paid"; you confirm manually. Notification-based auto-verify is best-effort.
- **Several transactions.** Banks may cap daily transaction count or amount, and rapid repeats can be flagged. Manual mode with pauses reduces this.
- **Personal VPAs are not merchants.** Some UPI apps reject intent payments to personal handles (for example, some Paytm accounts); the QR fallback exists for that case.
- **MDR numbers are estimates.** Verify current NPCI/RBI guidance; the app's figures are illustrative.
- **A merchant QR is only as good as its account list.** SplitPay validates the format of each VPA, not who owns it.
- **Reconciliation is only as good as the statement.** The gateway matches amount (and UTR where present); ambiguous rows are shown with their candidate parts and left untouched for a human.
- **Receive history is a creation log.** It records QR generation, never payment.
- **The `splitpay://` deep link is registered** so returning from a UPI app reuses the single Activity, but the web layer does not read data from it yet.

---

## 10. Where to look in the code

| You want to change… | Start here |
|---|---|
| Split math, part limits, account assignment | `assets/js/split.js`, `assets/js/state.js`, `assets/js/validator.js` |
| Payment execution, confirmations, receipt | `assets/js/runner.js` |
| UPI link/QR parsing and merchant QR format | `assets/js/upiqr.js` |
| Scanning (camera/gallery) | `assets/js/camera.js` |
| History, search, repeat, undo | `assets/js/dashboard.js`, `assets/js/storage.js` |
| Default UPI app picker, clear data | `assets/js/settings.js`, `util/UpiAppCatalog.kt` |
| UPI launch behavior and result parsing | `webview/UpiLauncher.kt`, `MainActivity.kt`, `util/UpiResponseParser.kt` |
| Native bridge surface | `bridge/AndroidBridge.kt` |
| Auto-verify notifications | `service/PaymentNotificationService.kt`, `assets/js/bridge.js`, `assets/js/merchant.js`, `assets/js/gateway.js` |
| Gateway calls, orders, statement import | `assets/js/gateway.js`, `net/GatewayClient.kt` |
| Gateway server, console, API contract | `server/src/*.js`, `server/openapi.yaml`, `server/docs/DEPLOYMENT.md` |

The JavaScript layer can be iterated on without Gradle:

```bash
cd app/src/main/assets
python3 -m http.server 8000
# open http://localhost:8000/index.html
```

Native bridge calls are absent in that context, so clipboard, sharing, UPI launch and notification features fall back or are unavailable.
