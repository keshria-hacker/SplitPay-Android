# Internet links for a phone order

A shop can keep its order book on Android and send a customer a private browser checkout. The customer needs a UPI app and internet access. They can use a different carrier. Neither person needs a laptop during checkout.

**What you need once** · Your own GitHub and Cloudflare accounts, a copy of this repository with the Worker files, and a Cloudflare plan supporting Workers and SQLite Durable Objects. Check [current limits and prices](https://developers.cloudflare.com/durable-objects/platform/pricing/) before deploying. This design targets the free tier. Requests and storage consume quota. No public SplitPay service is bundled.

## Set up from a phone

1. In GitHub, fork the project. Include the branch containing `wrangler.jsonc` and the `relay` directory. When forking, clear the option to copy only the default branch if necessary. Check that those files appear in your fork.
2. Open the [Cloudflare dashboard](https://dash.cloudflare.com/) in a browser. In **Workers & Pages**, create a Worker by importing the GitHub repository. Give Cloudflare access only to the fork. Set the Worker name to **splitpay-android**, matching `name` in `wrangler.jsonc`. Choose **SplitPay** as the production branch. Use the repository root, leave the build command empty and set the deploy command to `npx wrangler deploy`. Finish the first production deployment before trying a branch preview. Choose a workers.dev subdomain if prompted. The repository config creates the **BILLS** binding. Do not deploy this as a static Pages site.
3. In SplitPay, open **Settings → Internet hosting → Create & copy private key**. Keep the field filled and store the key in a password manager. Use a different key for each shop.
4. In the deployed Worker’s **Settings → Variables and Secrets**, add a **Secret** named `SPLITPAY_KEY`. Paste the key and deploy the change. Keep it out of Git, messages and screenshots. Clear the clipboard when done. Do not enter a Cloudflare account password or API token in SplitPay.
5. Copy the production address, for example `https://splitpay-android.yourshop.workers.dev`. In SplitPay paste it into **Worker address**, restore the setup key if needed, then tap **Connect host**. A successful check stores the address and key together using Android Keystore. Control updates to the Worker from a reviewed branch.

## If Cloudflare says “This Worker does not exist on your account”

A branch preview needs an existing Worker. Open **Workers & Pages** in the account that owns the project. Check **Settings → Build** for the connected repository, production branch and Worker name. Run the production deploy first. If the Worker was deleted, recreate it from the repository and set the private secret again. After production succeeds, retry the failed preview. The phone uses the production address.

If your shop already uses a different Worker name, keep that name in your fork’s `wrangler.jsonc` and Cloudflare settings. Changing names creates a separate deployment and does not move existing links, stored bills or secrets.

## Use it

1. Open **Receive**, add your UPI IDs and create an order on **This phone**. Tap **Share internet link** and confirm the upload. Send the link privately or show the new QR. The merchant can keep using the existing offline QR workflow by skipping online sharing.
2. The customer opens the full link or scans the online QR with their phone camera. Check each UPI ID and amount independently. Tap **Pay** for one part and approve only in the UPI app. Return to the browser and tap **I paid this part** after confirming the debit. A pending transfer needs a bank check before any retry.
3. The merchant leaves the order open or returns to **Receive → Orders** and opens that bill. The app checks for reports roughly every 12 seconds while viewing it. The page can take reports while the merchant phone is offline. Reopen the bill within 24 hours of publication to recover reports. The phone does not poll in the background.
4. Check the statement for every part. A report only hides that payment action and marks a part **Reported**. Anyone holding the link can report a payment. A missing report does not establish nonpayment.
5. Use **Close internet link** to end browser access and keep the order, or cancel the order to stop collection. Confirm closure before disconnecting the host. During an outage the public page can remain usable until the host receives the close or the 30-minute deadline passes. Reopen the cancelled order with the original host connected to retry. Already copied QR images, previously opened UPI apps and completed transfers cannot be recalled.

The link expires 30 minutes from first publication. Sharing again does not extend it. After expiry, sync and remove the old link before creating another. Check the balance with the customer first. Use one link for one payer. This release has no distributed queue or bank integration.

## Privacy and recovery

The Worker receives the business name, assigned UPI IDs, whole-rupee amounts, part positions, blocked and reported indices and a random identifier. The Android app keeps its private notes, UTRs, statement data and other orders local. Link fragments stay out of the initial HTTP URL. The page sends the token to the Worker in a JSON POST. Treat the full link as confidential. Provider infrastructure can see requests.

An alarm requests removal of each record after 24 hours. API access ends at the deadline even if the alarm is delayed. Closing early discards the payment plan and retains only creation time, a closed marker and report indices for retry. Provider retention policies may apply separately. If the host key leaks, replace the Worker secret and reconnect with the new key. Revoke outstanding links separately. Disconnecting the phone alone cannot invalidate a link.

## Local verification

From the repository root, with Node 22.13+ and a compatible Wrangler version, run these commands. The test key below is public and only for loopback testing.

```sh
npx wrangler@4.59.2 deploy --dry-run
npx wrangler@4.59.2 dev --local --port 8792 --var SPLITPAY_KEY:$(printf 'a%.0s' {1..64})
```

From a second terminal run `node relay/check.mjs` and `cd server && npm test`. Test with synthetic requests before connecting a live shop. Verify an installed Android build on two different mobile networks before rollout.
