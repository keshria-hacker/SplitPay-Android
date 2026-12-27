# Self-hosting SplitPay on a PC or a phone

## Use only the Android app

Open **Receive**, add your UPI IDs and create an order QR. Customers with SplitPay scan the QR. For a browser link on the same trusted Wi-Fi, tap **Start Wi-Fi sharing** and **Share payment link** on the order. Stop sharing from Receive. This path requires neither Termux nor a laptop.

## Optional shared gateway

The full gateway is one Node.js process and one SQLite file. It has **no npm
dependencies**, no database daemon, and no build step. You can run it on a
laptop, a desktop, a small VPS, a Raspberry Pi, or an Android phone with
Termux.

Use this guide for the quickest path. For TLS, systemd, backups and upgrades
in more detail, see [`DEPLOYMENT.md`](DEPLOYMENT.md).

---

## 1. Pick the host that fits

| Host | Best for | Needs | Payer links |
|---|---|---|---|
| **Android app → Receive → Start Wi-Fi sharing** | one phone only, no setup | nothing extra | `http://<phone-ip>:8787/o/<token>` on the same Wi-Fi |
| **Full gateway on a PC or laptop** | a shop counter, a home server, a VPS | Node.js **22.13+** or Docker | `http://<lan-ip>:8080/o/<token>` locally; HTTPS with a proxy/tunnel |
| **Full gateway on an Android phone (Termux)** | no computer at all | Termux, Node.js **22.13+** | same phone `http://127.0.0.1:8080`; other devices on the same Wi-Fi `http://<phone-ip>:8080` |

The app's **Self-hosted gateway** connection accepts only `https://` gateway
URLs. Plain HTTP is fine for browser payer pages on your own Wi-Fi, but put
HTTPS in front before you expose the gateway to the internet or connect the
app to it.

The built-in **Host on this phone** is still the simplest choice when you only
need the order book, payment slots and a payer page on one phone and one
Wi-Fi. Use the full gateway when you also want group bills, statement import,
the admin console, reports, webhooks and CSV export.

---

## 2. PC or laptop — the short version

1. Install **Node.js 22.13 or newer** (Node 24 LTS is a good choice).
2. Open a terminal in the `server/` folder of this project.
3. Run:

   ```bash
   npm run setup     # creates .env with a random 256-bit admin token, shown once
   npm start         # loads .env automatically
   ```

4. Open **http://localhost:8080/admin** and sign in with the token printed by
   `npm run setup`. It is also saved in `server/.env`; keep that file private.
5. On the same Wi-Fi, payers open the link printed at startup:
   `http://<lan-ip>:8080/o/<token>`. On the computer itself, use
   `http://localhost:8080/o/<token>`.

There is **no `npm install` step**. The server uses Node's built-in SQLite
module (`node:sqlite`), which is why Node 22.13+ is required.

What the startup log shows:

```
[splitpay-gateway] listening on 0.0.0.0:8080 (this device: http://localhost:8080)
[splitpay-gateway] database: data/splitpay_gateway.sqlite
[splitpay-gateway] admin console: http://localhost:8080/admin
[splitpay-gateway] same Wi-Fi: http://192.168.1.23:8080/admin  ·  payer pages: http://192.168.1.23:8080/o/<token>
```

Keep the terminal open while you use it. Press `Ctrl+C` to stop.

- If port 8080 is busy, change `PORT=8080` in `server/.env` to another port
  (for example `8788`) and restart.
- Data lives in `server/data/splitpay_gateway.sqlite` (plus transient `-wal` /
  `-shm` files). Back up that file with `npm run backup`.

### Using Docker instead

```bash
cd server
cp .env.example .env      # replace SPLITPAY_ADMIN_TOKEN, or run `npm run setup` first
docker compose up -d
docker compose logs -f
```

Then open `http://localhost:8080/admin`. See [`DEPLOYMENT.md`](DEPLOYMENT.md)
for the named volume, TLS proxy and restore commands.

---

## 3. Android phone only — the full gateway with Termux

This runs the same server on the phone. A PC is not needed, but you need
Node.js **22.13 or newer** inside Termux. Check with `node -v`. If the Termux
package is older, use the built-in **Host on this phone** or host on a PC.

1. Install **Termux** (F-Droid or the project's GitHub releases are the
   recommended sources; avoid outdated copies).
2. Open Termux and install the tools:

   ```bash
   pkg update && pkg upgrade -y
   pkg install -y nodejs-lts git
   node -v          # must be v22.13.0 or newer
   ```

3. Get the project onto the phone. Either clone your repository, or copy the
   `server/` folder across (for example with `termux-setup-storage` and the
   Files app):

   ```bash
   git clone <your-repository-url> SplitPay
   cd SplitPay/server
   ```

4. Keep the phone awake while the server is running, create the config and
   start it:

   ```bash
   termux-wake-lock
   npm run setup    # prints the admin token once and saves it in .env
   npm start
   ```

