# SplitPay Gateway

Optional, self-hosted order backend for SplitPay. It exists for one job the
Android app cannot do on its own: let a **merchant** create a split order, let
the **payer** see exactly the parts the merchant planned, and let both sides
know which parts were reported and which were reconciled against a bank
statement.

Nothing here is required to use SplitPay. With no gateway configured the app
behaves exactly as before: local split math, local history, no network.

```
MERCHANT (SplitPay Receive mode)            PAYER (SplitPay Pay mode)
   │ POST /api/v1/orders                       │ scans the order QR (`spl=<token>`)
   ▼                                           ▼
 ┌─────────────────────────── SplitPay Gateway ───────────────────────────┐
 │ merchants · receiving accounts · order + parts (server-owned plan)      │
 │ payment sessions: one open slot per receiving account, 5 min / 30 s     │
 │ OBSERVED = an alert   ·   RECONCILED = matched a statement              │
 │ signed webhooks (HMAC-SHA256) · SSE state stream · SQLite WAL           │
 └─────────────────────────────────────────────────────────────────────────┘
   │ POST /orders/:id/reconcile                 │ POST /order/:token/claim
   └── statement entries ───────────────────────┘── part reports
                                                │ GET /o/:token (payer page)
```

## Why a backend at all?

The app's local merchant QR is a normal UPI link with a `spx` account list.
That works, but it cannot answer "did anyone pay this order?" — reports from
the payer's phone and the merchant's notification listener are alerts, not
settlement. The gateway keeps one authoritative order, so:

- **the plan is shared**, not recomputed on each device (equal parts, balanced
  across the merchant's accounts — the same algorithm as `split.js`);
- **parts are tracked** through `PENDING → OBSERVED → RECONCILED`;
- **a merchant can reconcile** an imported bank statement, and only that moves
  an order to `RECONCILED`;
- **a webhook** tells the merchant's own systems what changed, signed and
  retried from a durable outbox.

## Requirements

- Node.js **22.13+** (uses the built-in `node:sqlite`; no native modules, no
  database daemon, no npm dependencies).
- HTTPS in front of it. The Android app refuses non-HTTPS gateway URLs, so use
  a TLS reverse proxy or tunnel (Caddy, nginx, Cloudflare Tunnel, …).

## Quick start

```bash
cd server
SPLITPAY_ADMIN_TOKEN='choose-a-long-random-token' npm start
# → http://0.0.0.0:8080, database at data/splitpay_gateway.sqlite
```

With Docker (TLS, systemd, backups and upgrades are covered in
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)):

```bash
cd server
cp .env.example .env      # paste a generated SPLITPAY_ADMIN_TOKEN
docker compose up -d
```

Every variable the service reads is listed in [`.env.example`](.env.example);
a test fails if that template and the code drift apart.

Open **http://localhost:8080/admin** to use the console: sign in with the same
token, then enroll a merchant, add accounts, create orders, preview and commit a
statement, and export orders as CSV. No terminal needed.

Or enroll a merchant with curl (this response is the **only** time the API key
is shown — store it in the app):

```bash
curl -s -X POST http://localhost:8080/api/v1/merchants \
  -H 'X-Admin-Token: choose-a-long-random-token' \
  -H 'Content-Type: application/json' \
  -d '{"name":"Sharma Traders","webhookUrl":"https://shop.example.com/splitpay-hook"}'
```

```json
{"merchantId":"a1b2c3d4e5f6","name":"Sharma Traders",
 "apiKey":"spk_a1b2c3d4e5f6_…","webhookSecret":"…"}
```

Add the merchant's receiving accounts (order matters — the first is the
primary), then create an order:

```bash
KEY='spk_a1b2c3d4e5f6_…'
curl -s -X PUT http://localhost:8080/api/v1/merchant/accounts \
  -H "X-Merchant-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"accounts":["sharma@bank","sharma2@bank"]}'

curl -s -X POST http://localhost:8080/api/v1/orders \
  -H "X-Merchant-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"amountRupees":"4998","note":"Cement bags","merchantOrderId":"INV-214"}'
```

The created order carries `orderUri`:

```
upi://pay?pa=sharma@bank&pn=Sharma%20Traders&cu=INR&spx=sharma2@bank&spl=<token>
```

