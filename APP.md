# SplitPay — How the App Works

> A working guide to what SplitPay does, how a payment moves through it, and where the limits are.
> For feature marketing, screenshots and build instructions see [README.md](README.md); for the threat model see [SECURITY.md](SECURITY.md).

SplitPay is an Android UPI utility with two modes:

| Mode | Who it is for | What it produces |
|---|---|---|
| **Pay** | Anyone paying a large UPI bill | A guided sequence of small `upi://pay` transactions, each ≤ ₹1,999 |
| **Receive** | A merchant or anyone collecting money | One QR code that encodes up to 12 UPI accounts |

The default order book runs on the device. There is no account, no analytics and no SplitPay-operated server; merchant payment requests are hosted in the app itself (`local.js`). Nothing leaves the device unless you choose it: the optional "check for updates" call to GitHub in About, internet checkout through your own Worker, calls to a gateway URL you configure yourself, and the optional **Host on this phone** switch, which serves a payer page over the local Wi-Fi only (port 8787; an inbound listener on your private network, never the internet).

---

## 1. The problem it solves

A merchant can receive one bill across multiple accounts. SplitPay plans separate transfers of up to ₹1,999 each. For example, ₹4,500 becomes three ₹1,500 payments. With two accounts, the default assignment is first, second, first.

Each transfer counts toward the bank’s limits. Check transaction history before retrying. Fee examples are illustrative and depend on the merchant’s provider.

For a component map and data flow see [Architecture](ARCHITECTURE.md).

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
- See a receipt with per-part ✓/✕, an estimated fee difference, and share or copy it.
- Repeat any past payment from the Dashboard.
- Resume or discard an interrupted run: the unfinished run is saved on the device and offered again at the next open.

### Receive mode

For a remote bill, create an order on this phone and tap **Share QR image**. The payer saves it, opens **Pay → Choose image** and checks all destinations before authorising each transfer. The picture cannot send reports or be revoked. After the first report the app hides the full-bill QR. Use **Orders** to check remaining amounts.

For a customer without SplitPay on another network, connect a [private checkout Worker](relay/README.md) under **Settings → Internet hosting**. Create an order on this phone, tap **Share internet link**, then send the link or show the new browser QR. Reports arrive while viewing the order and can be recovered for 24 hours from initial publication. A link expires after 30 minutes. Confirm successful closure before disconnecting.

For an entire shared order book across devices, connect a reachable HTTPS gateway under **Receive → Wi-Fi, bank alerts & order storage → Order storage** before creating the request. Share the order link privately. Check **History → Receive history** for daily totals and **Review orders** for individual bills.

- Store a business name and up to **12 UPI IDs** on the device.
- Add accounts by typing, pasting several at once, or scanning an existing QR.
- Reorder accounts so any one is the **primary** account.
- Generate **one QR** that contains every account.
- Share the QR as a print-ready PNG poster, save it to `Pictures/SplitPay`, or copy the underlying link.
- Optionally enable **Bank alerts** (Android Notification Access) to detect incoming bank/UPI credit notifications and show a live list of observed credits.
- **Order hosting:** create a payment request for an amount and show its QR. By default it is hosted **on this phone** — the plan, its parts, its **payment slots** (one attempt at a time per receiving account, with 5-minute / 30-second countdowns) and statement matching all run in the app, and the QR carries the plan so the payer needs no connection. Turn on **Host on this phone** and a payer on the same Wi-Fi can also open the request in any browser at `http://<phone-ip>:8787/o/<token>` and report a part they paid (an alert, not settlement). A merchant who wants one order book across devices can instead host the optional `server/` gateway: the same screen then creates the order server-side, and adds CSV/TSV import, the `/admin` console, webhooks and a payer page. Either way a second screen lists recent orders and today's **Claimed / Reported / Reconciled** totals. The gateway console also adds **group bills** — one merchant bill split between named people, each with a private `/o/<token>` payer page that works in any browser and with the SplitPay app — plus **Reports**, an IST date-ranged daily close with a part-level CSV export. The gateway runs on a PC or on an Android phone with Termux; see [`server/docs/SELF-HOST.md`](server/docs/SELF-HOST.md).

### Dashboard

- **Pay history** — the last 50 completed runs, including partial and failed ones, with per-part status, destination account and an example fee difference.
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
- Incoming credits never confirm an outgoing transfer. For an open Receive order only a unique pending amount can be reported by the listener. Equal parts require manual review.
- This is a convenience, not bank-grade verification: it can miss a payment, misread an amount, or fire on an unrelated credit.
- The allow-list lives in `ALLOWED_PACKAGES` (`service/PaymentNotificationService.kt`): known UPI apps, major Indian bank apps and the default SMS apps. Notifications from any other app are ignored. Notification Access is off until the user grants it, and can be revoked in Android settings at any time.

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
- A debounced hint shows how many parts the amount needs.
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
2. Tapping Pay records an attempt and calls the native `payWithUpi(link, attemptId)` bridge. Repeated taps during an attempt are ignored. A browser uses a UPI link.
3. Android opens the preferred UPI app or an app picker. Closing the picker before launch releases the attempt.
4. On return, compare the amount and recipient with your bank history. **Still pending** keeps this part open. Tapping Pay again opens the review sheet. Choose **Paid** only after checking. Turbo can open the next part after confirmation. An unfinished run is available for up to 24 hours on this device.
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

