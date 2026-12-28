# SplitPay phone-first gateway roadmap

**Development roadmap · Android beta 1.3.3.** Start with a merchant who has one Android phone and no computer. Keep Pay and Receive usable without registration, an inbox connection, a subscription or a public server. Add advanced features under Orders and Settings. A laptop remains optional.

## Android version targets

The current development build is **1.3.3** (code **7**). The following milestones are proposals. Release each only after its exit tests pass. Increment the Android build code for every distributed build, including patches. The optional gateway and OpenAPI contract have independent versions.

| Target | Phase | Main deliverable |
|---|---|---|
| 1.4.0 | 1 | Durable local orders, migration and recovery |
| 1.5.0 | 2 | Checkout lifecycle and counter payments |
| 1.6.0 | 3 | Phone reconciliation, group bills and reports |
| 1.7.0 | 4 | Optional identity, permissions and observers |
| 2.0.0 | 5 | Online checkout and merchant SDK |

## Development build 1.3.3

Phone orders now support search, review filters, CSV and TSV preview and reference reuse checks. The Wi-Fi host retains unacknowledged customer reports across restarts. Payers review interrupted transfers before trying again. The order book still uses WebView storage. Phase 1 migration, backups and recovery remain open.

Before release, test a real Android file picker, cancel a UPI app selection, restart during a payment, and stop the merchant app between a Wi-Fi report and its acknowledgement. Verify a signed upgrade over the previous release without clearing app data.

## Internet checkout pilot in 1.3.2

A merchant receiving a remote order can keep the Android ledger and share a browser link across carriers. This is an early part of phase 5. Phases 1–5 remain open.

| Step | What the merchant does | What has been verified |
|---|---|---|
| Set up once | Deploy the [checkout Worker](relay/README.md) and connect it under **Settings → Internet hosting** | Local Wrangler runtime and deployment dry run. No shared public host is provisioned |
| Send a bill | **Receive → Create order QR → Share internet link**. Send privately or show the browser QR | Two browser sessions with a simulated Android transport, three ₹1,500 parts and two accounts |
| Check a report | Reopen the order within 24 hours. Confirm each credit against a bank statement | Restarted browser session recovered one report. Repeated and concurrent reports stayed separate from reconciliation |
| End access | Close the link or cancel the order. Reconnect and retry if the host is unreachable | Local cancellation blocked another handoff from an already-open page. Expiry is covered by clock-controlled tests |

**Before public rollout** · Deploy to a merchant-controlled account, verify free-plan limits, test a physical Android install across carriers and check return from multiple UPI apps. Test closing during an outage, changing the host key and reopening an expired link. Review operational abuse limits. Complete the durable ledger and recovery work before relying on these orders as a sole business record.

## What counts as done

A shop can install the APK, add two UPI IDs, request ₹4,500, collect three ₹1,500 parts and close the day on that phone. A customer can scan the plan offline in SplitPay or open an order link on trusted Wi-Fi. Actual UPI transfers still need connectivity. The merchant can explain which parts were reported, which matched bank evidence and which need review, even after a restart.

Preserve existing QR formats, 12-account support, ordinary scanners' primary-account fallback, equal and random splits, manual edits, auto and manual sequencing, pause/resume, history, sharing, optional bank alerts, local hosting, gateway APIs and exports. Keep the monochrome design, large controls and explicit text labels. Never change a total to distinguish customers or retry a transfer without the payer's decision.

## Capability inventory and proposed work

“Gateway” means the optional Node service in [server](server/README.md). The Android listener and the Node service currently have different capabilities. Phase numbers indicate delivery order, not shipped features.

