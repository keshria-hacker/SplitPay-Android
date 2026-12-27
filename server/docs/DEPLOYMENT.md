# Deploying the SplitPay Gateway

Use this guide for a shared Node.js gateway backed by SQLite. For one merchant phone, [the built-in Android host](SELF-HOST.md#use-only-the-android-app) already supports QR orders, local browser reports and statement matching. Keep its HTTP port 8787 private. The TLS and reverse proxy instructions below apply only to the separate gateway.

> The Android app refuses a non-HTTPS gateway URL. Terminate TLS in front of
> this service — do not expose plain HTTP to the internet.

---

## 1. Choose a shape

| Shape | Good for | Needs |
|---|---|---|
| `docker compose` | most self-hosters, one command | Docker + a TLS proxy |
| `npm start` (systemd) | a VPS or PC without Docker | Node **22.13+** |
| Android phone (Termux) | no computer at all | Termux + Node **22.13+** |
| Any PaaS that runs a container | managed hosting | a persistent volume |

For the shortest PC and phone-only walkthrough, including same-Wi-Fi links,
Termux and HTTPS tunnels, see [`SELF-HOST.md`](SELF-HOST.md). This file covers
the production deployment details.

Everything the server reads is in [`../.env.example`](../.env.example); a test
fails if the template and the code drift apart.

Required, always:

```bash
SPLITPAY_ADMIN_TOKEN=<32+ random bytes>    # console login AND enrollment
```

Generate one with `openssl rand -hex 32`. With this unset, the console is
disabled **and enrollment is open to anyone who can reach the host**.

Optional tuning relevant to payment sessions: `SPLITPAY_SESSION_SWEEP_MS`
(default `5000`) sets how often expired 5-minute `ACTIVE` / 30-second
`PROCESSING` clocks are swept and their receiving-account slots handed to the
next queued session. Routes also sweep before answering, so a slow interval
only delays promotions when nobody is calling the API.

---

## 2. Docker Compose (recommended)

```bash
cd server
npm run setup             # creates .env with a random admin token (or edit .env yourself)
docker compose up -d
docker compose logs -f
```

- The container listens on `8080` internally; `SPLITPAY_PORT` (default 8080)
  maps the host side.
- Data lives in the named volume `splitpay-data` at
  `/data/splitpay_gateway.sqlite`. `docker compose down` keeps it;
  `docker compose down -v` deletes it.
- The compose file refuses to start without `SPLITPAY_ADMIN_TOKEN`
  (`${SPLITPAY_ADMIN_TOKEN:?…}`) rather than silently opening enrollment.
- The image runs as the unprivileged `node` user with `no-new-privileges`.

### TLS in front

Caddy is the shortest path (`Caddyfile`):

```
pay.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

`caddy run` obtains and renews the certificate. For nginx, proxy to
`127.0.0.1:8080` and forward `X-Forwarded-Proto: https` so the console marks
its session cookie `Secure`.

Only expose the proxy. Keep `8080` bound to loopback on the host:

```yaml
ports:
  - "127.0.0.1:8080:8080"
```

---

## 3. Node without Docker

```bash
cd server
npm run setup                 # creates .env with a random SPLITPAY_ADMIN_TOKEN
npm start                     # loads .env automatically
```

There is no `npm install` step — the service has no dependencies.

`/etc/systemd/system/splitpay-gateway.service`:

```ini
[Unit]
Description=SplitPay Gateway
After=network-online.target

[Service]
Type=simple
User=splitpay
WorkingDirectory=/opt/splitpay/server
EnvironmentFile=/opt/splitpay/server/.env
ExecStart=/usr/bin/node src/index.js
Restart=on-failure
RestartSec=3
# The database is a file: never run two instances against it.
KillSignal=SIGTERM
TimeoutStopSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now splitpay-gateway
journalctl -u splitpay-gateway -f
```

Use one process per database file. SQLite in WAL mode handles concurrent
readers, not two writers in different processes.

---

## 4. First run

1. Open `https://pay.example.com/admin`.
2. Sign in with `SPLITPAY_ADMIN_TOKEN`.
3. Enroll the merchant — the API key and webhook secret are shown **once**.
4. Paste the key into the app: **Receive → Order storage → Self-hosted gateway** (URL, merchant ID, key).
5. Add the merchant's receiving UPI IDs under **Accounts** (first line is primary).
6. Create an order from the console or from the app's **Payment request** card;
   use **Groups** for one bill split between named people, and **Reports** for
   the daily close.

`GET /healthz` returns `{"ok":true}` with no authentication. `GET /` redirects
to `/admin`. A machine-readable API contract lives in
[`../openapi.yaml`](../openapi.yaml).

---

## 5. Backups

The gateway writes one SQLite file. Back it up with the bundled script, which
uses `VACUUM INTO` for a consistent snapshot **while the service is running**,
verifies `PRAGMA integrity_check` on the copy, and prunes old snapshots:

```bash
# host Node install
cd server
npm run backup -- --out /var/backups/splitpay --keep 30

# inside the container (scripts/ ships in the image)
docker exec splitpay-gateway node scripts/backup.mjs --out /data/backups --keep 30
```

Cron example (03:15 daily):

```cron
15 3 * * * cd /opt/splitpay/server && /usr/bin/node scripts/backup.mjs --out /var/backups/splitpay --keep 30 >> /var/log/splitpay-backup.log 2>&1
```

Copy snapshots off the host. A backup on the same disk is not a backup.

### Restore

```bash
docker compose stop
# or: sudo systemctl stop splitpay-gateway

cp /var/backups/splitpay/splitpay-2026-11-29_03-15-00-000.sqlite \
   data/splitpay_gateway.sqlite
rm -f data/splitpay_gateway.sqlite-wal data/splitpay_gateway.sqlite-shm

docker compose start
```

Restore while the service is stopped. Delete the `-wal`/`-shm` siblings: they
belong to the replaced file.

---

## 6. Upgrading

1. `npm run backup` (or the `docker exec` form above).
2. Replace the code/image.
3. Restart. Schema migrations are additive and run at startup
   (`server/src/db.js`), and are safe to run twice.
4. Check `/healthz` and sign in to `/admin`.

Nothing in the upgrade path rewrites order data. If you are downgrading, keep
the pre-upgrade backup: an older binary does not understand newer columns.

---

## 7. Watching it

- **Health:** `GET /healthz` — use it for the proxy's upstream check.
- **Console → Reports:** IST date-ranged daily close, unreconciled parts and a
  part-level CSV for the accountant. **Console → Groups** shows each group's
  participants, private payer links and parts.
- **Console → Webhooks:** last error per delivery, attempts, and a replay button.
  `PENDING` rows past their `next_attempt_at` mean the dispatcher is stuck.
- **Logs:** one line at startup with the console URL, plus `[gateway]` stack
  traces for 5xx responses. There is no request log; add one at the proxy if
  you need an access trail.
- **Rate limits:** `SPLITPAY_RATE_LIMIT` (default 240/min per IP) is applied to
  the API and console. Login attempts have their own 10-per-15-minutes limit.
  The payer page carries its own per-IP limiters: 30 views/min, 10 claim posts
  an hour and 5 slot actions an hour; each answers `429` with `Retry-After`
  (60 or 3600 seconds).
- **Sessions:** `SPLITPAY_SESSION_SWEEP_MS` (default 5000) is the background
  sweep for the 5-minute/30-second payment-session clocks. A session left
  `ACTIVE` or `PROCESSING` past its deadline is normal until the next sweep;
  it is not a stuck process. A session still `INITIATED` is queued behind
  another open session on the same receiving account, not lost.

---

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| App: "Gateway unreachable" | HTTP, bad cert, or blocked port | HTTPS with a valid certificate; the app never falls back to HTTP |
| Console: "Console disabled" | `SPLITPAY_ADMIN_TOKEN` unset | Set it and restart |
| Login: "That token is not valid" | Token mismatch or whitespace | Compare with the service's environment; restart after changing |
| "Too many sign-in attempts" | 10 failed logins from one IP in 15 min | Wait, or fix the token |
| `NO_ACCOUNTS` when creating an order | Merchant has no receiving VPAs | Console → Accounts, or `PUT /api/v1/merchant/accounts` |
| Reconcile: "Ambiguous — parts 1, 2, 3 all match" | Equal parts, no UTR | Include the UTR column in the statement, or claim parts first so UTRs exist |
| Reconcile: `ORDER_CANCELLED` | Order was cancelled | Create a new order; cancelled money is never matched |
| Reconcile: `TOO_MANY_ENTRIES` | More than 200 entries in one commit | Split the statement or post the CSV (up to 1000 rows) |
| `SESSION_NOT_ACTIVE` when reporting paid | Another session holds that account's slot | Wait for the open session to close; the queued one is promoted automatically |
| `SESSION_EXPIRED` when reporting paid | The 5-minute ACTIVE clock ran out | Open a new session for the part; an expired session is never revived |
| Statement: "No amount column found" | Header not recognised | Use a header naming amount/credit/deposit, or paste `amount UTR` lines |
| Webhooks never arrive | URL unset/HTTP, or receiver not 200 | Console → Webhooks, save the URL, check `last_error`, replay |
| `SQLITE_BUSY` / locked DB | Two processes on one file | Run one instance per database |
| Console totals look shifted | Totals are IST-based | Expected; the API returns UTC timestamps |

---

## 9. Security checklist

- [ ] `SPLITPAY_ADMIN_TOKEN` is long, random, and only in the service environment.
- [ ] HTTPS only, with a valid certificate; nothing but the proxy is exposed.
- [ ] The console is reachable only where it should be (VPN, IP allow-list, or
      plain internet with the token as the only gate — decide deliberately).
- [ ] Backups run daily, are copied off the host, and were restored once as a test.
- [ ] The webhook receiver verifies `X-SplitPay-Signature-V2` over the raw body.
- [ ] Payer claims are treated as alerts, never as settlement; fulfilment keys
      off `order.reconciled` and your own bank records.
- [ ] The merchant key is stored in the app (Keystore), not in a spreadsheet.

See [`../../SECURITY.md`](../../SECURITY.md) for the threat model and
[`../README.md`](../README.md) for the API/status model.