5. On the phone, open **http://127.0.0.1:8080/admin** in the browser and sign
   in with the token.

6. Other devices on the **same Wi-Fi** can open the `same Wi-Fi` address shown
   in the startup log (for example `http://192.168.1.23:8080/o/<token>`). If
   the phone is sharing a mobile hotspot, connect the payer's phone to that
   hotspot and use the address the log prints.

7. In Android settings, allow Termux to run in the background (disable battery
   optimisation for Termux) so the server is not stopped when the screen turns
   off. A phone that sleeps deeply may still pause it; keep it charging for
   important payments.

**Important about mobile data and the internet:** the plain `http://` address
above works only on the same local network. It is not encrypted and should not
be exposed to the internet. For remote payers, or to connect the Android app's
Self-hosted gateway, run an HTTPS tunnel in front of
`http://127.0.0.1:8080` (for example Cloudflare Tunnel, Tailscale Funnel, or a
small VPS with Caddy). Use the `https://` address in the app and in shared
links. Never port-forward plain HTTP to the internet.

The phone's own **Host on this phone** mode (inside Receive) remains available
if you do not need the full gateway or Node.js.

---

## 4. First run in the browser

1. Open `/admin` and sign in with `SPLITPAY_ADMIN_TOKEN`.
2. **Merchants → enroll a merchant.** The API key and webhook secret are shown
   once. Save them.
3. **Accounts → paste the merchant's receiving UPI IDs**, one per line; the
   first is the primary account in the QR.
4. **Orders** creates a single split payment request. **Groups** creates one
   bill split between named people; each participant receives a private
   `/o/<token>` payer page. Send each person only their own link.
5. **Statements** previews a pasted list or CSV/TSV against an order or a
   whole group bill, then commits only the matches you confirm.
6. **Reports** shows an IST date-ranged daily close, unreconciled parts, and a
   part-level CSV for the accountant.
7. In the Android app: **Receive → Order storage → Self-hosted gateway**,
   paste the `https://` gateway URL, merchant ID and API key, then **Save
   connection** and **Test**. The app refuses a plain `http://` URL.

Nothing in the gateway holds or moves money. A payer report is an alert; only a
statement line you import and match marks a part **Reconciled**.

---

## 5. Backups and moving hosts

Back up while the server is running (consistent snapshot + integrity check):

```bash
cd server
npm run backup -- --out /path/to/backups --keep 30
```

On Termux, choose a folder outside the app's private data and copy it to
another device or cloud drive. A backup on the same phone is not a backup.

Restore only while the server is **stopped**:

1. Stop the server (`Ctrl+C`).
2. Replace `data/splitpay_gateway.sqlite` with the backup file.
3. Delete the old `data/splitpay_gateway.sqlite-wal` and
   `data/splitpay_gateway.sqlite-shm` files, if present.
4. Start the server again (`npm start`) and open `/healthz`.

Updating is the same on a phone or a PC: take a backup, replace the server
code, run `npm start`. Schema changes are additive and run at startup. Keep
one server process per database file.

---

## 6. Minimum safety checklist

- [ ] `SPLITPAY_ADMIN_TOKEN` is long and random (`npm run setup` generates one).
- [ ] The console is not open to the whole internet unless you accept the
      token as the only gate; put it behind a VPN or allow-list if you can.
- [ ] Remote access uses HTTPS. Plain HTTP is only for your own Wi-Fi.
- [ ] The database is backed up, copied off the device, and restored once as
      a test.
- [ ] A webhook receiver checks `X-SplitPay-Signature-V2` over the raw body.
- [ ] You treat claims and alerts as alerts, and fulfil only after checking
      your bank statement or `order.reconciled` / `group.reconciled`.
- [ ] You share each participant's `/o/<token>` link only with that person.

---

## 7. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `node: bad option: --env-file-if-exists` or SQLite error | Node is older than 22.13 | Install Node 22.13+ / 24 LTS |
| App says gateway unreachable | URL is `http://`, bad certificate, or blocked port | Use a valid `https://` URL; plain LAN HTTP is browser-only |
| Payer cannot open the LAN link | Different Wi-Fi, guest AP isolation, firewall, or wrong IP | Join the same network; use the IP printed at startup; allow port 8080 |
| `EADDRINUSE` | Port already in use | Change `PORT` in `server/.env` and restart |
| Console says disabled | `SPLITPAY_ADMIN_TOKEN` unset | Run `npm run setup`, or set it in `.env` and restart |
| Phone stops serving when locked | Android battery optimisation | Allow Termux to run in the background and use `termux-wake-lock` |
| `SQLITE_BUSY` / locked database | Two server processes on one file | Run only one instance per database |
| Backup says no database | Wrong path or server never started | Start the server once, check `SPLITPAY_DB_FILE` |

For webhook formats, status semantics and the API, see [`../README.md`](../README.md)
and [`../openapi.yaml`](../openapi.yaml).
