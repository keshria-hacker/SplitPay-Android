# Contributing to SplitPay

Thanks for considering a contribution. This is a small WebView-in-Kotlin
app, so most changes only need a browser, not a full Android build — see
below.

## Before you start

- **The project is MIT licensed** (see [LICENSE](LICENSE)). By contributing,
  you agree that your changes are released under the same license.
- For anything more than a small fix, please open an issue first to
  discuss the approach — especially for anything touching the payment
  flow (`split.js`, `runner.js`) or the QR/UPI format (`upiqr.js`), where
  a design that looks fine can quietly break real UPI apps.

## Getting set up

You don't need Android Studio to work on the UI:

```
cd app/src/main/assets
python3 -m http.server 8000
# open http://localhost:8000/index.html in any browser
```

`bridge.js` detects the absence of `window.AndroidBridge` and falls back
to plain Web APIs, so most flows (Pay, Receive, QR scanning via file
upload, share, copy) work in a desktop browser without any native build.

For the optional gateway under `server/` you need Node.js 22.13+ and there is
no `npm install` step:

```bash
cd server
npm test        # fast suite: node --test
npm run setup   # optional: create .env with a random admin token
npm start       # gateway at http://localhost:8080
```

To build and run the actual Android app you'll need Android Studio (or
the command line with JDK 25 for the Gradle daemon) — see the **Building** section in
[README.md](README.md).

## Project conventions

Please follow the patterns already in the codebase rather than
introducing new ones:

- **One IIFE module per concern**, exposing a single global (`Storage`,
  `UpiQr`, `FSM`, ...) rather than scattering globals. Look at
  `storage.js` or `upiqr.js` for the shape.
- **A block comment banner at the top of every JS file** explaining what
  it owns and why, in the existing `═══` style. If you add a file, add
  one.
- **Validation lives in one place.** `validator.js` is the single source
  of truth for what a valid UPI ID or amount looks like in the WebView;
  don't duplicate the regex elsewhere in JS. (The Kotlin side
  intentionally *does* duplicate it — see
  `String.isValidUpi()` in `util/Extensions.kt` — because the native
  layer must never trust the WebView's validation alone. If you change
  the UPI ID pattern, change it in **both** places and say so in the PR.)
- **Escape user-controlled text before it goes into `innerHTML`.** Use
  the existing `esc()` helper (`utils.js`) — see how `merchant.js` and
  `runner.js` build list markup for the pattern to follow.
- **State changes go through `S`** (`state.js`) and screen transitions
  through the `FSM` guard (`statemachine.js`) — don't call `goTo()`
  directly to jump between payment steps; add an explicit FSM transition
  instead so illegal states stay unreachable. (An earlier bug where
  `Back` then `Continue` silently failed was exactly this: a `goTo()`
  call that bypassed the FSM.)
- **Money math stays in whole-rupee integers.** Look at `split.js`
  (`equalSplit`, `randomSplit`) before adding new split logic — parts
  must always sum exactly to the total; floating point is not used for
  amounts anywhere in this codebase.
- **Every `id` in `index.html` must be unique**, even across screens that
  are never visible at the same time. `getElementById()` silently
  resolves to whichever matching element comes first in the document, so
  two screens sharing an id is a real bug, not just messy markup — this
  bit the Receive-mode account counter (`id="m-count"` was reused by an
  unrelated Manual Ledger progress counter that happened to sit earlier
  in the document, so the account counter never visibly updated). Grep
  for an id before reusing one.
- **Don't pre-encode a value before handing it to `callJs()`.**
  `Extensions.kt`'s `WebView.callJs(fn, vararg args)` serializes each
  argument itself — `Boolean`/`Number` become real JS literals, anything
  else gets quoted and escaped as a string via `jsString()`. Passing an
  already-`jsString()`-encoded value (or a hand-built JSON literal) into
  `callJs()` double-encodes it, and the string that arrives in JS won't
  match what the JS side expects. If you've already built a literal
  yourself, call `runJs()` directly instead — see `AndroidBridge.kt`'s
  `showInputDialog()` for the pattern, and the README's Recent Changes
  entry on `dispatchDialogResult()` for what happens when this is missed.
- **Full-screen dialogs register themselves.** A modal that behaves like
  a page (Dashboard, Settings, About) must be added to `FULL_MODALS` in
  `nav.js` — that is what gives it focus-on-open, focus-return-on-close,
  an Escape closer and a Tab trap — and to `ALL_DIALOGS`, which is the
  list hardware back and Escape walk to find something to dismiss.
  Omitting `ALL_DIALOGS` leaves back presses unhandled; omitting
  `FULL_MODALS` lets keyboard users Tab out into the page behind.
- **No remote UI resources** — fonts, scripts, and images. Everything the
  interface loads ships inside the APK under
  `assets/`. If you need a web font or a JS library, vendor it locally
  (see `assets/fonts/` and `assets/js/jsQR.min.js`/`qrcode.min.js` for
  the pattern, including keeping the license/attribution alongside it)
  rather than linking to a CDN — a previous version of this app linked
  Google Fonts remotely, which silently contradicted its own "fully
  offline" claims. The only intentional network paths are chosen by the user:
  the About → Update tab's GitHub check (runs only after the button tap),
  gateway hosting against a URL the merchant configures, and the optional
  **Host on this phone** listener, which serves the local Wi-Fi only and makes
  no outbound requests.

- **`server/` has zero npm dependencies.** Use Node built-ins only
  (`node:sqlite` for storage). Do not add a package unless the project agrees
  first; tests use `node --test`.
