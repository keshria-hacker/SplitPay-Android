# Security Policy

## Reporting a vulnerability

Please report suspected security issues privately rather than opening a
public issue. Suggested options, pick one:

- A private security advisory on this repository (GitHub: *Security →
  Advisories → Report a vulnerability*), or
- A dedicated security email address, e.g. `security@splitpay.app`.

When reporting, please include: the app version (`versionName` in
`app/build.gradle.kts`), Android version and device, steps to reproduce,
and what you expected vs. observed. We'd appreciate 90 days to fix an
issue before public disclosure, but will move faster where the severity
warrants it.

## Scope

This document covers the SplitPay Android app in this repository — the
WebView UI (`app/src/main/assets/`) and the native Kotlin shell
(`app/src/main/kotlin/`) — and the optional self-hosted gateway under
`server/` together with its admin console and payer page. It does not cover
any UPI app, bank, or NPCI infrastructure SplitPay hands payments off to —
those have their own security processes.

## How SplitPay is built, and what that means for security

**No backend, no accounts, and no payment-data network calls by default.**
SplitPay does not talk to any SplitPay-operated server. Outbound requests
happen only on purpose: the explicit About → Update check to GitHub's public
releases API (it carries no payment history, UPI IDs, amounts, or account
data), and — only when a merchant opts in — calls to a gateway they configure
(see below). All state — UPI history, saved amounts, theme, the merchant's
saved accounts — lives in the WebView's `localStorage` on the device,
namespaced under the `sp_` prefix (`app/src/main/assets/js/storage.js`).
Publishing an internet link shares a limited bill with the configured Worker. `AndroidManifest.xml` sets
`android:allowBackup="false"`, and `network_security_config.xml` disables
cleartext (plain HTTP) traffic everywhere in the app itself.

Optional network features include [internet links](relay/README.md),
the **self-hosted gateway** (the app's hosting panel calls it **Self-hosted
gateway**), which talks to a gateway the merchant hosts (native code, HTTPS
only), and **Host on this phone**, which *listens* on the local Wi-Fi (plain
HTTP, private network only). The offline pay/receive flow never depends on
any of these services.

That "no payment-data network calls" property is enforced by what the bundled HTML/
CSS/JS actually reference, **not** by `network_security_config.xml`
itself — its `domain-config` entry for `appassets.androidplatform.net`
sets trust-anchors/cleartext policy for that domain, it does not act as
an allowlist, and does nothing to stop the WebView reaching any other
HTTPS host. That gap wasn't theoretical: earlier builds of `index.html`
linked `fonts.googleapis.com`/`fonts.gstatic.com` for two web fonts, and
this config did nothing to prevent it since both are HTTPS, not
cleartext — every launch silently fetched from Google's CDN, directly
contradicting the app's own "fully offline" claims. Fonts are now
bundled locally under `assets/fonts/` instead (SIL OFL, see
`OFL-LICENSE.txt` there). If a genuine enforced allowlist ever matters
here, it needs a `WebViewClient.shouldInterceptRequest()`/
`shouldOverrideUrlLoading()` check — `network-security-config` can't do it.

**Money movement happens through Android's UPI intent system, not
inside this app.** SplitPay builds a `upi://pay?...` link and launches it
via `Intent.ACTION_VIEW` (`launchUpiIntent()` in
`webview/IntentLauncher.kt`); the user's own UPI app then handles authentication
and authorization. SplitPay never sees a UPI PIN, OTP, or bank
credential — it can't, since it isn't a party to that step.

**Payment links carry only the fields a UPI app needs.** Pay-mode links
emit `pa`, `am` and (when a real name is known) `pn`, plus `tn` / `mc` /
`mode` only when those are explicitly supplied. They never carry `cu`
(INR is the UPI default) or `tr` — NPCI reserves the transaction
reference field for registered merchant acquirers, and arbitrary values
in `tr` make bank switches reject the payment after PIN entry, so
SplitPay's ledger references (`LGR…`) stay on-device. The Receive-mode
merchant QR is deliberately different: it has to work in any UPI app, so
it keeps `cu=INR` and adds the `spx` account list (see below).