**Resuming an interrupted run**

If the app closes mid-run (a crash, the system closing the WebView, or a force stop), the run is saved as a pending record (`sp_run`). The next time the Amount screen opens, a banner shows how many parts are already paid and offers **Resume** — which restores the outcomes and evidence and continues at the first unfinished part — or **Discard**. A run is never resumed automatically. Each part is reported to the gateway once; a resumed run does not re-report a part that was already reported.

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

Every generated plain merchant QR is logged to Receive history as a **creation** event. It has no order behind it, so the app cannot know whether anyone scanned or paid it. Payment requests are different: they are tracked on their order screen, whichever host keeps them.

#### Order hosting — this phone (default), Host on this phone (Wi-Fi), or a gateway

1. **Receive → Order storage** picks the host. **This phone** needs no setup; **Self-hosted gateway** saves the gateway URL, merchant ID and API key. The key is encrypted with the Android Keystore and used only by native code; the WebView sees `{url, merchantId, connected}`. **Host on this phone (same Wi-Fi)** is an independent switch, off by default: it starts a small HTTP server on the phone's Wi-Fi address — port 8787 — kept alive by a foreground service, and every hosted order gets a LAN link for a payer on the same network.
2. The merchant home shows **today's Claimed / Reported / Reconciled** totals (today in the device's timezone; the phone's order book is read directly, a gateway is cached for a minute, and **Refresh today** forces a read) plus the business name and account editor.
3. **Request payment → Create order QR** plans the parts (₹1–₹1,999 each, ≤ ₹10,000) and assigns them across the receiving accounts. On this phone the plan goes into the QR itself (`spq`), so a SplitPay payer loads it offline; on a gateway the QR carries a short order token and the payer fetches the plan.
4. **Orders** shows 25 requests at a time. Search by amount, note, order ID, UPI ID or UTR. Choose **Needs review** for open bills with reported parts. Today’s totals exclude cancelled requests. Open a matching request to inspect individual transfers.
5. Open **Reconcile from a bank statement**. Choose a CSV or TSV (256 KB, 1,000 credits) or paste up to 200 lines of `amount UTR`. The 12-digit UTR is optional. A file stays on this phone in local mode. In gateway mode the server receives the file at preview. Check the date, amount, receiving account and reference in your bank history before choosing **Match**. If multiple credits have the same amount, look up the correct UTR first. Edits require a fresh preview. Without a UTR, an amount alone cannot identify a credit across orders.
6. On a gateway, the same operations plus enrollment, account editing, a webhook delivery log with replay, and a CSV export are available in its server-rendered console at `/admin` — no terminal needed.
7. On a gateway, the order QR's token also opens a **payer page** (`/o/<token>`): the plan, a claim form and, after claiming, a receipt. It is server-rendered, needs no JavaScript, and is for a payer who does not have SplitPay installed. Those claims are the same alert-level evidence as in-app claims.

An offline picture sends no reports. For a browser on the same trusted network enable **Wi-Fi sharing**. then a payer on the same Wi-Fi can open `http://<phone-ip>:8787/o/<token>` in any browser, pay a part via its UPI link and report it (optional 12-digit UTR). That report arrives on the phone as an alert and moves the part to **Reported**; **Report payment** re-syncs the order so the payer's open page shows it. Either way only pasted statement lines (or gateway reconciliation) become **Reconciled**.

##### Host on this phone (same Wi-Fi)

- **Receive → Wi-Fi, bank alerts & order storage → Start Wi-Fi sharing** starts the Android listener on port 8787. Open a request and tap **Share payment link** or **Copy link**. Send that order-specific link only to the customer. Stop sharing from Receive or the service notification. If the Wi-Fi address changes, restart sharing and send the new link.
- The payer page (`/o/<token>`) is plain HTML + CSS with no JavaScript, a strict CSP, `no-store` caching and framing refused — the same design as the gateway's payer page. It lists the parts, offers a `Pay ₹X` UPI button per unpaid part and a claim form; after submitting, a banner confirms the report or explains the error.
- Reports are alerts. A reconciled part is not offered and cannot be claimed; a UTR already on another part is refused (`REFERENCE_ALREADY_USED`); a repeat report that adds nothing is silent.
- Cross-site form posts are refused (`Origin`/`Sec-Fetch-Site`), request lines and form bodies are size-capped, and the order registry is bounded (newest 50 in `SharedPreferences` under `lanOrders`).
- **LAN only, plain HTTP.** Anyone on the same Wi-Fi who has the link can open it — treat the link as the credential. Turn hosting off when you don't need it.

