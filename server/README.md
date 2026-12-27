# SplitPay Gateway

Optional, self-hosted order backend for SplitPay. It exists for one job the
Android app cannot do on its own: let a **merchant** create a split order, let
the **payer** see exactly the parts the merchant planned, and let both sides
know which parts were reported and which were reconciled against a bank
statement.

Nothing here is required to use SplitPay. With no gateway configured the app
behaves exactly as before: local split math, local history, no network.

Project-wide docs: [README](../README.md), [APP](../APP.md), [SECURITY](../SECURITY.md),
[CONTRIBUTING](../CONTRIBUTING.md).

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
npm run setup     # creates .env with a random 256-bit admin token, shown once
npm start         # loads .env automatically
# → http://localhost:8080, database at data/splitpay_gateway.sqlite
```

`npm start` prints the console URL, payer-page hint and every LAN address the
server can be reached on. No `npm install` is needed: the server has zero
npm dependencies and uses Node's built-in SQLite.

For phone-only hosting (Termux), Wi-Fi links, HTTPS tunnels and a backup /
restore walkthrough, see [`docs/SELF-HOST.md`](docs/SELF-HOST.md).

With Docker (TLS, systemd, backups and upgrades are covered in
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)):

```bash
cd server
npm run setup             # creates .env with a generated SPLITPAY_ADMIN_TOKEN
docker compose up -d
```

Every variable the service reads is listed in [`.env.example`](.env.example);
a test fails if that template and the code drift apart.

Open **http://localhost:8080/admin** to use the console: sign in with the same
token, then enroll a merchant, add accounts, create orders or **group bills**,
preview and commit a statement, open **Reports** for a daily close and CSV
export, and inspect webhooks. No terminal needed.

If you prefer to set the token yourself, `SPLITPAY_ADMIN_TOKEN='…' npm start`
still works; a `.env`-supplied value is overridden by an environment variable.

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
| `PUT` | `/api/v1/merchant/webhook` | merchant | Set the webhook URL; `rotateSecret: true` mints a new one |
| `POST` | `/api/v1/group-bills` | merchant | Create a group bill (equal, custom or weighted shares); idempotent `merchantGroupId` |
| `GET` | `/api/v1/group-bills?limit=` | merchant | Recent group bills with participants, links and parts |
| `GET` | `/api/v1/group-bills/:id` | merchant | One group bill |
| `POST` | `/api/v1/group-bills/:id/cancel` | merchant | Cancel every participant share and free their slots |
| `POST` | `/api/v1/group-bills/:id/reconcile` | merchant | Match one statement across every participant share (`dryRun`, `entries` or `csv`) |
| `GET` | `/api/v1/summary?from&to` | merchant | Daily-close totals for an inclusive IST date range |
| `GET` | `/api/v1/export.csv?from&to` | merchant | One CSV row per part for the same range |
| `POST` | `/api/v1/orders` | merchant | Create an order; body `{amountRupees, note?, merchantOrderId?, partCount?}` |
| `GET` | `/api/v1/orders?limit=` | merchant | Recent orders |
| `GET` | `/api/v1/orders/:id` | merchant | One order |
| `POST` | `/api/v1/orders/:id/cancel` | merchant | Cancel before any part is reconciled |
| `POST` | `/api/v1/orders/:id/reconcile` | merchant | Match statement `entries`, or a `csv` file; `dryRun: true` previews |
| `POST` | `/api/v1/orders/:id/observe` | merchant device | Report a part from a bank notification (`evidenceLevel` 2) |
| `GET` | `/api/v1/orders/:id/stream` | merchant | SSE stream of order state (keep-alive comment every 20 s) |
| `GET` | `/api/v1/orders/:id/sessions` | merchant | Payment sessions for the order, oldest first |
| `POST` | `/api/v1/orders/:id/sessions` | merchant | Open one for a part: `{partNo}`; takes its account's slot or queues |
| `GET` | `/api/v1/sessions/:id` | merchant | One session: slot owner, status, both clocks |
| `POST` | `/api/v1/sessions/:id/paid` | merchant | Payer says paid: `ACTIVE` → `PROCESSING` (30 s window) |
| `POST` | `/api/v1/sessions/:id/observed` | merchant | Alert confirms it: closes `OBSERVED_SUCCESS`, frees the slot |
| `POST` | `/api/v1/sessions/:id/failed` | merchant | Close as `FAILED`, free the slot |
| `POST` | `/api/v1/sessions/:id/cancel` | merchant | Close as `CANCELLED`, free the slot |
| `GET` | `/api/v1/order/:token` | payer | Public order view (same shape, no merchant id) |
| `POST` | `/api/v1/order/:token/claim` | payer | Report a part paid: `{partNo, utr?, txnRef?, approvalRef?, via?}` (`evidenceLevel` 1) |
| `GET` | `/o/:token` | payer | Server-rendered payer page: plan, claim form, slot controls, receipt (`?format=json` for the same data) |
| `POST` | `/o/:token/claim` | payer | Payer-page claim form (`partNo`, optional `utr` / `txnRef`) — same rules as the JSON claim route |
| `POST` | `/o/:token/session` | payer | Payer-page slot controls: `sessionId` + `action=paid` or `action=cancel` (token-scoped) |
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
  request closes its open slots so the account is freed immediately. On the
  gateway's payer page the same open slots appear with **I have paid** / **Cancel**
  buttons (`POST /o/:token/session`), token-scoped so a session from another
  order reads as not found.

## Webhooks

`PUT /api/v1/merchant/webhook` with `{"rotateSecret": true}` mints a new signing
secret and returns it once as `webhookSecret`; the old secret stops signing
immediately, so update the receiver before the next delivery.

Every state change queues a delivery. Headers:

```
X-SplitPay-Event: order.part_observed | order.observed | order.part_reconciled | order.reconciled | order.created | order.cancelled | group.created | group.reconciled | group.cancelled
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