**UPI IDs and amounts are validated twice, independently.**
`app/src/main/assets/js/validator.js` validates in the WebView (fast
feedback, disables bad input before it goes anywhere), and
`UpiLinkBuilder.kt` / `String.isValidUpi()` in
`app/src/main/kotlin/com/splitpay/app/util/Extensions.kt` re-validate
with the same pattern (`^[a-zA-Z0-9.\-_+]+@[a-zA-Z0-9]+$`) before a link
is ever launched natively. The point of the second check is that the JS
side should never be the only thing standing between untrusted input
(a scanned QR, a pasted string) and an intent launch.

**The merchant multi-account QR is a standard UPI link, not a new
protocol.** A SplitPay "Receive mode" QR is
`upi://pay?pa=<primary account>&...&spx=<other accounts, ~-separated>`.
`pa` is a normal, single UPI ID, so any other UPI app that scans the code
pays that one
account exactly as it would any other merchant QR — the extra `spx`
parameter is simply unrecognized and ignored by apps that don't know
about it. `app/src/main/assets/js/upiqr.js` is the single place that
builds and parses this format; it caps the account list at 12, validates
every ID with the same regex as above, de-duplicates case-insensitively,
and cannot be made to emit anything other than validated UPI IDs
regardless of what a scanned QR or pasted string contains — e.g. a
`spx` value containing a script tag or a `javascript:` URL is simply
dropped, not parsed as an account, because every token in `spx` goes
through the same validity check as `pa`. Committed tests cover the Kotlin response parser (`UpiResponseParserTest.kt`),
the gateway suite (`cd server && npm test`) and real-browser checks
(`npm run e2e:browser`). The gateway suite loads the app's `upiqr.js`,
`gateway.js` and `host.js` in a VM to check the order-QR contract, the payer
claim path and the LAN-host bridge contract (`server/test/app-contract.test.js`,
`server/test/app-host.test.js`). There is still no general DOM unit suite for
the web layer; `upiqr.js`'s parser remains the highest-value place to start if
you add one, since it turns untrusted scanned/pasted text into data the rest
of the app acts on.

**The JS ↔ Kotlin bridge is a fixed, narrow API, and dialog results are
now correctly round-tripped.** `AndroidBridge.kt` exposes a specific set
of `@JavascriptInterface` methods to the WebView (clipboard, native
share, haptics, opening a UPI intent, showing native dialogs); it does
not expose arbitrary Kotlin reflection or file-system access.
`WebSettings.allowFileAccess = false`, and
`mixedContentMode = MIXED_CONTENT_NEVER_ALLOW`. The bridge only runs
against assets bundled in the APK — SplitPay does not load remote pages
into this WebView. A previous version of `dispatchDialogResult()`
double-encoded its
arguments on the way back into JS (an already-quoted callback id and a
pre-stringified boolean both went through `callJs()`'s own quoting a
second time), which meant every native confirm/prompt dialog's actual
answer was silently discarded and only ever resolved — after a 30s
timeout in `bridge.js` — as `false`/`null`. This is now fixed by passing
a real `Boolean` and letting `callJs()`/`runJs()` encode each argument
exactly once; see the Recent Changes section of the README for detail.

**Sharing a file never grants broad storage access.** `shareImage()` and
the receipt-sharing path write only to the app's own `cache/share/` or
`files/receipts/` directories and hand out a single file via
`FileProvider` with `android:grantUriPermissions="true"` scoped to that
one file — see `res/xml/file_paths.xml`, which deliberately does not
expose a `.` (whole external storage) path.

## Self-hosted gateway (optional server)

The self-hosted gateway is the only feature that talks to a server, and only
when a merchant configures it. Its security properties:

- **The merchant key never enters the WebView.** `net/GatewayClient.kt` holds
the key, injects it as the `X-Merchant-Key` header, and stores it encrypted
with a non-exportable Android Keystore AES-GCM key (`util/SecretStore.kt`).
The JS layer receives only `{url, merchantId, connected}`. If the Keystore
refuses to generate/use the key, saving fails rather than falling back to
plaintext storage.
- **HTTPS only.** Both `gatewaySaveConfig()` and the request path reject any
non-HTTPS URL (the stored value and the parsed `URL`), independently of the
app-wide cleartext ban. Redirects are not followed.
- **The WebView makes no cross-origin request.** All gateway HTTP happens in
Kotlin on a background thread. The bundled page therefore needs no CORS
policy, and a compromised page script still cannot read the key.
- **Payer access is scoped by an unguessable order token.** The QR carries a
  32-hex token that grants read + part-claim access to that one order. A claim
  takes a part number and optional 12-digit UTR; it cannot change amounts,
  accounts, or the order status beyond `OBSERVED`.