Any ordinary UPI app pays `pa` and ignores `spx`/`spl`. SplitPay reads the
token, fetches the order, and uses the server's parts and account assignment.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `SPLITPAY_PORT` | `8080` | Listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `SPLITPAY_DB_FILE` | `data/splitpay_gateway.sqlite` | SQLite file (`:memory:` for tests) |
| `SPLITPAY_ADMIN_TOKEN` | *(unset)* | Guards enrollment and signs you in to `/admin`. **Without it, enrollment is open and the console is disabled** — set it. |
| `SPLITPAY_WEBHOOK_INTERVAL_MS` | `5000` | Outbox dispatch interval |
| `SPLITPAY_SESSION_SWEEP_MS` | `5000` | How often expired sessions are closed and their slots reused |
| `SPLITPAY_RATE_LIMIT` | `240` | Requests per minute per IP |

## API

The machine-readable contract is [`openapi.yaml`](openapi.yaml); its paths and
documented status codes are tested against the running app.

Merchant routes need `X-Merchant-Key: spk_<merchantId>_<32 hex>`.
Payer routes need only the order token from the QR.

| Method | Path | Who | Purpose |
|---|---|---|---|
| `POST` | `/api/v1/merchants` | admin | Enroll a merchant; returns API key + webhook secret once |
| `GET` | `/api/v1/merchant` | merchant | Profile, accounts, webhook URL |
| `PUT` | `/api/v1/merchant/accounts` | merchant | Replace receiving UPI IDs (1–12, unique, primary first) |
| `PUT` | `/api/v1/merchant/webhook` | merchant | Set the webhook URL |
| `POST` | `/api/v1/orders` | merchant | Create an order; body `{amountRupees, note?, merchantOrderId?, partCount?}` |
| `GET` | `/api/v1/orders?limit=` | merchant | Recent orders |
| `GET` | `/api/v1/orders/:id` | merchant | One order |
| `POST` | `/api/v1/orders/:id/cancel` | merchant | Cancel before any part is reconciled |
| `POST` | `/api/v1/orders/:id/reconcile` | merchant | Match statement `entries`, or a `csv` file; `dryRun: true` previews |
| `POST` | `/api/v1/orders/:id/observe` | merchant device | Report a part from a bank notification (`evidenceLevel` 2) |
| `GET` | `/api/v1/orders/:id/stream` | merchant | SSE stream of order state |
| `GET` | `/api/v1/orders/:id/sessions` | merchant | Payment sessions for the order, oldest first |
| `POST` | `/api/v1/orders/:id/sessions` | merchant | Open one for a part: `{partNo}`; takes its account's slot or queues |
| `GET` | `/api/v1/sessions/:id` | merchant | One session: slot owner, status, both clocks |
| `POST` | `/api/v1/sessions/:id/paid` | merchant | Payer says paid: `ACTIVE` → `PROCESSING` (30 s window) |
| `POST` | `/api/v1/sessions/:id/observed` | merchant | Alert confirms it: closes `OBSERVED_SUCCESS`, frees the slot |
| `POST` | `/api/v1/sessions/:id/failed` | merchant | Close as `FAILED`, free the slot |
| `POST` | `/api/v1/sessions/:id/cancel` | merchant | Close as `CANCELLED`, free the slot |
| `GET` | `/api/v1/order/:token` | payer | Public order view (same shape, no merchant id) |
| `POST` | `/api/v1/order/:token/claim` | payer | Report a part paid: `{partNo, utr?, txnRef?, approvalRef?, via?}` (`evidenceLevel` 1) |
| `GET` | `/o/:token` | payer | Server-rendered payer page: plan, claim form, receipt (`?format=json` for the same data) |
| `GET` | `/healthz` | anyone | Liveness |