A `order.reconciled` or `group.reconciled` webhook is the only event that means
money has been matched against a statement (`settlementState: RECONCILED`).
For fulfilment, also check the order/group id, amount and currency against your
own records, and process idempotently. Group webhooks are anchored to the first
participant order so the outbox can deliver them; their payload carries
`groupId`, `participants` and the same amount/evidence totals.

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

## Group bills and daily close

A **group bill** is one merchant request split between named people. Each
participant's share becomes an ordinary order underneath — with its own token,
parts of ≤ ₹1,999, payment slots, webhook events and private payer page — so
the SplitPay app can scan a participant QR with no protocol change, and a
person without the app can pay from `/o/<token>`.

```bash
curl -s -X POST http://localhost:8080/api/v1/group-bills \
  -H "X-Merchant-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"amountRupees":"1200","note":"Dinner",
       "participants":[{"name":"Asha","shareRupees":"700"},
                       {"name":"Ravi","shareRupees":"500"}]}'
```

- **Share modes:** names only split equally (leftover rupees go to the first
  people); every participant with `shareRupees`/`sharePaise` is a custom split
  that must add up to the total; every participant with a positive integer
  `weight` splits proportionally. Do not mix modes. 2–20 participants; total
  ≤ ₹10,000 in whole rupees.
- **Links:** the response and `GET /api/v1/group-bills/:id` carry each
  participant's `publicPath` (`/o/<token>`) and `orderUri`. A payer page only
  shows that person's share — the group id and other names never leak into it.
- **Status:** derived from the child orders. `OBSERVED` still means an alert;
  `RECONCILED` means every part matched a statement. Cancelling the group
  cancels every share and closes its slots; cancelling one share directly is
  `409 GROUP_BILL_ORDER`.
- **Reconciliation:** `POST /api/v1/group-bills/:id/reconcile` matches one
  statement across every participant. Equal parts stay ambiguous unless a UTR
  on a claim breaks the tie; `dryRun: true` previews without writing. Each
  matched child order also emits its usual `order.part_reconciled` /
  `order.reconciled` events, and a fully reconciled group emits
  `group.reconciled`.

## Daily close

`GET /api/v1/summary?from=YYYY-MM-DD&to=YYYY-MM-DD` returns totals for orders
created on those **IST** calendar days: requested, claimed, reported
(`OBSERVED`), reconciled, unmatched parts, an estimated MDR saved, status
counts and a per-merchant breakdown. Cancelled orders are counted separately
and excluded from money totals. With only `from`, `to` defaults to `from`;
with neither, both default to today. The maximum range is 366 days.

`GET /api/v1/export.csv?from&to` returns one row per part for the same range
(including cancelled orders): IST date, order, merchant order reference,
group/participant, amount, account, statuses, evidence level, UTR, references
and timestamps. Cells are quoted; formula-like values get a leading apostrophe.
The console's **Reports** page shows the same close and links to this CSV.

## Payer page

`GET /o/:token` (the token from the order QR) is the one page a payer sees. It
is server-rendered, needs no JavaScript, and is self-contained: the plan with
per-part amounts and accounts, a claim form (`partNo`, optional UTR and UPI
reference), the order's open **payment slots** with **I have paid** / **Cancel**
buttons, and — once a part is claimed — a receipt. It reads the same public
order view as `/api/v1/order/:token`; append `?format=json` for the
machine-readable form.

