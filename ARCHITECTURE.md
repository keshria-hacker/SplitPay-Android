# SplitPay architecture

SplitPay runs on the merchant’s Android phone. A customer can scan a SplitPay request even when neither phone can reach a SplitPay server. Making a UPI transfer still requires a UPI app and connectivity.

## Choose the smallest deployment

| Merchant need | Where the order lives | Customer access |
|---|---|---|
| Reusable business QR | Saved merchant profile, no order | SplitPay distributes parts. Ordinary UPI scanners see the primary ID. |
| Fixed amount | Phone order book | SplitPay reads the complete plan from a camera scan or a shared PNG on any network. |
| Browser on the same trusted Wi-Fi | Phone order book plus Android HTTP listener | Private order link served from port 8787 |
| Browser on another network | Phone order book plus an expiring copy at a [private Worker](relay/README.md) | Private HTTPS link or browser QR |
| Shared order book across devices | Optional Node gateway and SQLite | HTTPS gateway and order token |

## One request from creation to settlement

1. The packaged WebView loads [index.html](app/src/main/assets/index.html). [merchant.js](app/src/main/assets/js/merchant.js) edits the business profile. The first UPI ID is primary.
2. [gateway.js](app/src/main/assets/js/gateway.js) selects the order host. In the default mode, [local.js](app/src/main/assets/js/local.js) plans parts, assigns accounts and persists the order. [upiqr.js](app/src/main/assets/js/upiqr.js) encodes the plan in the QR.
3. On the payer’s phone, [camera.js](app/src/main/assets/js/camera.js) decodes the request. The payer reviews the plan and approves each transfer in an external UPI app. A QR contains instructions, never proof of payment.
4. For browser access the merchant turns on Wi-Fi sharing. [host.js](app/src/main/assets/js/host.js) calls the native [HostBridge](app/src/main/kotlin/com/splitpay/app/host/HostBridge.kt). [LanHost](app/src/main/kotlin/com/splitpay/app/host/LanHost.kt) keeps a bounded copy of shared orders in Android preferences. It serves a script-free page and accepts customer reports. The host saves each report and its delivery ID together in the shared order registry. The WebView reads outstanding reports at startup, on resume and during polling. It acknowledges each delivery ID after updating the order book or recognizing an already handled report. A newer report has a new ID, so an older acknowledgement cannot remove it.
5. A report sets an observation. Only matching bank evidence reconciles a part. A cancelled request hides its QR and revokes the hosted page’s payment actions. Previously copied offline QR images cannot be remotely revoked.

## Internet checkout pilot

[internet.js](app/src/main/assets/js/internet.js) records a random per-order token before publishing. The native gateway client keeps a separate encrypted Worker key bound to one workers.dev origin and refuses redirects. The HTTPS surface separates authenticated pairing, publication, status sync and closure from token-based view and report calls. A SQLite Durable Object serializes updates to each bill. The payer page checks the host again before handing off to UPI. A customer action reports an index only. Replaying a report leaves payment status unchanged.

The local order view polls while open. The phone can be offline during collection, so remote status can lag. Acknowledged close removes the plan, keeping a retry marker until cleanup. Internet publication expires in 30 minutes. The 24-hour recovery deadline starts at publication. The monthly cost depends on the owner’s Cloudflare plan and usage.

## Sharing and credit evidence

The WebView reuses its rendered order canvas for the Android share sheet. A local QR contains a snapshot of the complete plan. It is hidden after any part leaves PENDING. A connected gateway instead shares an HTTPS `/o/<token>` URL with no merchant key. Treat both as private. A delayed refresh is discarded if the open order changed.

The notification bridge keeps up to five recent alerts in memory. An incoming credit never sets outgoing payment status or supplies its reference. Only a unique amount on the visible merchant order can generate an automatic report. Amounts can coincide across orders, so the merchant still needs statement evidence.

The Android build copies [the gateway statement parser](server/src/statement-parser.js) and its money helpers into the APK. Local preview imports these modules on demand. Matching runs against the local order book. Connected mode uses the gateway API. An edit or a different order invalidates the preview. Before committing, the app checks that the proposed matches are unchanged. The gateway preview and write are separate requests, so merchants should avoid editing the same bill on two devices concurrently.

The Android build bundles the repository README as a generated asset. Help loads it as plain text on demand.

## Lifetime and resources

- [HostService](app/src/main/kotlin/com/splitpay/app/host/HostService.kt) monitors the selected private Wi-Fi interface. Loss of the network or bound address, stopping the service or a background timeout closes the listener. Restart sharing explicitly and resend links after an address change.
- Gallery scans use a temporary object URL and limit the longest canvas edge to 1,600 pixels. Native image decoding can still use additional memory. Camera closure releases tracks, timers and canvas storage.
- The order screen reuses its QR canvas until the payment URI changes. A closed order releases the canvas. Status and slot timers can update independently.
- The optional [gateway](server/README.md) runs as a separate process. It is not installed with the APK. Switching hosts does not migrate existing order books.

See [security boundaries](SECURITY.md), [device checks](CONTRIBUTING.md) and the [user guide](APP.md).