##### Using payment slots

A session is one customer's attempt at one part. The order host allows **one open session per receiving account**, so the order screen shows them as a queue: a part either holds its account's slot or waits behind the part that does. Slots are optional — a part can be paid without one — but they stop two equal-amount parts from landing on the same account at the same moment, which is what makes the statement ambiguous later.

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

Countdowns tick locally once a second and re-read the host when they reach `0:00`, because expiry is settled on read (on this phone the app does it, on a gateway the server does). Cancelling the whole request cancels the slots it was holding, so the account is not blocked for the rest of the 5 minutes. `OBSERVED_SUCCESS` is still an alert: sessions never write to the order's parts, and only statement reconciliation marks a part `RECONCILED`.

##### Gateway extras: group bills, daily close and webhooks

These exist in the gateway's `/admin` console and API; the phone-only host and the app screen do not create them.

- **Group bills:** one bill split between 2–20 named people, with equal, custom or weighted shares. Each share becomes a normal order with its own token and private payer page, so a payer can scan it with the SplitPay app or open `/o/<token>` in a browser. A payer page shows only that person's share; it never shows the group id or other names. One statement can reconcile the whole group; equal amounts stay ambiguous unless a claimed UTR breaks the tie. Cancelling the group cancels every share and frees its slots.
- **Daily close:** an IST date-ranged summary (`GET /api/v1/summary`) and a part-level CSV (`GET /api/v1/export.csv`). Cancelled orders are counted separately and left out of money totals. The console **Reports** page shows the same close and links to the CSV.
- **Webhooks:** every order and group change queues a signed delivery with retries and replay; the console shows the delivery log.

##### Order and part states

| State | Meaning |
| --- | --- |
| `CREATED` | Order exists; no part reported yet. |
| `PARTIALLY_OBSERVED` | At least one part was reported or claimed. |
| `OBSERVED` | Every part was reported or claimed (an alert, not settlement). |
| `RECONCILED` | Every part matched an imported bank statement. |
| `CANCELLED` | Order closed by the merchant before reconciliation. |

Each part is `PENDING`, `OBSERVED` or `RECONCILED`. The evidence level rises from `0` (nothing reported) to `1` (payer claim), `2` (merchant device bank alert) and `3` (statement match). Only `RECONCILED` means the money was matched against a statement.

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
│  │ local.js     on-phone order host     │   │                                       │  │
│  │ host.js      Wi-Fi payer page host   │   │                                       │  │
│  │ gateway.js   hosting/claims/imports  │   │                                       │  │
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

Scripts are plain `<script>` tags with no bundler, so load order matters. `index.html` loads the core first (`events.js`, `dom.js`, `state.js`, `validator.js`, `upiqr.js`, `storage.js`, `statemachine.js`, `utils.js`, `nav.js`), then the screens (`split.js`, `local.js`, `screens.js`, `runner.js`, `camera.js`, `merchant.js`, `gateway.js`, `host.js`, `dashboard.js`, `settings.js`, `about.js`), and `bridge.js` last so it can wrap the finished globals.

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
│      ├── HostService · LanHost        optional "Host on this phone": Wi-Fi HTTP :8787  │
│      │                                 + foreground notification; HostBridge → JS     │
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
2. **Receive** — `merchant.js` → `UpiQr.build()` → qrcodejs matrix → canvas/poster/share; with Notification Access, `PaymentNotificationService` → `onPaymentReceived` → live observed-credits card. For payment requests, `gateway.js` dispatches to the chosen host: `local.js` keeps the order, parts and slots on the phone (the QR carries the plan), or the optional gateway stores them server-side; credits on the open order are reported as alerts and close that part's slot, and the order screen previews and commits statement matches. When **Host on this phone** is running, `host.js` shares the order with the native host and polls its claim queue; a payer's browser report moves the part to Reported and syncs back to the payer page.
3. **Data** — `storage.js` writes history and preferences; `settings.js` writes the UPI app choice through the bridge. `about.js`'s GitHub release check is the only outbound request in the offline app; `gateway.js` adds calls to a merchant-configured gateway only when the merchant chooses it as the order host. The internet link feature uses a separate Worker through the native HTTPS client. Host on this phone adds no outbound calls: it is a local listener (`LanHost.kt`) that payers on the same Wi-Fi reach.
4. **Browser mode** — without `window.AndroidBridge`, `bridge.js` falls back to `navigator.clipboard`, `navigator.share`, `<a download>` and native `confirm`/`prompt`.