| Capability | Current SplitPay coverage | Next deliverable |
|---|---|---|
| Durable orders and recovery | Local WebView storage, separate LAN copy, gateway SQLite | 1 · Transactional phone ledger, migration, recovery, encrypted backup and restore |
| Split checkout and account routing | Multiple IDs, primary selection, assigned parts, payment sequences | 2 · Pause individual IDs for new requests, show destination before each handoff, preserve existing assignments |
| Queue and live position | Per-account slots and countdowns in app and gateway | 2 · Enforce one active attempt per account for hosted checkout, show queue position and reconnect safely. Offline QR payments cannot enforce a shared queue |
| Checkout outcomes | Reports, cancellation and reconciliation | 2 · Add expiry, failed attempt, manual review and safe restart. Keep partial and unknown outcomes visible |
| Counter and delivery | UPI requests | 2 · Optional cash, external card terminal and cash-on-delivery records with accept/decline, outstanding delivery list and minimal address retention. Never collect card details |
| QR stand and branding | Business QR, fixed request QR and sharing | 2 · Printable stand, shop logo, language, receipt footer, clear account preview and per-order browser QR |
| Claims and receipts | LAN reports, optional UTR, gateway receipt | 2 · Private itemized phone receipts with amount outstanding, status history and correction requests |
| Statements and daily close | Phone and gateway file previews, local pasted credits and totals. Gateway reports and CSV | 3 · Extend duplicate detection, review inbox, dated close and exports |
| Group bills | Gateway supports equal, weighted and custom shares | 3 · Create, distribute private participant links, cancel and reconcile on the phone |
| Bank evidence | Optional Android notification listener | 3 · Track source health, deduplicate alerts, review unmatched credits, pair and revoke a second observer device |
| SMS and email observers | Notification-based signals only | 4 · Prefer consented bank notifications or statement import. Evaluate Gmail OAuth and Android messaging permissions separately. Provide connection health, deletion and disconnect |
| Customer access and support | Guest QR and token links | 4 · Optional accounts, session switching, device enrollment, customer history, support threads, merchant resolution and appeal records |
| WhatsApp verification | No provider integration verified | 4 · Optional approved OTP provider, retry limits, expiry, recovery and delivery diagnostics. Never ask for a bank OTP or UPI PIN |
| Merchant administration | Gateway enrollment, accounts and console | 4 · Owner and staff roles, cashier restrictions, account activation, credential rotation, access logs, abuse review and recovery |
| Remote checkout | LAN, configured HTTPS gateway and optional 30-minute Worker links | 5 · External checkout with health status, expiring links, safe return destinations, reconnect and remote revocation |
| Developer integrations | OpenAPI, signed webhooks with replay, order streams | 5 · Versioned SDK, hosted checkout button, sandbox, delivery inspector, sample store and optional commerce adapters |
| Operations and testing | Automated tests, gateway backups and health check | 5 · Redacted diagnostics, stale observer alerts, restore drill, isolated simulator and read-only integration tools |

## Delivery sequence and release tests

### 1. Keep every order and report

[local.js](app/src/main/assets/js/local.js) now retains orders beyond 50 and fails visibly on write errors. A synthetic restart test covers 101 orders. The entire book still uses WebView storage and needs a transactional migration. [LanHost.kt](app/src/main/kotlin/com/splitpay/app/host/LanHost.kt) keeps a separate bounded registry and an in-memory queue of 50 events. A report can survive in one view while the other misses it.

1. Extend the [recovery checks](server/test/local-host.test.js) with more than 50 pending LAN events, Android process death before acknowledgment, duplicate submission and cancellation during a report.
2. Introduce one Android SQLite repository for phone orders, parts, attempts, evidence, links and a durable event queue. Keep amounts in integer paise. Give each event a stable ID. Write the report and event in one transaction before returning success. Acknowledge delivery only after applying it. Page the history.
3. Adapt the WebView and LAN server to the same repository. Keep the browser-only adapter for tests and preserve the optional gateway contract. Gate new writes during migration. Import both existing stores once, compare IDs, amounts and part counts, flag disagreements and preserve the original data until verified. Never promote a report during migration.
4. On low storage, fail visibly before displaying a new QR. Test backup recovery on a second phone without copying provider credentials. Revoke old links on restore. Previously evicted data may be unrecoverable.

**Exit test.** Create 100 orders, restart, replay a pending report twice and restore a backup. All 100 orders remain, exactly one report applies, and a cancelled link stays closed. Test upgrading an existing installation and rolling back a failed migration.

### 2. Make checkout predictable

Keep order, attempt and evidence states separate. A failed attempt or expired slot releases the queue without erasing earlier credits. A late credit goes to review. A cancelled order cannot accept new attempts. An offline QR already copied cannot be revoked remotely.