- **The payer page is a hardened, script-free surface.** `GET /o/:token`
  renders the plan, claim form and receipt on the server. It sends
  `default-src 'none'; style-src 'self'` (no scripts, inline styles or remote
  assets), refuses framing, and is cache-`no-store`. Its form posts the same
  claim the JSON API accepts, so it inherits the alert-only rule below.
- **Payment sessions are a slot queue, not a settlement signal.** A receiving
  account holds one open session (`INITIATED` sessions wait), with a 5-minute
  `ACTIVE` clock and a 30-second `PROCESSING` clock. `OBSERVED_SUCCESS` closes
  a session on an alert but never writes to `parts`; only merchant-key
  statement reconciliation can set `RECONCILED`. Session routes are
  merchant-key-only, and session ids are opaque (`ses_` + UUID) — knowing one
  grants nothing without the key.
- **A report is not settlement.** `PENDING → OBSERVED` is set by payer taps or
notification alerts. Only `POST /orders/:id/reconcile` (merchant key) can mark
a part `RECONCILED`, and an ambiguous statement entry is refused rather than
guessed. Webhook payloads carry `settlementState: NOT_RECONCILED` until then.
- **Statement import is bounded and non-destructive.** The gateway accepts a
  CSV/TSV (≤ 256 KB, ≤ 1000 credit rows) or entries (≤ 200, enforced with
  `400 TOO_MANY_ENTRIES`), never silently drops an unreadable row, and a
  `dryRun` preview writes nothing. A cancelled order can never be reconciled
  back to life.
- **The admin console is its own auth surface.** `/admin` exchanges
`SPLITPAY_ADMIN_TOKEN` for an in-memory random session (12 h TTL, `HttpOnly`,
`SameSite=Strict`, `Secure` on HTTPS). Every mutating form is CSRF-checked
against that session; login is limited to 10 attempts per IP per 15 minutes;
the console sends a strict CSP, refuses framing, is `noindex`, and is disabled
entirely when no token is configured. Restarting the gateway signs everyone out.
- **Group bills keep each payer's link private.** Every participant share is
  a separate order with its own unguessable token. `/o/<token>` shows only that
  person's name, share and parts — never the group id, sibling names or sibling
  tokens. Creating, cancelling or reconciling a group needs the merchant key.
- **Daily close and CSV export are merchant-key only.** The summary and export
  cover an inclusive IST date range (maximum 366 days). CSV cells are quoted
  and formula-like values get a leading apostrophe, so statement text cannot
  inject spreadsheet formulas.
- **Self-host setup keeps the admin token out of source.** `npm run setup`
  writes a random 256-bit token to `server/.env` once and does not overwrite an
  existing file. Keep `.env` private and never commit it. Without
  `SPLITPAY_ADMIN_TOKEN`, enrollment is open and `/admin` is disabled.
- **The gateway is merchant-hosted infrastructure.** Its own hardening
(admin token on enrollment, key hashing, rate limits, 512 KB body cap, signed
webhooks, SQLite WAL, one process per database) is documented in
`server/README.md` and `server/docs/DEPLOYMENT.md`. Running it over plain HTTP,
exposing enrollment, or trusting a payer's claim as proof of payment are
operator mistakes, not things the app can fix for you. Its SQLite file is a
financial record: back it up with `npm run backup` and protect the copies.

## Host on this phone (LAN)

**Host on this phone** is opt-in and off by default. When a merchant turns it
on (Receive → Start Wi-Fi sharing), the app runs a small HTTP server
(`host/LanHost.kt`, port 8787) kept alive by a foreground service, and shares
local orders at `http://<phone-ip>:8787/o/<token>` with payers on the same
Wi-Fi. Use a trusted private network. Stop sharing when finished. A network
or address loss stops the listener. Stopping sharing suspends access, while
cancelling an order removes its payment actions. Anyone who retained an offline
QR can still read its contents. See [Architecture](ARCHITECTURE.md).