- **UI:** vanilla HTML/CSS/JS with no build step, served from bundled assets. It also runs in a normal browser, where `bridge.js` falls back to `navigator.clipboard`, `navigator.share`, `<a download>` and native `confirm`/`prompt`.
- **Native bridge:** clipboard, sharing text/images, saving QR images, installed UPI app list, default app preference, notification-access status/settings, native dialogs, theme/turbo prefs, payment lifecycle events, and toast feedback.
- **UPI launch:** `UpiLauncher` prefers the user's default app with `setPackage`, otherwise offers a native app picker if several are installed, otherwise falls back to the system chooser. Every path awaits the result.
- **Payment state:** `state.js` holds the single mutable `S` object; `statemachine.js` guards screen transitions; `screens.js`/`split.js`/`runner.js` drive the flow.
- **Storage:** `storage.js` wraps `localStorage` under the `sp_` prefix. Keys include theme, turbo default, split mode, last amount, UPI history, payment count, merchant profile, pay history, receive history, the pending run (`sp_run`), on-phone orders (`sp_local_orders`) and the order-host choice (`sp_host`). All reads are defensive because storage can throw in restricted WebViews.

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
- Native preferences live in `SharedPreferences` (`theme`, `turbo`, payment count), `upi_settings` (the chosen UPI app) and `lanOrders` (the Host on this phone order registry, newest 50).
- `allowBackup=false` and backup/data-extraction exclusions keep the local data out of cloud backups.
- No UPI credentials, PINs, card numbers or bank logins are ever requested or stored.
- UPI links open installed apps through Android intents; they are not sent over HTTP by SplitPay.
- In the offline app the only outbound request is the About tab's GitHub release check. It fails gracefully and offers a manual Releases link.
- **On-phone hosting keeps orders on the device** in `localStorage` (`sp_local_orders`). The QR is merchant-supplied data, validated on read (whole-rupee parts, sum, account indexes); it moves no money. Clearing app data erases the order book, so export anything you need first.
- **Host on this phone** also keeps a shared copy of each hosted order's parts in `SharedPreferences` (`lanOrders`) so the payer page can be rendered; it leaves the device only over your local Wi-Fi to the payer who has the link — never the internet. Stop hosting to close the listener.
- **Gateway hosting:** every gateway call is made by native code over HTTPS; the merchant key is Keystore-encrypted and never enters the WebView. A payer's part report — in the app or on the gateway's `/o/<token>` payer page — is an alert, not settlement; only statement reconciliation marks a part reconciled.
- **A gateway moves data to your own server.** Orders, parts and reconciliation state live in the gateway's SQLite file, and the statement text you import is used there to match amounts and UTRs. Back that file up and treat it as a financial record (`server/docs/DEPLOYMENT.md`).
- Notification access is optional, can be revoked in Android settings, and only notifications from the built-in allow-list are read.
- Share images are written to the app's private cache and exposed one file at a time through a scoped `FileProvider`.

---

## 9. Limits and known behavior

- **Android only.** No iOS or web deployment; the UI runs in a browser for development only.
- **Order hosting is not a payment rail.** A plain merchant QR has no order behind it at all. A payment request can only collect evidence this phone sees (bank alerts, a merchant tap, a pasted statement) plus — when **Host on this phone** is on and the payer is on the same Wi-Fi — a browser report from the payer (still only an alert). Even with a gateway, the app cannot issue refunds or move money.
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
| Bank alert notifications | `service/PaymentNotificationService.kt`, `assets/js/bridge.js`, `assets/js/merchant.js`, `assets/js/gateway.js` |
| On-phone orders, slots, statement matching | `assets/js/local.js`, `assets/js/upiqr.js` |
| Host on this phone (Wi-Fi payer page) | `host/LanHost.kt`, `host/HostBridge.kt`, `host/HostService.kt`, `assets/js/host.js` |
| Gateway calls, orders, statement import | `assets/js/gateway.js`, `net/GatewayClient.kt` |
| Gateway server, console, API contract | `server/src/*.js`, `server/openapi.yaml`, `server/docs/DEPLOYMENT.md` |
| Group bills | `server/src/groups.js`, `server/src/admin.js`, `server/test/group-bills.test.js` |
| Daily close and CSV export | `server/src/reports.js`, `server/src/admin.js`, `server/test/reports.test.js` |
| Self-host setup (.env, startup) | `server/scripts/init-env.mjs`, `server/src/index.js`, `server/docs/SELF-HOST.md` |

The JavaScript layer can be iterated on without Gradle:

```bash
cd app/src/main/assets
python3 -m http.server 8000
# open http://localhost:8000/index.html
```

Native bridge calls are absent in that context, so clipboard, sharing, UPI launch and notification features fall back or are unavailable.