**Exit test.** Two customers request identical amounts on the same account. Only one hosted attempt opens. A different account remains available. Disconnect Wi-Fi, resume and cancel. Confirm no duplicate handoff, stale active slot or payable cancelled page. Test all outcomes on two Android phones, including a browser-only customer. Record cash and card separately from bank-matched UPI.

### 3. Close the day on Android

Reuse [gateway statement fixtures](server/test) to test the phone parser against [statement-parser.js](server/src/statement-parser.js). Preview before committing. Match on receiving account, amount and transaction reference when available. Reject reused references and flag ambiguous matches across orders. Preserve the original evidence and log corrections. Keep notification or email content out of receipts and logs.

**Exit test.** Import the same statement twice, including debits, malformed rows and two equal credits. Totals remain unchanged on replay. Unresolved items remain visible. Verify each group participant sees only their share. Compare phone and gateway exports for the same date range and timezone.

### 4. Add opt-in identity and integrations

Use provider-supported authorization and minimum permissions. Avoid browser inbox scraping. Separate contact verification from payment evidence. Keep secrets outside the WebView. Support staff access revocation and a readable audit trail. Merchant confirmation must remain distinct from bank reconciliation.

**Exit test.** Deny every optional permission, revoke an observer, disconnect Gmail, simulate OTP provider downtime and sign out a cashier. Local QR checkout still works. A revoked device cannot submit new evidence. No customer can read another customer's receipts or tickets.

### 5. Support online merchants

Keep the private HTTP listener off the public internet. The [Worker pilot](relay/README.md) supports per-order links and reports. It requires one owner-managed deployment. It does not provide a managed service, SDK or automatic bank verification. Use a separate HTTPS gateway for public checkout, integrations and continuous availability. A merchant can manage it from Android. Hosting, WhatsApp delivery and provider approvals can introduce costs. Publish prerequisites before enrollment. Keep example wallets and stores as isolated test clients. Real stored balances and money movement need separate provider and compliance review.

**Exit test.** Simulate duplicate webhooks, out-of-order callbacks, network loss, expired checkout, unauthorized redirects and key rotation. Exactly one fulfillment follows an eligible order. Test mode cannot modify live orders. Demonstrate recovery from a backup.

## Release discipline

- Each phase ships behind a reversible setting or migration with a documented fallback. Keep the [existing feature inventory](APP.md) and [security model](SECURITY.md) current.
- Require Android build and unit tests, gateway unit and live checks, browser tests and four visual comparisons. Review interface changes before replacing baselines. Test 320 px width, large text, TalkBack, light and dark themes.
- Before release, record physical-device results for process death, background service limits, camera permissions, Wi-Fi address changes, low storage and UPI app return. Measure memory and battery on the same device before and after. A browser mock cannot prove device reliability.
- Start with synthetic orders. Treat a payer's claim, app callback, SMS, email or notification as a signal. Only matching bank evidence reconciles a UPI part. Never promise fee savings.

## Comparison sources and limits

- [YouPI-PG source snapshot](https://github.com/youpi-pg/YouPI-PG/tree/405327c27d78ae9d0dccdb1e2d2426cefc359477), [API routes](https://github.com/youpi-pg/YouPI-PG/tree/405327c27d78ae9d0dccdb1e2d2426cefc359477/apps/payment-api/src/routes) and [guides](https://github.com/youpi-pg/YouPI-PG/tree/405327c27d78ae9d0dccdb1e2d2426cefc359477/docs) inform checkout, observers, operations, merchant SDK and support. Route presence does not establish production readiness.
- [Slice UPI Gateway](https://github.com/pranavkdileep/simple-upi-payment-gateway) informs short-lived orders, ambiguous credits and webhooks. [AM Pay project](https://github.com/mynkdev-21/UPI-Gateway-saas) suggests commerce integration as a future target. Those comparisons use public descriptions only.
- SplitPay baseline comes from [architecture](ARCHITECTURE.md), [API contract](server/openapi.yaml), [gateway adapter](app/src/main/assets/js/gateway.js) and [prior workstreams](PLAN_BEST_APP.md). Recheck upstream releases before declaring parity. This plan covers feature families, not a guarantee of compatibility with every external project.