Amounts are whole rupees (the app's plan model) and are returned both as
`amountPaise` (integer) and `amount` (`"1666.00"`). At least 1 part and no part
above ₹1,999; the order total is capped at ₹10,000.

`merchantOrderId` is idempotent per merchant: repeating it with the same amount
returns the existing order, a different amount is `409 ORDER_AMOUNT_MISMATCH`.

## Status model

```
CREATED ──report/alert──▶ PARTIALLY_OBSERVED ──all parts──▶ OBSERVED
   │                                                          │
   └────────────── statement reconciliation ──────────────────┴──▶ RECONCILED
```

- `OBSERVED` means an alert said so. A payer tapping "paid", or the merchant's
  notification listener seeing a credit, is **not** proof of settlement.
- `RECONCILED` is set only by `POST /orders/:id/reconcile`, from entries the
  merchant imported from a bank statement. A statement file is trusted
  operator input, not bank-authenticated evidence.

Each part also carries `evidenceLevel`: `0` nothing reported, `1` a payer claim,
`2` the merchant's own device saw a credit, `3` matched to a statement line.
`txnRef` / `approvalRef` are the UPI app's own references — stored for the
merchant, never treated as proof of settlement. An absent or malformed
reference is ignored; a claim with no reference is still just a claim.

### Payment sessions (the slot queue)

Orders say *what* should be paid. Sessions are the narrower YouPI Phase 1
model that says *which attempt is allowed to be in flight right now*: a
receiving account holds at most one open session, and every other session for
that account waits in `INITIATED`.

```
INITIATED ──slot free──▶ ACTIVE ──payer says paid──▶ PROCESSING
    │                     │ 5 min                      │ 30 s
    │                     ├──────────────▶ EXPIRED     ├──▶ FAILED
    └──── cancel ─────────┴──────────────▶ CANCELLED   └── observed ──▶ OBSERVED_SUCCESS
```

- `ACTIVE` carries a **5-minute** deadline (`expiresAt`); `PROCESSING` carries a
  **30-second** one (`processingExpiresAt`). Expiry closes the session, frees
  the slot and promotes the oldest waiting session — promotion happens on the
  next request and on a sweeper (`SPLITPAY_SESSION_SWEEP_MS`, default 5 s).
- One session per part and one open session per account are schema invariants
  (unique indexes), so a racing caller gets `409 SESSION_EXISTS` or waits in
  the queue rather than corrupting a slot.
- Status codes distinguish the cases: `SESSION_NOT_ACTIVE` (still queued),
  `SESSION_EXPIRED` (the 5-minute clock ran out), `SESSION_CLOSED` (already
  terminal). Reporting `paid` twice while `PROCESSING` is idempotent.
- `OBSERVED_SUCCESS` means an alert confirmed the attempt. It is **not**
  settlement: sessions never write to `parts`, and only statement
  reconciliation can mark a part `RECONCILED`.
- The Android app drives this queue from the order screen's **Payment slots**
  block (see [`APP.md`](../APP.md#using-payment-slots)): **Start slot** posts
  `POST /orders/:id/sessions`, **Customer paid** posts `/paid`, **Cancel** posts
  `/cancel`, and a bank alert on the part posts `/observed`. A slot is optional —
  a part can still be paid without one, and nothing here needs a session to
  honour the plan. The app never sends a clock: it renders `expiresAt` /
  `processingExpiresAt` and re-reads the order when one runs out. Cancelling a
  request closes its open slots so the account is freed immediately.

## Webhooks

Every state change queues a delivery. Headers:

```
X-SplitPay-Event: order.part_observed | order.observed | order.part_reconciled | order.reconciled | order.created | order.cancelled
X-SplitPay-Delivery-Id: <uuid, stable across retries>
X-SplitPay-Timestamp: <epoch ms, time the delivery was FIRST signed>
X-SplitPay-Signature: sha256=HMAC-SHA256(secret, rawBody)
X-SplitPay-Signature-V2: sha256=HMAC-SHA256(secret, timestamp + "." + rawBody)
```

Retries use backoff (2s, 10s, 1m, 5m, 30m, 1h); the body is resent byte for
byte, so deduplicate on `X-SplitPay-Delivery-Id`, not on the timestamp.

Verify over the **raw request bytes**, before JSON parsing:

```js
import crypto from 'node:crypto';

const expected = 'sha256=' + crypto
  .createHmac('sha256', process.env.SPLITPAY_WEBHOOK_SECRET)
  .update(rawBody)
  .digest('hex');

const valid = expected.length === signature.length &&
  crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
```

An `order.reconciled` webhook is the only event that means money has been
matched against a statement. For fulfilment, also check the order id, amount and
currency against your own records, and process idempotently.

## Reconciliation

```bash
curl -s -X POST http://localhost:8080/api/v1/orders/ord_…/reconcile \
  -H "X-Merchant-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"entries":[{"amountPaise":166600,"utr":"123456789012"},
                  {"amountRupees":"1666"}]}'
```

```json
{"order":{…},"reconciled":[1,2],"unmatched":[],"ambiguous":[{"amountPaise":166600,"candidates":[3]}]}
```

A part is reconciled only when exactly one open part matches the entry's amount
(and account, if given). A UTR recorded on a claim breaks an equal-amount tie.
Ambiguous entries are returned untouched for a human — the gateway never guesses.

A bank export can be posted as `{"csv":"<file text>","dryRun":true}` instead of
`entries`. The parser reads CSV/TSV header aliases (amount/credit/deposit,
utr/ref/rrn, date, narration), quoted narration, ₹/`INR`/thousands separators and
Indian grouping, skips debits, and reports an unreadable row in `warnings` rather
than dropping it. A statement is capped at 256 KB / 1000 credit rows (the app's
paste box stays at 200). The response
shape is the same (`matched`, `ambiguous`, `unmatched`, plus `warnings`), and
`dryRun: true` makes the identical decisions without writing — that is what the
app and the console show before committing.

## Payer page

`GET /o/:token` (the token from the order QR) is the one page a payer sees. It
is server-rendered, needs no JavaScript, and is self-contained: the plan with
per-part amounts and accounts, a claim form (`partNo`, optional UTR), and —
once a part is claimed — a receipt. It reads the same public order view as
`/api/v1/order/:token`; append `?format=json` for the machine-readable form.

Its CSP is `default-src 'none'; style-src 'self'`, so it has no scripts, no
remote assets and no inline styles; the stylesheet is served by the gateway
itself. Claims made there are ordinary payer claims (`evidenceLevel` 1) and
therefore cannot settle an order.

## Admin console

`/admin` — a server-rendered console with no build step and no CDN assets.

- **Sign-in** uses `SPLITPAY_ADMIN_TOKEN`. A correct token mints an in-memory
  session (12 h TTL) and sets `sp_admin` as `HttpOnly; SameSite=Strict;
  Path=/admin`, `Secure` whenever the request arrived over HTTPS. Restarting
  the gateway signs every session out — appropriate for a single-operator
  self-hosted service.
- **CSRF** is double-submit inside the session: every mutating form carries the
  session's token and the handler compares it before touching the database.
- **Pages**: Overview (today's claimed/reported/reconciled), Orders and order
  detail with parts + timeline, Merchants (enroll, key shown once), Accounts
  (paste, reorder or remove VPAs), Statements (preview then commit), Webhooks
  (delivery log + replay), and `Export CSV`.
- **No JavaScript required** for any read-only page. The small `public/admin.js`
  only loads a chosen statement file into the paste box and confirms destructive
  actions.
- All page data is escaped on the server; the console sends a strict CSP, refuses
  framing, and never puts an API key in a URL.

## Deployment

- [`Dockerfile`](Dockerfile) — Node 24 Alpine, unprivileged user, `/data` volume,
  `healthz` check. No install step: the server has no dependencies.
- [`docker-compose.yml`](docker-compose.yml) — one service, one volume, refuses
  to start without `SPLITPAY_ADMIN_TOKEN`.
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — TLS, systemd, backup/restore,
  upgrade, troubleshooting and a security checklist.

Backups snapshot a live database and verify themselves:

```bash
npm run backup -- --out /var/backups/splitpay --keep 30
docker exec splitpay-gateway node scripts/backup.mjs --out /data/backups
```

Run **one** gateway process per database file; SQLite handles concurrent
readers, not two writers.

## Using it from the app

1. Receive mode → **Connected mode** → paste the gateway URL, merchant ID and
   API key. The key is encrypted with the Android Keystore; it never enters the
   WebView.
2. **Create order QR** creates the order server-side and shows its QR.
3. A payer on a connected SplitPay scans it: the plan is read-only and exactly
   the merchant's parts. Confirmed parts are claimed as `OBSERVED`.
4. On the merchant's order screen, paste statement lines (`amount UTR`, one per
   line) to reconcile, or let the on-device notification listener report credits.

## Security notes

- Merchant keys are stored as SHA-256 digests; the plaintext is returned once.
- Enrollment and `/admin` are both guarded by `SPLITPAY_ADMIN_TOKEN`. There is no
  multi-user account system: one operator token, in-memory sessions, 12 h TTL.
- Payer claims are untrusted input. They are alert-level only and can never make
  an order `RECONCILED`.
- The API is JSON-only, has a body-size cap, per-IP rate limiting, `no-store`
  caching, and no CORS headers (browsers cannot call it cross-origin).
- This service is a coordination record, not a payment system. It does not move
  money, hold funds, or prove settlement. See the repository `SECURITY.md` and
  the project disclaimer before any real-money use.

## Tests

```bash
cd server
npm test
```

### End-to-end checks

`npm test` is the fast suite. Three slower scripts exercise the real thing:

```bash
npm run e2e           # boots src/index.js against a temp SQLite file with a local
                      # webhook receiver, then walks login → enroll → accounts →
                      # order → payer claim → merchant alert → SSE → statement
                      # preview/commit → signed webhook + replay → CSV export,
                      # the cancelled-order / duplicate-UTR edges, and the payer
                      # page (22 checks).
npm run e2e:browser   # serves the WebView assets and drives them plus the console in
                      # headless Chrome over CDP, with no Playwright dependency. Skips
                      # when no Chrome/Edge is found; set CHROME_PATH to point at one
                      # (10 checks, including the in-app slot guide, the slot
                      # countdown and "no page errors").
npm run e2e:visual    # screenshots the four main screens (pay plan, receive, console
                      # orders, payer receipt) and compares them with the committed
                      # PNGs in scripts/visual-baselines/; >2% changed pixels fails.
                      # Add `-- --update` to accept new baselines.
```

All three exit non-zero on the first failed expectation and clean up their temp
state. The visual check needs a Chrome/Edge binary, a committed baseline for
every screen (`--update` writes one) and `--update` when a screen changed on
purpose. A screen with no baseline fails instead of silently writing one; a
plain run also fails when the pixels moved, and leaves
`<screen>.actual.png` / `<screen>.diff.png` next to the baseline.

Baselines are pixel comparisons, so they belong to the machine that renders
them. The committed PNGs come from the Ubuntu runner: on GitHub, **Gateway →
Run workflow → `update_baselines: true`** regenerates all four and uploads them
as the `visual-baselines` artifact, which is then committed. Regenerate them
when the CI Chrome version or the UI changes on purpose; on a different OS
(Windows, macOS) a local run will report differences, so use the CI run as the
reference.

Covers split planning (including whole-rupee and ₹1,999 invariants), enrollment
and auth, order idempotency, order visibility, claim transitions, UTR reuse,
ambiguous reconciliation, statement parsing (CSV/TSV aliases, quoted
narration, ₹/commas, debits, warnings), the 1000-row statement limit and the
200-entry reconcile cap, one-slot-per-account session promotion, both session
clocks at their boundaries, the payer page and its claim flow, dry-run vs
commit, webhook signing/retry/deduplication, admin-console
auth/CSRF/enrolment/import/export, backup snapshots, the `.env.example`/OpenAPI
contracts (every documented route is called against the real app), and — by
loading the app's real `upiqr.js`/`gateway.js` in a VM — the QR contract and the
payer plan/claim behaviour.

## Files

```
server/
├── src/money.js      paise parsing/formatting + limits
├── src/split.js      equal-rupee split + balanced account assignment
├── src/db.js         SQLite schema, WAL, transactions
├── src/auth.js       API keys, tokens, HMAC helpers
├── src/orders.js     order lifecycle (create, claim, reconcile, cancel)
├── src/sessions.js   payment sessions: slot queue + 5 min / 30 s clocks
├── src/statement-parser.js  CSV/TSV statement import
├── src/webhooks.js   durable outbox + signed delivery
├── src/admin.js      server-rendered console (login, sessions, CSRF)
├── src/payer-page.js server-rendered payer page (/o/:token)
├── src/app.js        HTTP routes, auth, rate limit, SSE
├── src/index.js      bootstrap
├── public/           console + payer stylesheets, progressive-enhancement script
├── docs/             deployment + operations guide
├── scripts/          backup, live/browser/visual end-to-end checks + baselines
├── openapi.yaml      API contract (tested against the routes)
├── .env.example      every environment variable, documented
├── Dockerfile        Node 24 Alpine image, no install step
└── docker-compose.yml
```