The host has the following properties:

- **LAN only, plain HTTP, by design.** The server binds the Wi-Fi address the
  phone is on. Never forward port 8787 or expose it through a tunnel. The link is `http://`,
  so anyone on the same network who learns the token can open it — treat the
  link itself as the credential. The foreground-service notification says
  hosting is on while it runs.
- **Token-scoped, script-free pages.** `GET /o/<token>` renders the parts,
  UPI links and a claim form with no JavaScript and a strict CSP
  (`default-src 'none'; style-src 'self'`), refuses framing, and sends
  `Cache-Control: no-store`. Only the page and its stylesheet are served — no
  files are read from the network.
- **Cross-site posts are refused.** A claim POST is only accepted when the
  `Origin`/`Sec-Fetch-Site` shows same-origin; a claim can only move one part
  to `OBSERVED` with an optional 12-digit UTR, never an amount, account,
  `RECONCILED`, or a cancelled order.
- **Bounded by the same rules as the gateway.** Requests are size-capped
  (form body ≤ 8 KB, line ≤ 8 KB), a reconciled part cannot be claimed, the
  same UTR cannot sit on two parts, and a repeat claim that adds nothing is
  silent. Reports remain alerts: only statement reconciliation marks a part
  `RECONCILED`.
- **Bounded storage.** The shared order registry keeps up to 50 orders
  in `SharedPreferences` (`lanOrders`). Unacknowledged reports are protected
  from eviction. If every entry has a pending report, sharing another
  order waits until the app processes them.
- **Statement privacy.** In phone mode the file is parsed locally. The
  order book stores matched references and amounts. Gateway mode sends
  the statement to the configured gateway on preview. Reference checks
  cover the current phone book or gateway merchant. They cannot identify
  a credit across separate books or reliably deduplicate rows without UTRs.

## Known limitations (not vulnerabilities, but worth knowing)

- **A split payment is several independent UPI transactions.** If one
  part fails partway through a sequence, the parts already paid are not
  automatically reversed — this is inherent to splitting a payment into
  multiple UPI transactions, not a bug to patch.
- **SplitPay trusts the device's UPI apps and OS-level UPI intent
  handling** for authentication, PIN entry, and fraud checks; it has no
  visibility into or control over that layer.
- **A merchant multi-account QR is only as trustworthy as the accounts
  the merchant put into it.** SplitPay validates *format*, not
  *ownership* — it cannot verify that a UPI ID actually belongs to the
  merchant presenting the QR, the same way it can't for a plain single
  account UPI QR today.

## Dependencies

The WebView UI has no build-time JS dependency chain to audit — every
file in `app/src/main/assets/js/` is first-party except two vendored,
third-party files:

- `jsQR.min.js` (QR *decoding*, used by `camera.js`) carries a proper
  attribution comment identifying it as jsQR v1.4.0 via jsDelivr —
  provenance is traceable.
- `qrcode.min.js` (QR *encoding*, used by `merchant.js`/`upiqr.js`)
  carries an attribution header identifying it as a build of
  `davidshimjs/qrcodejs` (MIT). A previous version of this file — and of
  this document — had that header missing; it's since been added and
  this note updated to match.

The native app's dependencies are the AndroidX / Material libraries
declared in `app/build.gradle.kts`; keep those current via normal Gradle
dependency updates.


## Internet links

Use only a Worker you control. The pairing key is visible during setup, including in the clipboard if copied. Clear the clipboard and protect your provider account. Android encrypts the saved Worker URL and key together using Keystore. The native bridge sends the key only to the paired HTTPS origin. A separate 192-bit random token authorizes viewing one bill and reporting individual indices. Never share the setup key with a payer.

Anyone with the full link can falsely report a part. The remote host sees the plan and can change the page it serves. Verify destinations independently and reconcile with bank evidence. No browser interaction authorizes fulfillment. Closing a link requires network acknowledgment. A disconnected phone cannot stop a transfer already handed to a UPI app. See [retention, key rotation and recovery](relay/README.md).