Its CSP is `default-src 'none'; style-src 'self'; img-src 'self' data:;
form-action 'self'; base-uri 'none'; frame-ancestors 'none'`, so it has no
scripts, no remote assets and no inline styles; the stylesheet is served by the
gateway itself. Claims made there are ordinary payer claims (`evidenceLevel` 1)
and therefore cannot settle an order.

Two form posts belong to the page, both token-scoped (a foreign session reads
the same as an unknown one), refused when cross-site, and rate-limited per IP
with `429` + `Retry-After`:

- `POST /o/:token/claim` — `partNo`, optional `utr` (12 digits) and `txnRef`.
  A reconciled part is not offered and cannot be claimed, a UTR already on
  another part is refused (`REFERENCE_ALREADY_USED`), and a repeat that adds
  nothing is silent. Redirects to `?claimed=1` or `?err=<CODE>`.
- `POST /o/:token/session` — `sessionId` plus `action=paid` (the payer says
  they paid; opens the 30-second confirmation window) or `action=cancel`.

Limits: 30 page views per minute, 10 claims per hour and 5 slot actions per
hour, per IP.

## Admin console

`/admin` — a server-rendered console with no build step and no CDN assets.
`GET /` redirects to `/admin`.

- **Sign-in** uses `SPLITPAY_ADMIN_TOKEN`. A correct token mints an in-memory
  session (12 h TTL) and sets `sp_admin` as `HttpOnly; SameSite=Strict;
  Path=/admin`, `Secure` whenever the request arrived over HTTPS. Restarting
  the gateway signs every session out — appropriate for a single-operator
  self-hosted service.
- **CSRF** is double-submit inside the session: every mutating form carries the
  session's token and the handler compares it before touching the database.
- **Pages**: Overview (today's claimed/reported/reconciled), Orders and order
  detail with parts + timeline, **Groups** (create a group bill, copy each
  participant's private payer page, cancel a group, import a group statement),
  Merchants (enroll, key shown once), Accounts (paste, reorder or remove VPAs),
  Statements (preview then commit, for an order or a whole group bill),
  **Reports** (IST daily close, unreconciled parts, part-level CSV), Webhooks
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
- [`docs/SELF-HOST.md`](docs/SELF-HOST.md) — the short PC quick start, phone-only
  hosting with Termux, LAN vs HTTPS, moving hosts and backups.

Backups snapshot a live database and verify themselves:

```bash
npm run backup -- --out /var/backups/splitpay --keep 30
docker exec splitpay-gateway node scripts/backup.mjs --out /data/backups
```

`--out` defaults to `./backups` and `--keep` to 14 snapshots.

Run **one** gateway process per database file; SQLite handles concurrent
readers, not two writers.

## Using it from the app

1. Receive mode → **Order hosting → Self-hosted gateway** → paste the gateway
   URL, merchant ID and API key. The key is encrypted with the Android Keystore;
   it never enters the WebView.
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
                      # (14 checks, including an offline local-order plan
                      # round-trip, on-phone slots, the in-app slot guide,
                      # the slot countdown, the Groups list and detail pages,
                      # the Reports totals and CSV link, and "no page errors").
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
commit, webhook signing/retry/deduplication, group bills (equal/custom/weighted shares,
private links, group cancel and reconciliation), daily-close totals and CSV
export, admin-console auth/CSRF/enrolment/import/export, backup snapshots, the
`.env.example`/OpenAPI contracts (every documented route is called against the
real app), and — by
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
├── src/groups.js     group bills: shares → child orders, group reconcile/cancel
├── src/reports.js    IST daily-close summary + part-level CSV export
├── src/sessions.js   payment sessions: slot queue + 5 min / 30 s clocks
├── src/statement-parser.js  CSV/TSV statement import
├── src/webhooks.js   durable outbox + signed delivery
├── src/admin.js      server-rendered console (login, sessions, CSRF)
├── src/payer-page.js server-rendered payer page (/o/:token)
├── src/app.js        HTTP routes, auth, rate limit, SSE
├── src/index.js      bootstrap
├── public/           console + payer stylesheets, progressive-enhancement script
├── docs/             deployment, self-hosting (PC/phone) + operations guides
├── scripts/          backup, env setup, live/browser/visual end-to-end checks
├── openapi.yaml      API contract (tested against the routes)
├── .env.example      every environment variable, documented
├── Dockerfile        Node 24 Alpine image, no install step
└── docker-compose.yml
```