- **The admin console is server-rendered HTML with no build step and no CDN
  assets.** Escape all page data on the server and put every mutating form
  behind the session CSRF token. `public/admin.js` is optional enhancement only.
- **Documentation is part of the change.** A new route or environment
  variable must be added to `server/openapi.yaml` and `server/.env.example`
  (`npm test` runs `test/docs-contract.test.js` and fails when they drift).
  Update `README.md`, `APP.md`, `server/README.md`, `SECURITY.md` and the
  deployment guides when behaviour changes.
- **App scripts stay plain `<script>` tags in load order.** There is no
  bundler; a new module needs a `<script>` entry in `index.html` and a banner
  comment.

## Testing your change

Read [Architecture](ARCHITECTURE.md) before changing the host. For a phone test, start with no saved accounts, enter an amount, add two accounts, then reopen Receive. Check that the amount survives setup and the business profile collapses. On trusted Wi-Fi, share a request with a second phone, open the link, cancel the order and refresh the link. Check that leaving Wi-Fi stops the service. No money transfer is needed for these checks.

For visual changes test light and dark themes, 320 px width, enlarged text and long UPI IDs. Use the neutral tokens in CSS and Android resources. Keep explicit status labels. The browser suite checks large gallery images, QR reuse and cancellation using a simulated bridge. It cannot verify Android permissions or LAN binding.


The native side has `app/src/test/kotlin/com/splitpay/app/util/UpiResponseParserTest.kt`
(`bash gradlew testDebugUnitTest`), which covers Kotlin-side UPI response
parsing and the UTF-8 HTTP response length. The gateway under `server/` has a committed suite with no
dependencies beyond Node 22.13+ — run it from `server/`:

```bash
cd server
npm test              # unit + contract tests (node --test)
npm run e2e           # live server, webhooks, payer page, reconciliation
npm run e2e:browser   # app UI + console in headless Chrome over CDP
npm run e2e:visual    # screenshots vs scripts/visual-baselines/*.png
```

The browser and visual scripts skip when no Chrome/Edge is installed; set
`CHROME_PATH` to point at one. `npm run e2e:visual -- --update` accepts new
baselines — review the generated PNGs, do not update them just to make a red
check green. On Linux install `fonts-dejavu-core`. The visual runner uses
`server/scripts/visual-fonts.conf` only for its Chromium process and normalizes
generated order IDs and UTC timestamps in the captured view. Review all four
screens after a deliberate design change. Run the comparison again without
`--update`. The Gateway workflow also supports `update_baselines: true` for
Ubuntu renders. Other operating systems can differ in font rendering. There is **no DOM/browser test suite for the app's web layer**
beyond these browser checks, but the gateway's suite does load the app's pure
JS in a Node `vm` to check cross-contract behaviour (`server/test/app-contract.test.js`
for `upiqr.js` + `gateway.js`, `server/test/app-host.test.js` for `host.js`
against a fake `window.SplitPayHost`). The gateway suite covers split
planning, enrollment/auth, orders, claims, reconciliation, statement parsing,
payment sessions, payer pages, group bills, daily close and CSV export,
admin-console auth/CSRF, webhooks, backups and the `.env.example`/OpenAPI
contracts. The browser checks also cover the console Groups and Reports pages.
Still verify JS/UI changes in a browser
before opening a PR, and consider adding tests under a `tests/` directory if
you're touching logic-heavy code:

- **Pure logic** (`upiqr.js`, `validator.js`, `split.js`'s math
  functions, `host.js` helpers) has no DOM dependency and can be unit-tested by
  loading the file with Node's `vm` module — no browser needed. Cover round-trips
  *and* malformed/hostile input (bad percent-encoding, over-length
  fields, values at your stated limits like the 12-account cap).
- **UI flows** are straightforward to drive with a headless browser
  (e.g. Playwright) against the `python3 -m http.server` setup above —
  useful for anything spanning multiple screens (scan → plan → pay →
  receipt). If you have Node 22+ and Chrome you don't need a dependency
  at all: launch Chrome with `--headless=new` and
  `--remote-debugging-port=9222 --remote-allow-origins=*`, point it at
  the served page, then talk the DevTools Protocol over `fetch()` +
  `new WebSocket(...)` and drive the page with `Runtime.evaluate`. The
  Android WebView is Chromium-based, so desktop Chrome is a good proxy
  for behaviour (not for WebView-only APIs). One gotcha: top-level
  `const`/`let` in these modules are *lexical* globals — reachable as
  bare identifiers from `Runtime.evaluate`, but **not** as `window.X`.
- **On a real device or emulator**, at minimum check: scanning a QR with
  the camera (not just file upload), the hardware back button at each
  screen, and actually opening at least one real UPI app from the pay
  screen.
- If you change anything in `AndroidManifest.xml`,
  `network_security_config.xml`, or `file_paths.xml`, re-read
  [SECURITY.md](SECURITY.md) first — those files are deliberately narrow
  and a "helpful" widening
  (e.g. exposing external storage, enabling cleartext traffic) is a
  regression even if it fixes the immediate problem.

## Submitting a change

- Keep PRs focused — one feature or fix per PR is much easier to review
  in a payments-adjacent codebase.
- Describe what you tested and how, including the manual steps above if
  you didn't add automated tests.
- If your change affects the UPI QR format (`upiqr.js`) or anything a
  third-party UPI app might scan, say explicitly which apps (if any) you
  tested against — this app's QR payloads need to keep working for apps
  SplitPay doesn't control.
