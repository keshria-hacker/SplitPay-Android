![SplitPay: Split UPI payments into parts. स्प्लिटपे: यूपीआई भुगतान हिस्सों में बाँटें](screenshots/banner.svg)

# SplitPay — Android App

## [⬇ Download SplitPay Beta v1.3.3 APK](https://github.com/keshria-hacker/SplitPay-Android/releases/download/SplitPay-BETA-v1.3.3/SplitPay-Beta.apk)

Android 7.0 or newer · 2.1 MB · [Release notes and checksum](https://github.com/keshria-hacker/SplitPay-Android/releases/tag/SplitPay-BETA-v1.3.3)

**Already using SplitPay?** The beta installs as a second app with an empty order book. Keep the original app installed to access your orders, history and saved UPI IDs.

[Download the original SplitPay v1.3.2 APK](https://github.com/keshria-hacker/SplitPay-Android/releases/latest/download/SplitPay.apk)

SplitPay is a free Android app for splitting UPI payments and receiving them across up to 12 UPI IDs. Orders live on the merchant’s phone by default. A laptop, cloud account and separate server installation are optional.

**[GitHub releases](https://github.com/keshria-hacker/SplitPay-Android/releases) · [User guide](APP.md) · [Architecture](ARCHITECTURE.md) · [Security](SECURITY.md)**

## Receive your first payment request

1. Open **Receive**, enter your business name if desired, add a UPI ID and tap **Done**. Add more accounts under **Edit**.
2. Enter the amount and tap **Create order QR**. A SplitPay customer scans it to review the assigned accounts. **Business QR** creates a reusable code without a fixed amount.
3. For a customer elsewhere, tap **Share QR image**. They save the PNG and open **SplitPay → Pay → Choose image**. Check the amount and recipients together before paying. The picture carries the entire plan and needs no public host.
4. For a customer without SplitPay, connect both phones to the same trusted Wi-Fi. Tap **Start Wi-Fi sharing** on the order, then **Share payment link**. Stop sharing when finished.
5. Verify credits in the bank statement before handing over goods. A customer report is an alert. The app cannot guarantee settlement or fee savings.

### Send a browser link across networks

Connect your own Cloudflare Worker once under **Settings → Internet hosting**. See the [phone setup guide](relay/README.md). This requires a GitHub fork, a Cloudflare account and available quota. The APK does not include a public hosting account.

On a new phone order tap **Share internet link**. Send the link privately or show the browser QR. The customer needs a UPI app and can open checkout without SplitPay. Links last 30 minutes. Reopen **Orders** and select the bill within 24 hours to collect reports. Verify the credits with your bank before delivery. Confirm link closure before disconnecting.

### Which request should I send?

| Situation | Action | What comes back |
|---|---|---|
| Counter sign for repeat customers | **Business QR** | A reusable code. Ordinary UPI apps may see only the primary ID. |
| Customer on mobile data or another network | **Share QR image** from a new phone order | No automatic status from the picture. Check credits in your bank, then review **Orders**. |
| Customer on your trusted Wi-Fi | **Start Wi-Fi sharing → Share payment link** | The browser can send a report to the phone. |
| Remote customer without SplitPay | **Share internet link** after [one-time setup](relay/README.md) | The customer can report each part in a browser. |
| Shared gateway across networks | Connect a [self-hosted gateway](server/docs/SELF-HOST.md) with a reachable HTTPS address before creating the order, then **Share payment link** | The order screen polls the gateway for reports. Hosting and connectivity may cost money. |

Share requests privately. The image includes the note and account details. Saved copies survive cancellation. Stop using the original image after any payment. Verify pending parts before asking someone to retry. A phone on mobile data does not automatically have a public web address.

**History** opens the current mode’s records. **Settings** controls appearance and the payment app. **Help → How it works** includes this README offline. **Theme** switches light and dark. Use **Settings → System** to follow Android again.

> [!WARNING]
> ### 🚧 Beta Version — Under Active Development
> SplitPay is currently in **BETA** and is **under active development**. Features, screens, and behaviour may change, and you may run into bugs or incomplete functionality.
> - Test with **small amounts** first and always **verify each part in your UPI app's transaction history**.
> - Data formats (such as the multi-account merchant QR) may change between releases.
> - Found a bug or have a suggestion? Please open an issue (or follow [SECURITY.md](SECURITY.md) for vulnerabilities).

**SplitPay is free and open source.** No ads, no tracking, no account — and no SplitPay server is needed. Receive orders are hosted in the app itself; a merchant can optionally point it at a self-hosted gateway instead (see [Order hosting](#order-hosting-no-server-needed-by-default)).

## 📚 Documentation

| Document | What it covers |
|---|---|
| [APP.md](APP.md) | How the app works: every flow, the algorithms, limits and where to look in the code |
| [SECURITY.md](SECURITY.md) | Security policy, threat model, gateway and LAN-host hardening, reporting a vulnerability |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Project conventions, how to test changes, PR rules |
| [server/README.md](server/README.md) | The optional gateway: API, status model, webhooks, reconciliation, group bills, daily close |
| [server/docs/SELF-HOST.md](server/docs/SELF-HOST.md) | Quick start on a PC or Android phone (Termux), Wi-Fi links, backups |
| [server/docs/DEPLOYMENT.md](server/docs/DEPLOYMENT.md) | Docker, TLS, systemd, backup/restore, upgrades, troubleshooting |
| [server/openapi.yaml](server/openapi.yaml) | Machine-readable API contract (tested against the routes) |
| [GATEWAY_ROADMAP.md](GATEWAY_ROADMAP.md) | Phone-first gateway comparison, delivery phases and release tests |
| [PLAN_BEST_APP.md](PLAN_BEST_APP.md) | Product roadmap and what is shipped or open |
| [PLAN_PAY_RECEIVE.md](PLAN_PAY_RECEIVE.md) | Original pay + receive design (historical) |
| [LICENSE](LICENSE) | MIT license |



## Screenshots

Development build shown with sample data in Chromium. Wi-Fi controls use a simulated Android bridge. Release screens can differ.

| Pay | First setup | Receive |
|---|---|---|
| ![Pay](screenshots/Pay.png) | ![Setup](screenshots/Setup.png) | ![Receive](screenshots/Receive.png) |

[Dark mode](screenshots/Receive-dark.png) · [Payment request](screenshots/Order.png) · [Parts and reporting](screenshots/Parts.png)

## 📱 What the App Does

For a deeper walkthrough of the payment flow, the internals and the hard limits, see **[APP.md](APP.md)**.

**Pay mode** (default):
- **Scan or enter** any UPI ID / QR code (live camera, photo, or gallery) — including a SplitPay merchant QR (see Receive mode below)
- **Auto-splits** large amounts into ≤ ₹1,999 parts (equal or randomized, no two random parts share an amount)
- **Auto-Run mode** — sequences payments automatically, with a Turbo back-to-back option
- **Manual mode** — review and confirm each part individually
- **Show-QR fallback** — generates a payment QR for any part, scannable from a second device/app
- **UPI intent fallback** — if a UPI app rejects direct app payment (for example, Paytm for some personal VPAs), the same part's QR opens automatically instead
- **Payment verification prompt** — a returned UPI success/submitted response opens a confirmation prompt; verify the transaction in the UPI app history before marking the part paid
- **Resume after an interruption** — an unfinished run is saved; the next time you open the app, a banner offers **Resume** (from the first unfinished part) or **Discard**
- **Custom native popups** — pen-and-paper styled dialogs (light + dark)
- **Receipt sharing** — copy, or share via WhatsApp / any installed app
- **In-App Updates** — check GitHub for the latest release, then tap the download button when a new APK is available
- **Illustrative fee calculator** using a sample 0.4% rate. Ask your payment provider about actual charges.

**Receive mode** (new):
- A merchant adds up to **12 UPI IDs** and gets back **one QR**.
- Any ordinary UPI app scanning that QR pays only the **first (primary)** account — it's a completely standard `upi://pay?...` link with one extra, harmless query parameter.
- A SplitPay payer scanning it sees every account and can spread their split across them, with a balanced default assignment and per-part manual override.
- The merchant's business name and account list are saved on-device so the QR doesn't need regenerating each time.
- **Bank alerts (optional)** — with Android Notification Access granted, SplitPay reads credit notifications from an allow-list of UPI apps, banks and SMS apps, shows observed credits on the Receive screen and never confirms outgoing payments. It is best-effort and never replaces the bank statement.

#### Order hosting (no server needed by default)
- **This phone** is the default host. **Receive → Create order QR** creates payment requests entirely in the app: the amount is split into ≤ ₹1,999 parts and spread across your saved accounts, and the QR carries the whole plan (`spq`). A SplitPay payer reads that plan **offline** — parts and accounts are read-only, because those are the transactions the merchant will check. Other UPI apps still just pay the primary account.
- **Phone orders support local reconciliation.** A bank alert matching a unique amount in the open order, or **Report payment** on the order screen, marks a part **Reported — alert only**. Choose a CSV or TSV from your bank, or paste `amount UTR` lines to preview matches and mark parts **Reconciled**; ambiguous amounts are shown with their candidate parts and never guessed. A payer's own confirmation stays on their phone — with no shared server there is nothing for it to report to — unless **Wi-Fi sharing** is on, when a payer on the same Wi-Fi can report a part from a browser page; either way that report is only an alert and this phone's evidence is what counts.
- **Orders** lets you search by note, order ID, amount, UPI ID or bank reference. Choose **Needs review** for open requests with reported credits. The list shows requests kept on this device with today's **Claimed / Reported / Reconciled** totals, and each order shows its parts, UTRs and statement matching.
- **Wi-Fi sharing** lets a customer open a payment request without installing SplitPay. No computer or account is needed.

  1. Open **Receive**, enter your business name and add your UPI IDs. Put your main ID first.
  2. Enter the amount and tap **Create order QR**. Customers with SplitPay can scan the QR directly.
  3. For a browser link, connect both phones to the same trusted Wi-Fi. Tap **Start Wi-Fi sharing** on the request, then **Share payment link**. Send it only to that customer. Anyone with the link on this network can view the order and report a payment.
  4. The customer pays each part in their UPI app and returns to the browser to report it. Check your bank history before treating any report as paid. The local page uses plain HTTP on port 8787. UPI payments still need connectivity.
  5. Tap **Stop Wi-Fi sharing** in Receive or stop hosting from the notification. Changing networks or Android background limits can stop sharing. Reopen the request and share a fresh link if the address changes.

- **Self-hosted gateway (optional).** A merchant who wants one order book across devices can host [`server/`](server/README.md) on a laptop or server and choose **Receive → Order storage → Self-hosted gateway** (gateway URL, merchant ID, API key — the key is encrypted with the Android Keystore and the WebView never sees it).   Orders are then created server-side and the QR carries a short order token instead of the plan. The full gateway is one zero-dependency Node process and one SQLite file; it runs on a PC, a VPS, or an Android phone with Termux. See [`server/docs/SELF-HOST.md`](server/docs/SELF-HOST.md) for PC and phone-only setup.
- The gateway adds: a payer page (`/o/<token>`) with a claim form, slot controls and receipt for a payer without SplitPay, **group bills** (split one merchant bill between named people; each participant gets a private, app-compatible payer page and the merchant can reconcile the whole group with one statement), bank **CSV/TSV import** (header aliases, ₹ and commas, debits skipped, unreadable rows reported), a server-rendered console at `/admin`, **daily-close reports** with an IST date range and a part-level CSV for accountants, signed webhooks with replay, and an SSE state stream. It ships with a Dockerfile, compose file, OpenAPI contract and a backup script; see [`server/docs/DEPLOYMENT.md`](server/docs/DEPLOYMENT.md) and [`server/docs/SELF-HOST.md`](server/docs/SELF-HOST.md).
- Both hosts run the same **payment-session slot queue**: one attempt in flight per receiving account, a 5-minute window while the payer is in their UPI app and a 30-second window after they report payment. A slot is freed by an observation, failure, cancellation or expiry, and the next queued part is promoted. On this phone the app times the slots itself; with a gateway the server does.
- Slots are optional. To use them: open a request under **Receive → Orders**, tap **Start slot** on a part (5-minute countdown), then **Customer paid** when they say they've paid (30-second confirmation window) or **Cancel** to free the account. A part assigned to a busy account waits as **Queued** and starts by itself. See [Using payment slots](APP.md#using-payment-slots) for the full walkthrough.
- Neither host holds money or claims settlement by itself.

**History** opens the dashboard and daily totals.
- **Pay history** — one record per finished run (complete, partial or failed) with per-part status, the account each part went to, and an illustrative fee difference
- **Repeat** — rebuilds a fresh payment from any past record (payee, amount, note)
- **Receive history** — a log of the merchant QRs generated on this device. It records that a QR was *created*, not that anyone paid it. Payment requests are tracked separately under **Receive → Orders**
- **Search, share, clear** — filter either list by name/UPI ID/note/amount, share it as a plain-text summary, or delete a single record with **Undo**

**Settings** (top-bar button):
- **Default UPI app** — pick which app opens for payments, or leave it on "Ask every time"
- **Clear all data** — wipe history, saved UPI IDs, amounts and preferences on this device (the chosen UPI app is deliberately kept)

---

## 🖥 Optional Gateway (`server/`)

The gateway is a small Node.js server (zero npm dependencies, one SQLite file) for merchants who want one order book across devices. It is not needed for the app's default on-phone hosting. It adds:

- **Orders and parts owned by the server**, with a public payer view (`GET /api/v1/order/:token`) and a server-rendered payer page (`/o/:token`) for payers without the app.
- **Payment sessions (slots)** — one attempt in flight per receiving account, with 5-minute and 30-second clocks.
- **Statement reconciliation** — paste `amount UTR` lines or import a bank CSV/TSV (up to 256 KB / 1000 rows); preview first with a dry run; ambiguous rows are never guessed.
- **Group bills** — split one bill between 2–20 named people (equal, custom or weighted shares); each person gets a private payer page linked to their own order.
- **Daily close** — an IST date-ranged summary and a part-level CSV export (`/api/v1/summary`, `/api/v1/export.csv`, console **Reports**).
- **Admin console** (`/admin`) — enroll merchants, manage accounts, create orders and groups, preview and commit statements, inspect and replay webhooks, export CSV.
- **Signed webhooks** (HMAC-SHA256, retries, replay), an SSE state stream, rate limits and a backup script.

Quick start (Node.js 22.13+):

```bash
cd server
npm run setup     # creates .env with a random 256-bit admin token, shown once
npm start         # loads .env and prints the console and LAN links
# open http://localhost:8080/admin
```

See [server/README.md](server/README.md) for the API, [server/docs/SELF-HOST.md](server/docs/SELF-HOST.md) for PC and phone setup, and [server/docs/DEPLOYMENT.md](server/docs/DEPLOYMENT.md) for Docker, TLS and systemd.

---

## ⬇️ Install

> 🚧 **Beta build** — expect rough edges. Please test with small amounts first.

1. Tap **[Download SplitPay Beta v1.3.3](https://github.com/keshria-hacker/SplitPay-Android/releases/download/SplitPay-BETA-v1.3.3/SplitPay-Beta.apk)**. On Redmi, open the download notification or **Files → Downloads → SplitPay-Beta.apk**.
2. Review the Android installation prompt and tap **Install**. If prompted, allow installation for the browser or file manager you used. You can turn that permission off afterwards.
3. Make sure at least one UPI app (GPay / PhonePe / Paytm / BHIM) is installed.

**Which app should I open?** Open **SplitPay Beta** for v1.3.3. Open **SplitPay** for your existing records. The two apps store data separately.

[Beta release notes and checksum](https://github.com/keshria-hacker/SplitPay-Android/releases/tag/SplitPay-BETA-v1.3.3) · [Original app release](https://github.com/keshria-hacker/SplitPay-Android/releases/tag/SplitPay-BETA-v1.3.2) · [Build from source](#-build-instructions)

---

## 🧱 Tech Stack

| Layer | Technology | Why |
|-------|-----------|-----|
| Language | **Kotlin** (JVM 17) | Native Android, single-activity design |
| UI Shell | **WebView + WebViewAssetLoader** | UI ships as a local web app served from `https://appassets.androidplatform.net` (secure origin: camera, clipboard APIs work) |
| UI (web) | Vanilla **HTML/CSS/JS**, zero frameworks, 21 small modules | No build step for the UI — see [Code Map](#-code-map) for the breakdown |
| QR decode | **jsQR 1.4.0** (bundled locally, attribution intact) | Offline scanning, no CDN dependency |
| QR generate | **qrcode.min.js** (bundled locally) | Payment QR fallback + merchant Receive-mode QR — vendored from [qrcodejs](https://github.com/davidshimjs/qrcodejs) (MIT), attribution header intact |
| Native dialogs | **Material Components** theme + custom XML popups (`dialog/AppDialog.kt`) | Brand-consistent, DayNight aware |
| Build | **Gradle 9.6.0 / AGP 9.4.1 / Kotlin 2.2.10 / ViewBinding** | |
| Min SDK | **24** (Android 7.0) | Covers the large majority of Indian devices |
| Target SDK | **36** (Android 16) | Required for Play Store submissions/updates since Google's Aug 31, 2026 target-API deadline; `compileSdk` is pinned to 37, the max AGP 9.4.x supports |
| Optional gateway | **Node.js 22.13+ (zero npm dependencies, `node:sqlite`) + server-rendered HTML/CSS** | One process, one SQLite file; runs on a PC, a VPS, or an Android phone with Termux |

**Offline by default.** Phone orders, preferences and history use on-device storage. UPI links use Android intents. Checking for updates contacts GitHub. Optional [internet links](relay/README.md) send the selected bill to the merchant’s Worker over HTTPS.

A merchant can point the app at a **self-hosted gateway** they run ([`server/`](server/README.md)) to keep one order book across devices; that connection needs an `https://` URL plus the merchant's own key, kept encrypted in the Android Keystore and never seen by the WebView. Independently, **Host on this phone** starts a listener on the phone's Wi-Fi address (port 8787) so payers on the same network can open an order in a browser; it never reaches the internet and makes no outbound calls. Neither carries payer money or credentials, and Pay mode is unchanged.

### GitHub

If SplitPay is useful, [star the repository](https://github.com/keshria-hacker/SplitPay-Android) to support the project and help others find it.

---

## ⚙️ How the App Works — Flow

### Pay mode

```
┌────────────┐   ┌────────────┐   ┌────────────┐   ┌────────────┐   ┌──────────┐
│ 1. PAYEE   │──▶│ 2. AMOUNT │──▶│ 3. PLAN    │──▶│4. EXECUTE │──▶│ 5. DONE  │
│ scan/type  │   │ + chips    │   │ equal/rand │   │ auto/manual│   │ receipt  │
│ UPI ID     │   │ + note     │   │ + accounts │   │ turbo/pause│   │ + share  │
└────────────┘   └────────────┘   └────────────┘   └────────────┘   └──────────┘
```

**Step 1 — Payee.** Scan a UPI QR with the camera (a `setTimeout`-driven jsQR loop on a downscaled 480px frame, ~8 fps to save CPU/battery) or pick from gallery/photo, or type a UPI ID. Scanned `pa=`/`pn=` fields are validated and length-capped. If the scanned QR is a SplitPay merchant QR (see Receive mode), every account it carries is picked up here too. Saved UPI IDs appear as an autocomplete list under the field — tap one, or reach it with Tab and select it with Enter/Space.

**Step 2 — Amount.** Amount input is sanitized (integer rupees, capped at ₹10,000) and has a **×** button to clear it. Quick chips (**₹2,000 / ₹3,000 / ₹5,000 / ₹7,500 / ₹10,000**) highlight when matching, and the last used amount is pre-filled. A live hint shows how many parts the amount will split into (debounced, so typing stays smooth), and **Enter** advances to the plan screen.

**Step 3 — Plan.** The app computes the **minimum number of parts** `⌈total / 1999⌉`; you can raise it (max 200). Choose **Equal** or **Random** amounts, edit any part inline, and the sum-check bar turns green only when `Σ parts === total` and every part is within `[₹1, ₹1,999]`. **If the payee is a multi-account merchant**, each part also gets a receiving-account picker, defaulting to a balanced-by-amount assignment across all the merchant's accounts (biggest parts placed first, always onto whichever account has received the least so far); a "one part per account" shortcut and per-part manual overrides are both available.

**Step 4 — Execute.**
- *Auto-Run* hands each part to the selected UPI app. On return, check your transaction history and choose **Paid**, **Failed** or **Still pending**. Turbo opens the next transfer after confirmation. With Turbo off, a countdown prepares the next part for you to open.
- *Manual*: a ledger list where each part unlocks only after the previous one is marked paid/failed — each row shows its destination account (for multi-account merchants) and has Pay / Show-QR / Done actions.

**Step 5 — Done.** Receipt with per-part ✓/✕ and destination account, illustrative fee estimate, share or copy.

### Receive mode

```
┌──────────────────┐        ┌──────────────────┐
│ ACCOUNTS         │──────▶│ QR                │
│ name + up to 12   │       │ one QR, all      │
│ UPI IDs (add/scan/│       │ accounts encoded,│
│ paste, reorder)   │       │ share/print      │
└────────────────── ┘       └──────────────────┘
```

Add a business name and up to 12 UPI IDs (typed, pasted several at once, or scanned from an existing QR), pick which one is primary, then generate. The QR is `upi://pay?pa=<primary>&pn=<name>&cu=INR&spx=<other accounts, `~`-separated>` — a normal UPI link that any UPI app can pay, plus one extra parameter only SplitPay looks for. See [Core Algorithms](#-core-algorithms) and [SECURITY.md](SECURITY.md) for the full format and its trust properties.

### Dashboard

Two tabs over the on-device history — nothing is uploaded, and clearing a record only edits `localStorage`:

- **Pay history** — one record per finished run (complete, partial or failed), with per-part status, the account each part went to, and an illustrative fee difference.
- **Receive history** — a log of every merchant QR *generated* on this device. The app has no backend, so it cannot show whether a payer actually scanned or paid one; it is a creation log, not proof of receipt.
- **Repeat** — re-opens a past pay run prefilled with the same payee, amount and note, landing on the Amount screen ready to continue.
- **Share** — exports the visible history as a plain-text summary through the native share sheet (or WhatsApp / Web Share as a fallback).
- **Search** — one filter box for the open tab, matching a name, UPI ID, note or amount.
- **Delete** — per-record delete offers **Undo**; clear-all is confirmed by a native dialog first.

Escape (on a keyboard) or the hardware back button closes whichever dialog is on top, and focus stays inside full-screen dialogs while they are open.

---

## 🗺 Code Map

```
app/src/main/
├── AndroidManifest.xml                 # Permissions (CAMERA, VIBRATE, LAN-host service), UPI <queries>, deep links
├── kotlin/com/splitpay/app/
│   ├── SplitPayApp.kt                  # Application: enables WebView debugging in debug builds only
│   ├── MainActivity.kt                 # Slim composition root: lifecycle, insets,
│   │                                   #   launchers, back routing, WebView setup
│   ├── dialog/AppDialog.kt             # AppDialogBuilder + showAppDialog() popups
│   ├── model/
│   │   ├── AppEvent.kt                 # Sealed events the bridge dispatches into Kotlin
│   │   └── SplitPart.kt                # Typed representation of one installment
│   ├── bridge/AndroidBridge.kt         # JS→Kotlin: clipboard, share, UPI, prefs, popups
│   ├── net/
│   │   └── GatewayClient.kt            # Optional self-hosted gateway: HTTPS calls, key from Keystore
│   ├── service/
│   │   └── PaymentNotificationService.kt # Optional Bank alerts: allow-listed credit notifications
│   ├── host/                           # On-phone LAN order host (optional, off by default)
│   │   ├── LanHost.kt                  # tiny HTTP server: /o/<token> page + claim form
│   │   ├── HostService.kt              # foreground service keeping the host alive
│   │   ├── HostController.kt           # process-wide LanHost + service start/stop
│   │   ├── HostBridge.kt               # window.SplitPayHost JS bridge
│   │   └── LocalNetwork.kt             # finds the phone's Wi-Fi IPv4
│   ├── util/
│   │   ├── Extensions.kt               # isValidUpi(), callJs(), toast helpers, AndroidStringEncoder
│   │   ├── PreferenceManager.kt        # SharedPreferences wrapper (theme, turbo default, gateway URL)
│   │   ├── SecretStore.kt              # Android Keystore AES-GCM storage for the merchant key
│   │   ├── UpiAppCatalog.kt            # Known UPI apps for the default-app picker
│   │   ├── UpiLinkBuilder.kt           # Validated upi://pay link construction (native side)
│   │   └── UpiResponseParser.kt        # Parses the UPI app's returned result extras
│   └── webview/
│       ├── SplitPayWebViewClient.kt    # URL routing (incl. upi:// interception), renderer crash recovery
│       ├── SplitPayWebChromeClient.kt  # camera permission, file chooser, JS dialogs
│       ├── UpiLauncher.kt              # Opens the UPI app (explicit package) and awaits the result
│       └── IntentLauncher.kt           # launchUpiIntent() + other external intents
├── assets/
│   ├── index.html                      # markup shell (screens + modals)
│   ├── css/styles.css                  # pen & paper theme (light + dark) + animations
│   ├── fonts/                          # self-hosted Zilla Slab + Space Mono (OFL) — see OFL-LICENSE.txt
│   └── js/                             # 21 app modules, grouped as in APP.md
│       ├── screens.js, split.js, runner.js, camera.js, merchant.js,
│       │   local.js, gateway.js, dashboard.js, settings.js, about.js
│       │     # screen controllers: Pay steps 1–3, split math + account assignment,
│       │     #   Auto/Manual runner + receipt, camera/gallery scanning, Receive QR,
│       │     #   on-phone order book + slots, optional gateway orders/claims/slots,
│       │     #   pay/receive history, UPI-app preferences, About/MDR/update
│       ├── events.js, state.js, statemachine.js, dom.js, validator.js,
│       │   utils.js, nav.js
│       │     # core: EventBus/EV, app state + limits + MDR, FSM screen guard,
│       │     #   DOM helpers, UPI/amount/plan validation, toast/esc/refs, navigation
│       ├── storage.js, upiqr.js         # data: localStorage wrapper; UPI QR build/parse (+ spx)
│       ├── host.js                      # on-phone LAN host: status, share orders, poll claims
│       ├── bridge.js                    # native adapter: bridge wrappers + native callbacks
│       ├── jsQR.min.js                  # third-party QR *decoder*, attribution intact
│       └── qrcode.min.js                # third-party QR *encoder*, attribution intact
└── res/
    ├── layout/activity_main.xml, dialog_custom.xml   # ViewBinding-backed layouts
    ├── drawable/dialog_btn_*.xml        # popup button drawables
    ├── values(+night)/                 # light & dark colors/themes/strings
    └── xml/                            # backup rules, network security, FileProvider paths
```

### JavaScript ↔ Kotlin bridge

| JS call | Native action |
|---|---|
| `AndroidBridge.getClipboardText()` | read clipboard (bypasses gesture restriction) |
| `AndroidBridge.copyToClipboard(t)` | write clipboard on all API levels |
| `AndroidBridge.shareText(t)` | native share sheet (receipts) |
| `AndroidBridge.shareImage(base64Png, name)` | native share sheet for a PNG (merchant QR poster) — writes to `cache/share/` and hands it out via `FileProvider` |
| `AndroidBridge.saveImage(base64Png, name)` | saves a receipt poster to `Pictures/SplitPay` |
| `AndroidBridge.hasUpiApp()` | is any UPI app installed? |
| `AndroidBridge.getUpiApps()` / `getPreferredUpiApp()` / `setPreferredUpiApp(pkg)` / `getPreferredUpiAppName()` | installed UPI apps and the default chosen in Settings |
| `AndroidBridge.payWithUpi(link, attemptId)` | validates `pa`, launches through `UpiLauncher` (explicit package when set) and awaits the result |
| `AndroidBridge.isNotificationAccessGranted()` / `openNotificationAccessSettings()` | Bank alerts state, and the Notification Access settings deep link |
| `AndroidBridge.onPaymentStarted(total, parts, mode)` / `onPartResult(index, amount, ok)` / `onSequenceFinished(...)` | per-run telemetry into Kotlin |
| `AndroidBridge.checkForUpdates(url)` | opens an external link — the GitHub repo, or the APK download from About |
| `AndroidBridge.setThemePref(t)` / `getThemePref()` | sync theme choice to `SharedPreferences` |
| `AndroidBridge.setTurboPref(b)` / `getTurboPref()` | sync Turbo default to `SharedPreferences` |
| `AndroidBridge.showPopup(t,m,btn,icon)` | 1-button native popup |
| `AndroidBridge.showConfirmDialog(...)` / `showInputDialog(...)` | confirm/input popups; results dispatch to `onAppDialogResult(id, val)` |
| `window.appConfirm(...)` / `appPrompt(...)` | Promise wrappers for the above (web fallback: `confirm`/`prompt`) |

Hosting on a self-hosted gateway uses a second interface, `window.SplitPayGateway` (`GatewayClient.kt`), for `gatewayConfig`, `gatewaySaveConfig`, `gatewayClearConfig`, `gatewayTest`, the order/claim calls, and the payment-slot calls (`gatewayListSessions`, `gatewayCreateSession`, `gatewaySessionAction`). The default host needs none of it: `local.js` stays entirely in the WebView.

**Host on this phone** uses a third interface, `window.SplitPayHost` (`host/HostBridge.kt`), for `hostStatus()`, `hostStart()`, `hostStop()`, `hostShareOrder(orderId, name, amountPaise, note, partsJson)` and `hostEvents()` (which drains the payer-claim queue). `host.js` wraps it as `LanHost` and degrades cleanly where the interface is absent (a browser build).

Four bridge methods exist but are not called by the current UI: `openUpiPayment(...)` and `openUpiLink(url)` (the latter explicitly commented `// Legacy` in the Kotlin source), `requestCameraPermission()` (camera permission comes from `getUserMedia()` instead) and `nativeToast(...)`. The runner's `mkLink()` output is either handed to `payWithUpi(link, attemptId)` (Manual mode and Turbo chaining) or navigated as a plain `<a href="upi://...">`, which `SplitPayWebViewClient.shouldOverrideUrlLoading` intercepts; both routes end in `UpiLauncher`, so the explicit-package, awaited-result behavior is the same. Camera permission is requested automatically via `getUserMedia()`, which `SplitPayWebChromeClient.onPermissionRequest` intercepts natively. Worth knowing before assuming a bridge method is on the live path.

---

## 🧮 Core Algorithms

### Split math (exact integer, no float drift)

```js
const MAX_PART = 1999;
getMin(total)  → Math.max(1, Math.ceil(total / MAX_PART))   // in state.js

// Equal: leftover rupees spread over the FIRST parts  (₹100/3 → 34, 33, 33)
evenParts(rem, k): base + 1 for the first (rem − base·k) parts

// Random: distinct-amount construction (O(n), no retries, no dead ends)
// Rule: NO two parts share the same amount.
//   part_i = i + x_i, x = non-decreasing random composition of
//   E = total − n(n+1)/2 with each x_i ≤ 1999 − n  ⇒ parts strictly increase.
// Feasible band for n distinct parts in [1,1999] (capped at n ≤ 200):
//   n(n+1)/2 ≤ total ≤ n(3999−n)/2   (e.g. ₹10,000 needs ≥ 6 parts)
// Guarantees: every part ∈ [1,1999], all amounts UNIQUE, Σ === total exactly.
// A Fisher–Yates shuffle randomises the ORDER of the (otherwise ascending) parts.
```

`startPay()` additionally refuses to run unless `Σ parts === total` and every part is in `[1, 1999]` — the plan screen's sum-check bar is a live view of that same guard, not a separate check that can drift from it.

### Multi-account merchant QR

```
upi://pay?pa=<primary UPI ID>&pn=<name>&cu=INR&spx=<acct2>~<acct3>~…
```

- `pa` is one ordinary, valid UPI ID — any UPI app that doesn't recognize `spx` simply ignores it and pays the primary account like any other merchant QR.
- `spx` lists the remaining accounts, `~`-separated (an unreserved URI character, so it never needs escaping and can't collide with a UPI ID's own characters). Every ID — `pa` and each entry in `spx` — is validated with the same regex used everywhere else in the app; anything that fails validation is dropped, not silently coerced into an account.
- The list is capped at **12 accounts** (`MAX_MERCHANT_UPIS` in `state.js`) and de-duplicated case-insensitively (UPI IDs aren't case-sensitive) in both `upiqr.js` (build/parse) and `merchant.js` (the accounts editor), so no code path can produce or accept more than 12.
- All of this lives in one module, `upiqr.js`, so there's a single place that turns untrusted scanned/pasted text into data the rest of the app trusts.

### Payment link parameters (Pay mode)

Pay-mode links are built by the web runner (`mkLink()` in `runner.js`) and by `UpiLinkBuilder.kt` for the native bridge entry point; both follow the same canonical shape as YOUPI's `buildUpiUri()`:

```
upi://pay?pa=<VPA>&pn=<name>&am=<amount>[&tn=<note>][&mc=<MCC>][&mode=<02|04>]
```

- `pa`, `am` and — when a real name is known — `pn` are always present. `tn`, `mc` and `mode` appear only when explicitly supplied; `mode` is never copied from a scanned QR, because changing the amount invalidates the QR's signature.
- `cu` is omitted: INR is the UPI default under NPCI spec v1.1 §4.
- `tr` is never emitted. NPCI reserves the transaction reference for registered merchant acquirers, and an arbitrary `tr` makes bank switches reject the payment after UPI PIN entry. SplitPay's ledger references (`LGR…`) stay on-device.

The Receive-mode QR above is different — it is meant to be scanned by any UPI app, so it keeps `cu=INR` and adds the `spx` account list.

### Account assignment (splitting across a merchant's accounts)

When the payee has more than one account, `split.js`'s `defaultAssign()` places the largest parts first, each onto whichever account has received the least so far — a greedy balance that keeps per-account totals close without needing to search for an optimal partition. Equal-amount splits fall into a plain round-robin as a side effect of that rule; random splits stay balanced because the placement, not the amounts, is what's balanced. Any part's account can be overridden by hand afterward; changing the part *count* resets overrides back to the balanced default, since a manual pick for "part 3 of 5" has no obvious meaning once there are 4 parts.

### QR scan pipeline

Downscaled 480px frame → `getImageData` → jsQR (`dontInvert` for speed) → `UpiQr.parse()` extracts `pa`/`pn`/`am`/`spx` from `upi://` links, or a bare UPI ID, or a UPI ID buried in free text → validate → fill the form (Pay mode) or the accounts list (Receive mode, importing every account found). Torch button only appears when the camera reports a `torch` capability.

---

## 🔐 Security Model

Full detail — including the merchant QR's trust properties, exactly what's re-validated natively vs. in the WebView, and known limitations — now lives in **[SECURITY.md](SECURITY.md)**, so it can be kept accurate without drifting out of sync with this README. In short:

- **No backend at all, no analytics, no tracking, no account.** History, preferences, a merchant's saved accounts and their hosted orders live in the WebView's `localStorage` on-device (namespaced `sp_*`) — nothing is uploaded anywhere unless a merchant switches hosting to a gateway, which only talks to the URL they configured. The merchant key is stored via the Android Keystore, not `localStorage`. (Earlier drafts of this README said state lives in JS memory only with nothing persisted; that no longer describes the code as written, and possibly never did — `Storage` in `storage.js` explicitly persists to `localStorage`.)
- **UPI IDs are validated twice, independently** — once in the WebView (`validator.js`) for fast feedback, and again natively (`String.isValidUpi()` in `util/Extensions.kt`) before anything is launched, so the JS layer is never the only thing standing between untrusted input and an intent.
- **XSS-hardened rendering:** any text that could have come from a scanned QR or pasted string (payee name, UPI IDs) is passed through `esc()` before touching `innerHTML`.
- **Transport:** `cleartextTrafficPermitted="false"` globally; the WebView only ever loads bundled assets over a virtual HTTPS origin; mixed content blocked.
- **FileProvider** paths are scoped to the app's own `cache/share/` (QR poster images, receipts) and `files/receipts/` — never external/shared storage.
- **Backups disabled** (`allowBackup=false` + `data_extraction_rules.xml` exclusions).

Found a vulnerability? Please see the reporting process in [SECURITY.md](SECURITY.md) rather than opening a public issue.

---

## 🛠 Build Instructions

### Prerequisites
| Tool | Version |
|------|---------|
| Android Studio | Latest stable (must support AGP 9.4.1) |
| JDK | 25 for the pinned Gradle daemon, Java 17 bytecode |
| Android SDK | API 37 (`compileSdk`) |

### Run / Debug
1. Open the project in Android Studio → wait for Gradle sync.
2. Enable USB debugging on a phone (real device recommended — UPI apps don't run on emulators).
3. ▶ Run (Shift+F10).

CLI build:
```bash
bash gradlew assembleDebug     # → app/build/outputs/apk/debug/app-debug.apk
```

### Release
Use the existing release keystore for every update to `com.splitpay.app`. Keep the keystore and password private, backed up separately and outside Git. With Android SDK Build Tools on your PATH, run the following from the repository root. Set `KEYSTORE_PATH` to your private keystore. The signer prompts for the password.

```bash
bash gradlew assembleRelease testDebugUnitTest
apksigner sign --ks "$KEYSTORE_PATH" --ks-key-alias splitpay --out SplitPay.apk app/build/outputs/apk/release/app-release-unsigned.apk
apksigner verify --verbose --print-certs SplitPay.apk
sha256sum SplitPay.apk > SplitPay.apk.sha256
```

Compare the signer fingerprint with the prior signed release. Attach only the verified APK and its checksum to GitHub Releases. Keep the asset name **SplitPay.apk** so the README and in-app download links keep working.

### Standalone beta releases

Use `bash gradlew -PstandaloneBeta=true assembleRelease` for `com.splitpay.app.beta`. Sign with the separate beta keystore. Verify the package, version and signing fingerprint against the previous standalone beta before uploading `SplitPay-Beta.apk` and its checksum to a GitHub prerelease. Keep the original release channel and its `SplitPay.apk` asset separate.

### Working on just the UI

The WebView UI has no build step of its own — you can iterate on it in a
plain browser:

```bash
cd app/src/main/assets
python3 -m http.server 8000
# open http://localhost:8000/index.html
```

`window.AndroidBridge` won't exist there, so `bridge.js` falls back to
`navigator.clipboard`, `navigator.share`, and `<a download>` automatically.

---

### Testing

From `server/` (needs Node.js 22.13+):

```bash
npm test              # fast unit + contract suite, zero dependencies
npm run e2e           # live gateway walk: enroll → order → claim → reconcile → webhooks → payer page
npm run e2e:browser   # app UI + console in headless Chrome over CDP
npm run e2e:visual    # screenshot comparison against scripts/visual-baselines/
```

Android unit test: `bash gradlew testDebugUnitTest` (covers UPI response parsing). The browser and visual checks skip when no Chrome/Edge is found; set `CHROME_PATH` to point at one. The Linux visual checks require `fonts-dejavu-core`. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

---

## 🤝 Contributing

Contributions are welcome! Full guidance — project conventions, what to test before opening a PR, and the safety invariants reviewers check for — now lives in **[CONTRIBUTING.md](CONTRIBUTING.md)**. The short version:

- **No new dependencies** without discussion; the UI stays vanilla HTML/CSS/JS with no build step.
- **Zero network access** stays zero by default — UPI goes through Android intents only, never HTTP. Keep gateway and internet link calls opt-in, native and HTTPS-only.
- Every user-controlled string (QR scans, pasted text) must be escaped before touching `innerHTML` — see `esc()` in `utils.js`.
- Split math and the merchant QR format are safety-critical: read `split.js` and `upiqr.js` (and [CONTRIBUTING.md](CONTRIBUTING.md)'s notes on both) before changing either.

---

## 🐛 Troubleshooting

| Problem | Solution |
|---------|----------|
| Gradle sync fails | Check internet; File → Invalidate Caches |
| Payer cannot open a Host on this phone link | Different Wi-Fi, guest-network isolation, firewall, or wrong IP | Join the same Wi-Fi, use the IP shown in the app, and keep hosting on |
| App says the gateway is unreachable | Plain `http://` URL, bad certificate, or blocked port | Use a valid `https://` URL with a trusted certificate |
| UPI app doesn't open | Install GPay / PhonePe / Paytm / BHIM first |
| Camera dark / no scan | Grant Camera permission; flash/torch appears only if the device supports it |
| Merchant QR looks "busy" / hard to scan | Many long UPI IDs make a dense code; Receive mode warns when this happens — try fewer or shorter IDs, or share the QR as an image and print it larger |
| `JAVA_HOME` not set (CLI builds) | Point `JAVA_HOME` at Android Studio's bundled JBR |
| Build fails on SDK | Install API 37 via Tools → SDK Manager |
| Payments get declined after a few parts | Your bank/UPI app may enforce per-day transaction-count or amount limits, or flag rapid repeat payments — use Manual mode and space them out |
| "Possible fraud" warning from a UPI app | Some UPI apps warn on third-party launches — pick a default UPI app in **Settings → UPI App for Payments** to reduce this |

---

## 📋 Technical Details

| Property | Value |
|----------|-------|
| Release stage | **Beta — under active development** |
| App version | 1.3.3 (versionCode 7) |
| Min Android | 7.0 (API 24) |
| Target Android | 16 (API 36) |
| Architecture | Single Activity + WebView shell + native bridge |
| UI assets | `index.html` + `css/styles.css` + bundled JS modules (see [Code Map](#-code-map)) + bundled jsQR/qrcodejs |
| Permissions | CAMERA, VIBRATE, INTERNET, plus FOREGROUND_SERVICE, FOREGROUND_SERVICE_DATA_SYNC, POST_NOTIFICATIONS ACCESS_WIFI_STATE and ACCESS_NETWORK_STATE for **Host on this phone** (a foreground service and its notification while the LAN server runs; the offline app itself makes no HTTP calls) |
| Data stored | UPI history, pay & receive history, preferences, merchant accounts and hosted orders — on-device in the WebView's `localStorage`. **Host on this phone** keeps the shared order registry in `SharedPreferences` (`lanOrders`, newest 50). Gateway hosting additionally keeps the gateway URL + merchant id in `SharedPreferences` and the API key encrypted in the Android Keystore; order data then goes only to the gateway the merchant configured |
| Internet checkout | Optional Cloudflare Worker with one SQLite Durable Object per private link. See [retention and access](relay/README.md). |
| Gateway | 0.2.0 — Node.js 22.13+, zero npm dependencies, one SQLite file, OpenAPI 1.2.0 |
| License | MIT — see [LICENSE](LICENSE) |

---

## 🧾 Recent Changes

A short record of notable fixes and behaviour changes, newest first. The
full history is in `git log`; this section exists so the cross-references
elsewhere in these docs have somewhere to point.

### [SplitPay Beta v1.3.3](https://github.com/keshria-hacker/SplitPay-Android/releases/tag/SplitPay-BETA-v1.3.3) (build 7)

- Review each payment after returning from a UPI app. **Still pending** leaves it open. Check the bank history before retrying. Returning to the app or resuming an interrupted payment never marks it paid.
- Find a request under **Receive → Orders**. Today's totals exclude cancellations and stay unchanged as you filter.
- Open **Reconcile from a bank statement** and choose a CSV or TSV of up to 256 KB and 1,000 credits. **This phone** reads the file offline. A connected gateway receives the file for preview. Review the amounts, UTRs and receiving account before tapping **Match**. A statement is only as reliable as its source.
- The Wi-Fi host retries delivery of saved customer reports when the app reopens. A report does not confirm receipt.

[Source for the signed v1.3.3 beta](https://github.com/keshria-hacker/SplitPay-Android/tree/SplitPay-BETA-v1.3.3) · Android package `com.splitpay.app.beta`

### SplitPay BETA v1.3.2 (development build 6)

- Optional internet checkout for local bills. Browser links expire after 30 minutes. Report recovery lasts up to 24 hours. See [setup and limits](relay/README.md).
- Local orders now survive the previous 50-order cutoff. A failed save blocks publication. SQLite migration remains on the [roadmap](GATEWAY_ROADMAP.md).

### SplitPay BETA v1.3.1 (development build 5)

- Share a phone order as an image or send a connected gateway’s HTTPS payer link.
- Review daily totals in **History → Receive history**. Find bank alerts and order storage under **Receive → Wi-Fi, bank alerts & order storage**.
- Incoming credits cannot confirm outgoing payments. Repeated amounts need review. The phone hides the full-bill QR once a part is reported.
- Android WebView zoom is disabled. The offline guide is bundled during the Android build.

### SplitPay BETA v1.3.0 (development build 4)

- Pay and Receive now use monochrome light and dark themes. Returning merchants can create a request without repeating account setup.
- Share an order from the Android phone on trusted Wi-Fi. Cancelled requests hide payment controls.
- Large gallery photos use a smaller scan buffer. Order refreshes reuse the existing QR.
- Planned GitHub tag: `SplitPay-BETA-v1.3.0`. The historical `SplitPay-BETA-v1.2` tag remains unchanged.

### Group bills, daily close and self-host setup

- **Group bills in the gateway.** `POST /api/v1/group-bills` splits one merchant bill between 2–20 named people (equal, custom or weighted shares). Each share is an ordinary order with its own token and private payer page; one statement can reconcile the whole group, and cancelling the group cancels every share. The console adds a **Groups** page.
- **Daily close and CSV export.** `GET /api/v1/summary` and `GET /api/v1/export.csv` give an IST date-ranged close (requested, claimed, reported, reconciled, unmatched, estimated MDR saved; cancelled orders shown separately) and one CSV row per part for the accountant. The console adds **Reports**.
- **Self-hosting is two commands.** `npm run setup` writes `.env` once with a random 256-bit admin token; `npm start` loads it and prints the console URL, payer-page hint and every LAN address. See `server/docs/SELF-HOST.md`.
- **Browser checks cover the new screens.** The CDP suite now runs 14 checks, including the Groups list and detail pages and the Reports totals and CSV link.

### Runs that survive an interruption

- **Resume an unfinished run.** An interrupted pay run is saved as `sp_run`; on the next open, a banner offers **Resume** at the first unfinished part or **Discard**. Resuming keeps each part's outcome and evidence (`txnRef`/`approvalRef`) and never double-reports a part that was already sent to the gateway. See [APP.md](APP.md).

### Gateway fixes and payer page controls

- **Webhook secret rotation actually rotates.** `PUT /api/v1/merchant/webhook`
  with `{"rotateSecret": true}` mints a new signing secret and returns it once
  as `webhookSecret`; the old secret stops signing immediately. Saving the
  webhook URL without `url` no longer blanks a URL that was already set.
- **Cancelling an order frees its slots.** `POST /orders/:id/cancel` now closes
  every open session on the order and promotes the next queued part, so the
  receiving account is free immediately instead of waiting for the 5-minute
  clock.
- **The SSE stream keeps itself alive.** `GET /orders/:id/stream` emits a
  `: keep-alive` comment every 20 s, as the OpenAPI contract promises.
- **The payer page can drive the slot queue.** `GET /o/:token` now shows the
  order's open slots with **I have paid** / **Cancel** buttons
  (`POST /o/:token/session`), token-scoped so a session from another order
  reads as not found and cross-site posts are refused. Every payer-page 429
  carries `Retry-After` (60 s for page views, 3600 s for the hourly claim and
  slot limits), and the rate-limiter maps evict idle IPs instead of growing.
- **An expired slot marked paid now goes through the transactional close**, so
  the session state and the promoted queue commit or roll back together.

### Order hosting on your Wi-Fi

- **A phone with no laptop can now host a payer page of its own.**
  **Receive → Start Wi-Fi sharing** runs a small HTTP server
  (`LanHost.kt`, port 8787) kept alive by a foreground service, and every
  local order gets a LAN link `http://<phone-ip>:8787/o/<token>`.
  A payer on the same Wi-Fi opens it in any browser, sees the parts, opens
  a part's UPI link, and can report a part they paid (UTR optional).
  Reports arrive on the phone as alerts — settled parts are hidden from the
  pay list and cannot be claimed again, a UTR already on another part is
  refused, and a repeated report that adds nothing is silent. **Report payment**
  on the order screen re-syncs the order to the host so the payer's open
  page shows it too. LAN-only by design — plain HTTP on a private network,
  not reachable from the internet.

### Orders hosted in the app

- **Receive orders no longer need a server.** **Receive → Order storage**
  defaults to **This phone**: the order book, slots and statement matching
  run in `local.js` against `localStorage`, and the QR carries the full plan
  (`spq`), so a SplitPay payer loads the exact parts and accounts with no
  network at all. Reports come from this phone — a bank alert or **Mark
  paid** — and pasted `amount UTR` lines reconcile parts; ambiguous amounts
  are named, never guessed. The optional [`server/`](server/README.md)
  gateway remains for merchants who want a shared order book, CSV import,
  the `/admin` console, webhooks and the payer page; the same **Payment
  slots** UI drives either host. See [Order hosting](#order-hosting-no-server-needed-by-default).

### Payment slots

- **The order screen now shows the session queue.** Under its
  parts, **Payment slots** lists one row per part with the destination
  account, its state and a live countdown: **Start slot** (5-minute
  `ACTIVE` clock), **Customer paid** (30-second `PROCESSING` clock),
  **Cancel**, and `Queued behind the active slot` for a part whose account
  is busy. A bank alert closes the matching slot as **Observed**, expiry or
  failure frees the account, and the next queued part is promoted. Slots are
  optional — a part can still be paid without one — and only statement
  reconciliation settles money. Cancelling a request closes the slots it
  was holding rather than blocking the account until they expire. See
  [Using payment slots](APP.md#using-payment-slots), or **About → How it
  works** in the app.

### Dashboard, dialogs and amount entry

- **Dashboard history is searchable, and deleting is undoable.** A filter
  row matches a payee/merchant name, UPI ID, note or amount. Headline
  totals stay lifetime figures while a filter is active rather than being
  silently redefined by it, clear/share stay bound to the full history,
  and deleting a single record now offers **Undo** in the toast (6 s dwell)
  instead of being final — the record returns to its original position in
  the list.
- **Full-screen dialogs (Dashboard, Settings) now behave like real dialogs.**
  Focus moves inside on open and returns to whatever opened them on close;
  **Escape** closes the topmost dialog and is *ignored* when nothing is
  open, so it can never reach the native "exit SplitPay?" prompt. Escape
  delegates to the same `onAppBack()` the hardware back button uses, so the
  two cannot drift apart. `Tab` / `Shift+Tab` are trapped inside the open
  dialog (About already did this).
- **Amount entry:** a **×** clear button, Enter-to-advance through the pay
  flow, a debounced (140 ms) MDR hint so typing does not re-render it on
  every keystroke, and quick-chip elements resolved once instead of
  re-queried per keystroke. UPI-history entries are selectable by keyboard.

### One MDR rule

- `MDR_RATE` / `MDR_THRESHOLD` / `MDR_CAP` and `mdrFeeFor()` live in
  `state.js` only; the receipt (`runner.js`) and the About calculator
  (`about.js`) both read them, so the two figures can no longer drift apart.
  `about.js` previously declared its own copy of those constants.
- `editPart()` clamps the auto-adjusted **tail** part to `[₹1, ₹1,999]`.
  Editing one part could previously strand a negative or over-limit amount
  in the plan; when an edit makes the total impossible to reconcile, the
  sum-check bar flags it instead of the plan silently holding a bad part.

### Repository rename

- The project moved to **`keshria-hacker/SplitPay-Android`**. GitHub still
  redirects the old `keshria-hacker/SplitPay` paths, but the in-app update
  check (`about.js`) and this README now use the new slug so nothing
  depends on that redirect staying in place. `about.js` keeps the slug in
  one `REPO_SLUG` constant.

### Fixes the other docs point at

- **`dispatchDialogResult()` double-encoding.** An already-quoted callback
  id and a pre-stringified boolean were both passed through `callJs()`,
  which quotes again — so every native confirm/prompt answer was discarded
  and only ever resolved as `false`/`null`, via `bridge.js`'s 30 s
  safety-net timer. It now passes the raw id and a real `Boolean`. See
  [SECURITY.md](SECURITY.md) and the `callJs()` note in
  [CONTRIBUTING.md](CONTRIBUTING.md).
- **Fonts are self-hosted.** Zilla Slab and Space Mono were linked from
  `fonts.googleapis.com`, which contradicted this project's "zero outbound
  requests" claim and simply broke offline. They now ship under
  `assets/fonts/` and load through `@font-face`.
- **`WebView.cacheMode` is `LOAD_DEFAULT`**, not `LOAD_CACHE_ELSE_NETWORK`
  — the old value could keep serving a stale bundled page out of the HTTP
  cache after an app update replaced the assets.
- **`android:launchMode="singleTask"` + `onNewIntent()`** so a
  `splitpay://` callback link returns to the running Activity instead of
  stacking a second one.
- **Duplicate id fixed.** The Manual Ledger progress counter was also
  `id="m-count"`, which Receive mode used for its account badge, so
  `getElementById()` always resolved to whichever came first in the
  document and the badge never updated. The runner's counter is now
  `mr-count`.

---

## ⚠️ Disclaimer

- 🚧 **SplitPay is a BETA release and is still under development.** It may contain bugs, incomplete features, or behaviour that changes between versions. Use it at your own risk and start with small amounts.
- SplitPay is an independent, community project. It is **not affiliated with, endorsed by, or sponsored by NPCI, UPI, Google Pay, PhonePe, Paytm, BHIM, or any bank.** All product names are trademarks of their respective owners.
- The calculator uses a hypothetical 0.4% rate and ₹300 cap. Standard bank-account UPI may already carry zero MDR. Check your provider’s terms. Splitting does not guarantee savings.
- Splitting one payment into several means several separate UPI transactions. Bank limits, failed/pending parts, and merchant-side handling are outside this app's control. **Always verify each part in your UPI app's history.**
- A multi-account merchant QR is only as trustworthy as the accounts the merchant put into it — SplitPay validates UPI ID *format*, not account *ownership*, the same way it can't for a plain single-account UPI QR today.
- The software is provided "as is", without warranty of any kind. See [LICENSE](LICENSE).

---

## 📄 License

SplitPay is released under the **[MIT License](LICENSE)** — free to use, modify, and distribute, including commercially, as long as the copyright notice is kept.

---

<div align="center">

### SplitPay

**making large UPI payments frictionless.**

> 🚧 *Beta — under active development. Feedback and bug reports are welcome!*

Built with ❤️ for the open-source AI community.

⭐ **If you find SplitPay useful, consider giving the project a star.**

</div>
